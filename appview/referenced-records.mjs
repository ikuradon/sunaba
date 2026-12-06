import { WriteOpAction } from '@atproto/repo'
import { AtUri } from '@atproto/syntax'
import {
  actorIsUnavailable, authorUnavailable, ensureSnapshotActor, fetchProfile, fetchReferencedPost, indexFetchedRecord, insertMissingRecord,
  nextFetchRetry, pdsOrigin, profileUri, readActorState,
} from './counterpart-records.mjs'
import { lockDid } from './ingest-order.mjs'
import { activeReference, cacheAbsence, isCachedAbsent } from './reference-queue.mjs'

const retryLimit = 10
const retryWindow = 24 * 60 * 60 * 1000

function retryExpired(job, now = Date.now()) {
  return job.first_failure_at != null && now >= Number(job.first_failure_at) + retryWindow
}

async function targetState(db, uri) {
  const record = await db.selectFrom('record').select('cid').where('uri', '=', uri.toString()).executeTakeFirst()
  const version = await db.selectFrom('sunaba_event_version').select('key')
    .where('key', '=', `${uri.host}/${uri.collection}/${uri.rkey}`).executeTakeFirst()
  return { record, version, tombstoned: !record && Boolean(version) }
}

async function applyReference(db, uri, load) {
  return db.transaction().execute(async trx => {
    await lockDid(trx, uri.host)
    const key = uri.toString()
    const job = await trx.selectFrom('sunaba_reference_job').selectAll()
      .where('uri', '=', key).forUpdate().executeTakeFirst()
    if (!job || Number(job.retry_at) > Date.now()) return
    const actor = await readActorState(trx, uri.host)
    const blocked = await trx.selectFrom('sunaba_counterpart_blocked').select('did')
      .where('did', '=', uri.host).executeTakeFirst()
    const state = await targetState(trx, uri)
    let retry
    if (!state.tombstoned && await activeReference(trx, key)) {
      if (blocked || actorIsUnavailable(actor)) await cacheAbsence(trx, uri.host)
      else if (!await isCachedAbsent(trx, key, uri.host)) retry = await load(trx, actor, state)
    }
    if (retry) {
      await trx.updateTable('sunaba_reference_job').set(retry).where('uri', '=', key).execute()
    } else {
      await trx.deleteFrom('sunaba_reference_source').where('target_uri', '=', key).execute()
      await trx.deleteFrom('sunaba_reference_job').where('uri', '=', key).execute()
    }
  })
}

export async function referenceBatch({ db, index, resolver, stats, fetchRecord, logger = console }) {
  const dueCheck = await db.selectFrom('sunaba_reference_check').select('uri')
    .where('due', '<=', Date.now()).orderBy('due').orderBy('uri').executeTakeFirst()
  const jobs = await db.selectFrom('sunaba_reference_job').selectAll()
    .where('retry_at', '<=', Date.now()).orderBy('retry_at').orderBy('uri').limit(dueCheck ? 3 : 4).execute()
  const hosts = new Map()
  const resolved = new Map()
  const resolve = did => {
    if (!resolved.has(did)) resolved.set(did, resolver.did.resolveAtprotoData(did))
    return resolved.get(did)
  }
  const errorRetry = async (trx, job, did, error) => {
    if (authorUnavailable(error)) {
      await cacheAbsence(trx, did)
      return
    }
    const now = Date.now()
    const firstFailure = Number(job.first_failure_at ?? now)
    const retry = nextFetchRetry(error, job.attempts, now)
    if (retry.attempts >= retryLimit || retryExpired(job, now)) {
      await cacheAbsence(trx, did)
      logger.warn('Referenced record retry budget exhausted', { uri: job.uri, kind: error.name })
      return
    }
    logger.warn('Referenced record fetch deferred', { uri: job.uri, kind: error.name, httpStatus: error.httpStatus })
    return { ...retry, first_failure_at: firstFailure, retry_at: Math.min(retry.retry_at, firstFailure + retryWindow) }
  }
  await Promise.all(jobs.map(async job => {
    const uri = new AtUri(job.uri)
    const { host: did } = uri
    try {
      if (retryExpired(job)) return applyReference(db, uri, async trx => {
        await cacheAbsence(trx, did)
        logger.warn('Referenced record retry budget expired', { uri: job.uri })
      })
      const state = await targetState(db, uri)
      if (state.tombstoned || !await activeReference(db, job.uri) ||
          await isCachedAbsent(db, job.uri, did) || actorIsUnavailable(await readActorState(db, did)) ||
          await db.selectFrom('sunaba_counterpart_blocked').select('did').where('did', '=', did).executeTakeFirst()) {
        return applyReference(db, uri, () => ({ attempts: 0, retry_at: 0 }))
      }
      const { pds, handle } = await resolve(did)
      const origin = pdsOrigin(pds)
      const hostJob = (hosts.get(origin) ?? Promise.resolve()).then(async () => {
        if (await isCachedAbsent(db, job.uri, did)) {
          return applyReference(db, uri, () => ({ attempts: 0, retry_at: 0 }))
        }
        const post = state.record ? undefined : await fetchReferencedPost(origin, uri, fetchRecord, logger)
        if (!state.record && !post) {
          await applyReference(db, uri, async trx => {
            if (post === null) await cacheAbsence(trx, job.uri)
          })
          return
        }
        const storedProfile = await db.selectFrom('record').select('uri')
          .where('uri', '=', profileUri(did)).executeTakeFirst()
        let profile
        let profileError
        if (!storedProfile) {
          try {
            profile = await fetchProfile(origin, did, fetchRecord, logger)
          } catch (error) {
            profileError = error
          }
        }
        const actor = await readActorState(db, did)
        const verifiedHandle = !actor && await resolver.handle.resolve(handle).catch(() => null) === did
          ? handle.toLowerCase() : null
        await applyReference(db, uri, async (trx, currentActor, current) => {
          if (profileError && authorUnavailable(profileError)) return errorRetry(trx, job, did, profileError)
          if (!currentActor) await ensureSnapshotActor(trx, did, verifiedHandle)
          if (post && !current.record) {
            // Persist provenance before the indexer's separate write transaction.
            await db.insertInto('sunaba_reference_only').values({ uri: job.uri })
              .onConflict(c => c.column('uri').doNothing()).execute()
            if (await insertMissingRecord(trx, index, did, post, logger)) {
              await scheduleReferenceChecks(trx, post)
              stats.referenceImported = (stats.referenceImported ?? 0) + 1
            }
          }
          if (profile) await insertMissingRecord(trx, index, did, profile, logger)
          if (profileError) return errorRetry(trx, job, did, profileError)
        })
      })
      hosts.set(origin, hostJob.catch(() => {}))
      await hostJob
    } catch (error) {
      await applyReference(db, uri, trx => errorRetry(trx, job, did, error))
    }
  }))
  if (dueCheck) await recheckReference(db, index, new AtUri(dueCheck.uri), resolve, fetchRecord, logger)
  const pending = await db.selectFrom('sunaba_reference_job').select(eb => eb.fn.countAll().as('n'))
    .executeTakeFirstOrThrow()
  stats.referencePending = Number(pending.n)
  await db.deleteFrom('sunaba_reference_negative').where('expires', '<=', Date.now()).execute()
  await db.deleteFrom('sunaba_reference_negative').where('key', 'in',
    db.selectFrom('sunaba_reference_negative').select('key').orderBy('expires', 'desc')
      .orderBy('key').offset(10000)).execute()
}

