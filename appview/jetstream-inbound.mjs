import { setTimeout as delay } from 'node:timers/promises'
import { parseCid } from '@atproto/lex-data'
import { LexValidationError } from '@atproto/lex-schema'
import { AtUri, isValidDid } from '@atproto/syntax'
import { isInvalidRecordSqlState, isRejectedPostEdit, relationTargets } from './ingest-event.mjs'
import { lockDid } from './ingest-order.mjs'
import { observePostReferences } from './reference-queue.mjs'
import { inboundCollections, jetstreamEvent } from './jetstream-event.mjs'

const post = 'app.bsky.feed.post'
const like = 'app.bsky.feed.like'
const repost = 'app.bsky.feed.repost'
const maxUriLength = 2048
const maxFeatures = 64
export const maxInboundBytes = 64 * 1024
export const dailyInboundWrites = 200

export function boundedInboundRecord(record) {
  if (!record) return true
  const uris = [record.subject, record.via, record.reply?.root, record.reply?.parent,
    record.embed?.record?.record ?? record.embed?.record]
  if (uris.some(ref => typeof ref?.uri === 'string' && ref.uri.length > maxUriLength)) return false
  let remaining = maxFeatures
  if (Array.isArray(record.facets)) {
    if (record.facets.length > maxFeatures) return false
    for (const facet of record.facets) {
      if (Array.isArray(facet?.features)) remaining -= facet.features.length
      if (remaining < 0) return false
    }
  }
  return true
}

export function inboundTargets(event) {
  const { record, did, collection } = event
  if (!record || !boundedInboundRecord(record)) return []
  const targets = new Set(relationTargets(event).map(edge => edge.target))
  const add = ref => {
    const uri = ref?.uri
    if (typeof uri !== 'string' || !uri.startsWith('at://')) return
    const target = uri.slice(5).split('/', 1)[0]
    if (target !== did && isValidDid(target)) targets.add(target)
  }
  if (collection === post) {
    add(record.reply?.root)
    add(record.reply?.parent)
    add(record.embed?.record?.record ?? record.embed?.record)
  }
  if (collection === repost) add(record.subject)
  if (collection === like) add(record.via)
  return [...targets]
}

export function inboundSqlFailure(error) {
  const code = error?.code
  if (isInvalidRecordSqlState(code) || error instanceof LexValidationError) return 'invalid'
  if (code === '54000') return 'frame'
  // Connection, system/resource, permissions/schema and transaction errors
  // require recovery. Unknown failures get the bounded per-frame retry.
  if (typeof code === 'string' && (/^(08|28|40|42|53|55|57|58|XX)/.test(code) ||
      ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE'].includes(code))) return 'system'
  if (!code && /connection terminated|timeout exceeded|ECONN|ETIMEDOUT/i.test(error?.message ?? '')) return 'system'
  return 'frame'
}

export const inboundPoisonLimit = 10
const inboundStallMs = 120_000
export function inboundHealthy(stats, now = Date.now()) {
  return stats.state === 'disabled' ||
    (stats.state === 'connected' && now - stats.lastFrameAt < inboundStallMs)
}

export function inboundFrameHandler(stats, { pause = delay, logger = console, now = Date.now } = {}) {
  let nextInvalidLog = 0
  let latestPoison = 0
  let blocked
  // Keep skipped event keys across reconnects so the cursor rewind cannot
  // spend the same skip budget twice.
  const skipped = new Set()
  function invalid(timeUs, error) {
    stats.invalid++
    if (now() >= nextInvalidLog) {
      nextInvalidLog = now() + 60_000
      logger.warn('Invalid inbound frame', { timeUs, code: error?.code, invalid: stats.invalid })
    }
  }

  return {
    invalid,
    async apply(apply, timeUs, frame) {
      // Jetstream can assign the same timestamp to distinct events.
      const key = () => JSON.stringify([timeUs, ...[
        frame?.did, frame?.kind, frame?.commit?.collection, frame?.commit?.rkey, frame?.commit?.operation,
        frame?.commit?.cid, frame?.account?.active, frame?.account?.status,
      ].map(value => typeof value === 'string' || typeof value === 'boolean' ? value : null)])
      if (skipped.size && skipped.has(key())) return
      if (blocked && timeUs > blocked.timeUs) {
        throw new Error('Inbound stream did not replay the blocked frame')
      }
      const unblock = () => {
        skipped.clear()
        latestPoison = 0
        blocked = undefined
        stats.consecutivePoisoned = 0
        if (stats.state === 'degraded') stats.state = 'connected'
      }
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await apply()
          if (result === 'invalid') invalid(timeUs)
          if (result === 'capped') stats.capped++
          // Unrelated, invalid and capped traffic does not demonstrate that
          // the failing database path is healthy. Replayed older writes
          // cannot clear a newer failure either.
          if ((blocked && timeUs === blocked.timeUs && key() === blocked.key) ||
              (!blocked && result === 'processed' && timeUs >= latestPoison)) {
            unblock()
          }
          return
        } catch (error) {
          const failure = inboundSqlFailure(error)
          if (failure === 'system') throw error
          if (failure === 'invalid') {
            if (blocked && key() === blocked.key) unblock()
            return invalid(timeUs, error)
          }
          if (attempt < 3) {
            await pause(100 * attempt)
            continue
          }
          if (blocked || skipped.size + 1 >= inboundPoisonLimit) {
            if (!blocked) {
              blocked = { timeUs, key: key() }
              stats.poisoned++
              stats.consecutivePoisoned = inboundPoisonLimit
              stats.state = 'degraded'
              logger.error('Inbound poison limit reached', { timeUs, code: error.code })
            }
            throw error
          }
          skipped.add(key())
          latestPoison = Math.max(latestPoison, timeUs)
          stats.poisoned++
          stats.consecutivePoisoned = skipped.size
          logger.warn('Poisoned inbound frame skipped', { timeUs, attempt, code: error.code })
          return
        }
      }
    },
  }
}

