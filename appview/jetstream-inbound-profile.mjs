import { parseCid } from '@atproto/lex-data'
import { AtUri } from '@atproto/syntax'
import { lockDid } from './ingest-order.mjs'
import { identityFetch } from './identity-fetch.mjs'
import { jetstreamEvent } from './jetstream-event.mjs'

const collection = 'app.bsky.actor.profile'
const maxProfileBytes = 256 * 1024

export async function fetchInboundProfile(idResolver, did, signal, fetchProfile = identityFetch) {
  const data = await idResolver.did.resolveAtprotoData(did)
  const endpoint = new URL(data.pds)
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Invalid profile PDS endpoint')
  }
  const url = new URL(endpoint.href.replace(/\/$/, '') + '/xrpc/com.atproto.repo.getRecord')
  url.search = new URLSearchParams({ repo: did, collection, rkey: 'self' })
  const response = await fetchProfile(url.toString(), {
    redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
  })
  if (response.status === 404) {
    await response.body?.cancel()
    return
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Profile PDS HTTP ' + response.status)
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxProfileBytes) throw new Error('Profile response exceeds limit')
    chunks.push(chunk)
  }
  const result = JSON.parse(Buffer.concat(chunks))
  const uri = `at://${did}/${collection}/self`
  if (result.uri !== uri || result.value?.$type !== collection) throw new Error('Profile URI or type mismatch')
  const event = jetstreamEvent({ did, time_us: Date.now() * 1000, kind: 'commit',
    commit: { collection, rkey: 'self', operation: 'create', cid: result.cid, record: result.value } })
  if (!event) throw new Error('Invalid profile record')
  return { uri, event: { ...event, live: false } }
}

export function profileQueue(database, idResolver, index, stats, signal) {
  const db = database.db
  const maxAttempts = 6
  return async () => {
    const jobs = await db.selectFrom('sunaba_inbound_profile as job')
      .innerJoin('sunaba_inbound_profile_version as version', 'version.did', 'job.did')
      .select(['job.did', 'job.attempts', 'job.retry_at', 'version.time_us'])
      .where('retry_at', '<=', Date.now()).orderBy('retry_at').limit(3).execute()
    await Promise.all(jobs.map(async job => {
      const { did, attempts } = job
      const timestamp = new Date().toISOString()
      let profile
      let failure
      try {
        const member = await db.selectFrom('sunaba_member').select('did').where('did', '=', did).executeTakeFirst()
        if (!member) {
          await index.indexHandle(did, timestamp, true)
          const actor = await db.selectFrom('actor').select('handle').where('did', '=', did).executeTakeFirst()
          if (!actor?.handle) throw new Error('Handle failed bidirectional verification')
          profile = await fetchInboundProfile(idResolver, did, signal)
        }
      } catch (error) {
        if (signal.aborted) return
        failure = error
      }
      const finalize = applyProfile => database.transaction(async txn => {
        const trx = txn.db
        await lockDid(trx, did)
        const current = await trx.selectFrom('sunaba_inbound_profile as job')
          .innerJoin('sunaba_inbound_profile_version as version', 'version.did', 'job.did')
          .select('job.did').where('job.did', '=', did).where('job.retry_at', '=', job.retry_at)
          .where('version.time_us', '=', job.time_us).executeTakeFirst()
        if (!current) return
        const tracking = await trx.selectFrom('sunaba_tracking').select('role').where('did', '=', did).executeTakeFirst()
        if (applyProfile && profile && !tracking) {
          const { uri, event } = profile
          const existing = await trx.selectFrom('record').select('uri').where('uri', '=', uri).executeTakeFirst()
          if (!existing) {
            const indexer = index.transact(txn).findIndexerForCollection(collection)
            await indexer.insertRecord(new AtUri(uri), parseCid(event.cid), event.record, timestamp, { disableNotifs: true })
            if (!await trx.selectFrom('record').select('uri').where('uri', '=', uri).executeTakeFirst()) {
              throw new Error('Profile was rejected by the indexer')
            }
            await trx.insertInto('sunaba_inbound_record').values({ uri, did })
              .onConflict(c => c.column('uri').doNothing()).execute()
          }
        }
        const retry = attempts + 1 < maxAttempts ? Date.now() + 15_000 * 2 ** attempts : null
        await trx.updateTable('sunaba_inbound_profile')
          .set(applyProfile ? { attempts: 0, retry_at: null } : { attempts: attempts + 1, retry_at: retry })
          .where('did', '=', did).execute()
        return true
      })
      if (!failure) {
        try {
          if (await finalize(true)) stats.profiles++
          return
        } catch (error) { failure = error }
      }
      if (signal.aborted) return
      if (await finalize(false)) {
        stats.profileRetries++
        if (attempts === 0 || attempts + 1 === maxAttempts) {
          console.warn('Inbound profile verification failed', { did, attempt: attempts + 1, kind: failure.name })
        }
      }
    }))
    const [pending, failed] = await Promise.all([
      db.selectFrom('sunaba_inbound_profile').select(eb => eb.fn.countAll().as('count'))
        .where('retry_at', 'is not', null).executeTakeFirst(),
      db.selectFrom('sunaba_inbound_profile').select(eb => eb.fn.countAll().as('count'))
        .where('retry_at', 'is', null).where('attempts', '>=', maxAttempts).executeTakeFirst(),
    ])
    stats.profilePending = Number(pending.count)
    stats.profileFailed = Number(failed.count)
  }
}