const day = 24 * 60 * 60 * 1000

async function scheduleReferenceChecks(trx, record) {
  const created = Date.parse(record.value.createdAt)
  const now = Date.now()
  if (!Number.isFinite(created) || created > now || created + 7 * day <= now) return
  const first = created + day
  const last = created + 7 * day
  await trx.insertInto('sunaba_reference_check').values({
    uri: record.uri.toString(), due: first > now ? first : last, final_due: first > now ? last : null,
  }).onConflict(c => c.column('uri').doNothing()).execute()
}

async function referenceOnlyState(db, uri) {
  const { record, version } = await targetState(db, uri)
  const marker = await db.selectFrom('sunaba_reference_only').select('uri')
    .where('uri', '=', uri.toString()).executeTakeFirst()
  return marker && !version ? record : undefined
}

async function recheckReference(db, index, uri, resolve, fetchRecord, logger) {
  const key = uri.toString()
  const claim = await db.transaction().execute(async trx => {
    await lockDid(trx, uri.host)
    const check = await trx.selectFrom('sunaba_reference_check').selectAll()
      .where('uri', '=', key).forUpdate().executeTakeFirst()
    if (!check || Number(check.due) > Date.now()) return
    const record = await referenceOnlyState(trx, uri)
    // Consume the checkpoint ahead of the HTTP request, including on timeout.
    if (record && Number(check.final_due) > Date.now()) {
      await trx.updateTable('sunaba_reference_check').set({ due: check.final_due, final_due: null })
        .where('uri', '=', key).execute()
    } else {
      await trx.deleteFrom('sunaba_reference_check').where('uri', '=', key).execute()
    }
    if (!record) return
    const accountVersion = await trx.selectFrom('sunaba_event_version').select('time_us')
      .where('key', '=', uri.host).executeTakeFirst()
    return { cid: record.cid, accountVersion: accountVersion?.time_us }
  })
  if (!claim) return
  let fetched
  try {
    const { pds } = await resolve(uri.host)
    fetched = await fetchReferencedPost(pdsOrigin(pds), uri, fetchRecord, logger)
  } catch (error) {
    if (authorUnavailable(error)) fetched = null
    else logger.warn('Referenced record recheck failed', { uri: key, kind: error.name, httpStatus: error.httpStatus })
  }
  if (fetched === undefined) return
  await db.transaction().execute(async trx => {
    await lockDid(trx, uri.host)
    const current = await referenceOnlyState(trx, uri)
    if (current?.cid !== claim.cid) return
    const accountVersion = await trx.selectFrom('sunaba_event_version').select('time_us')
      .where('key', '=', uri.host).executeTakeFirst()
    if (accountVersion?.time_us !== claim.accountVersion) return
    if (fetched === null) {
      await index.deleteRecord(uri)
      await cacheAbsence(trx, key)
    } else if (String(fetched.cid) !== current.cid) {
      await indexFetchedRecord(index, fetched, WriteOpAction.Update, logger)
    }
  })
}
