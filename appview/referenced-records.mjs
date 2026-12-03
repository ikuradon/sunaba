import { AtUri } from '@atproto/syntax'
import {
  actorIsUnavailable, ensureSnapshotActor, fetchProfile, fetchReferencedPost, insertMissingRecord,
  missingTtl, nextFetchRetry, pdsOrigin, profileUri, readActorState,
} from './counterpart-records.mjs'
import { lockDid } from './ingest-order.mjs'
import { activeReference } from './reference-queue.mjs'

async function targetState(db, uri) {
  const record = await db.selectFrom('record').select('uri').where('uri', '=', uri.toString()).executeTakeFirst()
  const version = !record && await db.selectFrom('sunaba_event_version').select('key')
    .where('key', '=', `${uri.host}/${uri.collection}/${uri.rkey}`).executeTakeFirst()
  return { record, tombstoned: Boolean(version) }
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
      retry = blocked || actorIsUnavailable(actor)
        ? { attempts: 0, retry_at: Date.now() + missingTtl }
        : await load(trx, actor, state)
    }
    if (retry) {
      await trx.updateTable('sunaba_reference_job').set(retry).where('uri', '=', key).execute()
    } else {
      await trx.deleteFrom('sunaba_reference_job').where('uri', '=', key).execute()
    }
  })
}

export async function referenceBatch({ db, index, resolver, stats, fetchRecord, logger = console }) {
  const jobs = await db.selectFrom('sunaba_reference_job').selectAll()
    .where('retry_at', '<=', Date.now()).orderBy('retry_at').orderBy('uri').limit(4).execute()
  const hosts = new Map()
  const errorRetry = (job, error) => {
    const retry = nextFetchRetry(error, job.attempts)
    logger.warn('Referenced record fetch deferred', { uri: job.uri, kind: error.name, httpStatus: error.httpStatus })
    return retry
  }
  await Promise.all(jobs.map(async job => {
    const uri = new AtUri(job.uri)
    const { host: did } = uri
    try {
      const state = await targetState(db, uri)
      if (state.tombstoned || !await activeReference(db, job.uri)) {
        return applyReference(db, uri, () => ({ attempts: 0, retry_at: 0 }))
      }
      const { pds, handle } = await resolver.did.resolveAtprotoData(did)
      const origin = pdsOrigin(pds)
      const hostJob = (hosts.get(origin) ?? Promise.resolve()).then(async () => {
        const post = state.record ? undefined : await fetchReferencedPost(origin, uri, fetchRecord, logger)
        if (!state.record && !post) {
          await applyReference(db, uri, () => post === null
            ? { attempts: 0, retry_at: Date.now() + missingTtl } : undefined)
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
          if (!currentActor) await ensureSnapshotActor(trx, did, verifiedHandle)
          if (post && !current.record) {
            // Persist provenance before the indexer's separate write transaction.
            await db.insertInto('sunaba_reference_only').values({ uri: job.uri })
              .onConflict(c => c.column('uri').doNothing()).execute()
            if (await insertMissingRecord(trx, index, did, post, logger)) {
              stats.referenceImported = (stats.referenceImported ?? 0) + 1
            }
          }
          if (profile) await insertMissingRecord(trx, index, did, profile, logger)
          if (profileError) return errorRetry(job, profileError)
          if (profile === null) return { attempts: 0, retry_at: Date.now() + missingTtl }
        })
      })
      hosts.set(origin, hostJob.catch(() => {}))
      await hostJob
    } catch (error) {
      await applyReference(db, uri, () => errorRetry(job, error))
    }
  }))
}