export async function inboundStream(database, index, stats, { now = Date.now } = {}) {
  const db = database.db
  // Cache only ledger authors. On overflow query the ledger for account,
  // identity, update and delete frames instead of missing an owned record.
  const maxCachedAuthors = 100_000
  await db.insertInto('sunaba_inbound_author').columns(['did'])
    .expression(db.selectFrom('sunaba_inbound_record').select('did').distinct())
    .onConflict(c => c.column('did').doNothing()).execute()
  const authors = new Set((await db.selectFrom('sunaba_inbound_author').select('did')
    .limit(maxCachedAuthors).execute()).map(row => row.did))
  let members = new Set()
  async function refreshMembers() {
    const current = new Set((await db.selectFrom('sunaba_member').select('did').execute()).map(row => row.did))
    const added = [...current].some(did => !members.has(did))
    members = current
    stats.members = members.size
    return added
  }
  await refreshMembers()

  async function queueProfile(trx, did, time_us) {
    await trx.insertInto('sunaba_inbound_profile_version').values({ did, time_us })
      .onConflict(c => c.column('did').doUpdateSet({ time_us })
        .where('sunaba_inbound_profile_version.time_us', '<', time_us)).execute()
    await trx.insertInto('sunaba_inbound_profile').values({ did, retry_at: now() })
      .onConflict(c => c.column('did').doUpdateSet({ attempts: 0, retry_at: now() })).execute()
  }

  async function persist(txn, event) {
    const trx = txn.db
    const { did, time_us } = event
    await lockDid(trx, did)
    if (await trx.selectFrom('sunaba_member').select('did').where('did', '=', did).executeTakeFirst()) return
    const author = await trx.selectFrom('sunaba_inbound_author').selectAll().where('did', '=', did).executeTakeFirst()
    const timestamp = new Date(now()).toISOString()
    if (event.type === 'identity') {
      if (!author) return
      if (!event.status) {
        const prior = await trx.selectFrom('sunaba_inbound_profile_version').select('time_us')
          .where('did', '=', did).executeTakeFirst()
        if ((!author.status || author.status === 'active') && time_us > Number(prior?.time_us ?? 0)) {
          await queueProfile(trx, did, time_us)
          return 'processed'
        }
        return
      }
      if (time_us <= Number(author.account_at ?? 0)) return
      await trx.updateTable('sunaba_inbound_author').set({ account_at: time_us, status: event.status })
        .where('did', '=', did).execute()
      const upstreamStatus = event.isActive ? null : event.status === 'deleted' ? 'takendown' : event.status
      await trx.updateTable('actor').set({ upstreamStatus }).where('did', '=', did).execute()
      if (event.isActive) await queueProfile(trx, did, time_us)
      else {
        await trx.updateTable('sunaba_inbound_profile').set({ retry_at: null }).where('did', '=', did).execute()
        if (event.status === 'deleted') {
          const rows = await trx.selectFrom('sunaba_inbound_record').select('uri').where('did', '=', did).execute()
          const indexing = index.transact(txn)
          for (const row of rows) {
            const uri = new AtUri(row.uri)
            await indexing.findIndexerForCollection(uri.collection).deleteRecord(uri, true)
          }
          await trx.deleteFrom('sunaba_inbound_record').where('did', '=', did).execute()
        }
      }
      return 'processed'
    }

    const { collection, action, cid } = event
    const key = [did, collection, event.rkey].join('/')
    const uri = new AtUri('at://' + key)
    const value = uri.toString()
    const ledger = await trx.selectFrom('sunaba_inbound_record').select('uri').where('uri', '=', value).executeTakeFirst()
    const tracking = await trx.selectFrom('sunaba_tracking').select('role').where('did', '=', did).forShare().executeTakeFirst()
    // The counterpart stream owns broad post/repost updates and deletes.
    const broad = tracking?.role === 'counterpart' && (collection === post || collection === repost)
    const targets = inboundTargets(event)
    const target = targets.length && await trx.selectFrom('sunaba_member').select('did')
      .where('did', 'in', targets).executeTakeFirst()
    const remove = action === 'delete' || !target
    if (remove && (!ledger || (broad && action !== 'delete'))) return
    if (!remove && author?.status && author.status !== 'active') return
    const previous = await trx.selectFrom('sunaba_event_version').selectAll().where('key', '=', key).executeTakeFirst()
    const rev = /^[234567abcdefghijklmnopqrstuvwxyz]{13}$/.test(event.rev) ? event.rev : null
    if ((rev && previous?.rev && rev < previous.rev) || time_us <= Number(previous?.time_us ?? 0)) {
      // The counterpart stream may have already applied this exact delete.
      if (action === 'delete' && ledger &&
          !await trx.selectFrom('record').select('uri').where('uri', '=', value).executeTakeFirst()) {
        await trx.deleteFrom('sunaba_inbound_record').where('uri', '=', value).execute()
        return 'deleted'
      }
      return
    }

    const indexer = index.transact(txn).findIndexerForCollection(collection)
    let result
    if (remove) {
      await indexer.deleteRecord(uri, true)
      await trx.deleteFrom('sunaba_inbound_record').where('uri', '=', value).execute()
      result = 'deleted'
    } else {
      const existing = await trx.selectFrom('record').select('cid').where('uri', '=', value).executeTakeFirst()
      const reference = existing && await trx.selectFrom('sunaba_reference_only').select('uri')
        .where('uri', '=', value).executeTakeFirst()
      if (existing?.cid === cid && !reference) return
      const day = Math.floor(now() / 86_400_000)
      const writes = Number(author?.day) === day ? author.writes : 0
      if (writes >= dailyInboundWrites) return 'capped'
      let parsedCid
      try { parsedCid = parseCid(cid) } catch { return 'invalid' }
      if (existing && !reference && collection === post && action === 'update') {
        // The update path applies upstream's edit rules and keeps the previous
        // version. Replacing the rows would delete the edit history.
        try {
          await indexer.updateRecord(uri, parsedCid, event.record, timestamp)
        } catch (error) {
          if (!isRejectedPostEdit(error)) throw error
          return 'invalid'
        }
      } else {
        // A replacement can change recipients. Remove prior rows so plugins
        // that only emit notifications on insert can index the new recipients.
        if (existing) await indexer.deleteRecord(uri, true)
        await indexer.insertRecord(uri, parsedCid, event.record, timestamp)
      }
      await trx.deleteFrom('notification').where('recordUri', '=', value)
        .where('did', 'not in', trx.selectFrom('sunaba_member').select('did')).execute()
      if (!await trx.selectFrom('record').select('cid').where('uri', '=', value)
        .where('cid', '=', cid).executeTakeFirst()) return 'invalid'
      if (broad) await observePostReferences(trx, event)
      else if (reference) await trx.deleteFrom('sunaba_reference_only').where('uri', '=', value).execute()
      await trx.insertInto('sunaba_inbound_record').values({ uri: value, did })
        .onConflict(c => c.column('uri').doNothing()).execute()
      await trx.insertInto('actor').values({ did, handle: null, indexedAt: timestamp })
        .onConflict(c => c.column('did').doNothing()).execute()
      await trx.insertInto('sunaba_inbound_author').values({ did, day, writes: writes + 1 })
        .onConflict(c => c.column('did').doUpdateSet({ day, writes: writes + 1 })).execute()
      if (!author) await queueProfile(trx, did, time_us)
      result = 'indexed'
    }
    const version = { key, rev: rev ?? previous?.rev ?? null, time_us }
    await trx.insertInto('sunaba_event_version').values(version)
      .onConflict(c => c.column('key').doUpdateSet(version)).execute()
    return result
  }

  return {
    refreshMembers,
    async receive(frame, bytes) {
      if (members.has(frame.did)) return
      const commit = frame.commit
      const known = authors.size >= maxCachedAuthors || authors.has(frame.did)
      if (frame.kind === 'commit') {
        if (!inboundCollections.includes(commit?.collection)) return
        if ((bytes ?? Buffer.byteLength(JSON.stringify(commit))) > maxInboundBytes ||
            (typeof frame.did === 'string' && typeof commit.rkey === 'string' &&
              frame.did.length + commit.collection.length + commit.rkey.length + 7 > maxUriLength) ||
            !boundedInboundRecord(commit.record)) return 'invalid'
        if (!inboundTargets({ did: frame.did, collection: commit.collection, record: commit.record })
          .some(did => members.has(did)) && !(known && commit.operation !== 'create')) return
      } else if (!known) return
      const event = jetstreamEvent(frame, inboundCollections)
      if (!event) return 'invalid'
      stats.candidates++
      const result = await database.transaction(txn => persist(txn, event))
      if (result === 'indexed') {
        stats.indexed++
        if (authors.size < maxCachedAuthors) authors.add(event.did)
      }
      if (result === 'deleted') stats.deleted++
      return result === 'indexed' || result === 'deleted' ? 'processed' : result
    },
  }
}
