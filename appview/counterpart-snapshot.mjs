import { randomUUID } from 'node:crypto'
import { DidNotFoundError } from '@atproto/identity'
import { CounterpartRepoNotFound, fetchPosts, fetchProfile, insertMissingRecord, pdsOrigin, profileUri, withCounterpart } from './counterpart-records.mjs'

const missingTtl = 24 * 60 * 60 * 1000
const maxBackoff = 6 * 60 * 60 * 1000
const maxExponent = Math.ceil(Math.log2(maxBackoff / 5000))

export async function applySnapshot(db, job, apply) {
  return withCounterpart(db, job.did, async trx => {
    const current = await trx.selectFrom('sunaba_counterpart_snapshot').selectAll()
      .where('did', '=', job.did).executeTakeFirst()
    const blocked = await trx.selectFrom('sunaba_counterpart_blocked').select('did')
      .where('did', '=', job.did).executeTakeFirst()
    const actor = await trx.selectFrom('actor').select(['upstreamStatus', 'takedownRef'])
      .where('did', '=', job.did).executeTakeFirst()
    if (!current || current.generation !== job.generation || blocked ||
        actor?.upstreamStatus != null || actor?.takedownRef != null) return
    return apply(trx)
  })
}

export async function snapshotBatch({ db, index, resolver, stats, fetchRecord, logger = console }) {
  // Seed rows after account restoration or when upgrading an existing DB.
  const unseeded = await db.selectFrom('sunaba_tracking as t').select('t.did')
    .where('t.role', '=', 'counterpart')
    .where(eb => eb.not(eb.exists(eb.selectFrom('sunaba_counterpart_snapshot as s').select('s.did')
      .whereRef('s.did', '=', 't.did')))).limit(32).execute()
  for (const { did } of unseeded) {
    await withCounterpart(db, did, trx => trx.insertInto('sunaba_counterpart_snapshot')
      .values({ did, generation: randomUUID(), retry_at: 0 })
      .onConflict(c => c.column('did').doNothing()).execute())
  }
  const jobs = await db.selectFrom('sunaba_counterpart_snapshot as s').selectAll('s')
    .innerJoin('sunaba_tracking as t', 's.did', 't.did').where('t.role', '=', 'counterpart')
    .leftJoin('sunaba_counterpart_blocked as b', 's.did', 'b.did').where('b.did', 'is', null)
    .leftJoin('actor as a', 's.did', 'a.did').where('a.upstreamStatus', 'is', null)
    .where('a.takedownRef', 'is', null).where(eb => eb.or([
      eb('s.retry_at', '<=', Date.now()),
      eb.and([eb('s.retry_at', 'is', null), eb('s.attempts', '>', 0)]),
    ]))
    .orderBy('s.retry_at').orderBy('s.did').limit(4).execute()
  const hosts = new Map()
  await Promise.all(jobs.map(async job => {
    const { did, generation } = job
    const update = (trx, values) => trx.updateTable('sunaba_counterpart_snapshot').set(values)
      .where('did', '=', did).where('generation', '=', generation).execute()
    try {
      const { pds, handle } = await resolver.did.resolveAtprotoData(did)
      const origin = pdsOrigin(pds)
      const hostJob = (hosts.get(origin) ?? Promise.resolve()).then(async () => {
        let profileDone = job.profile_done
        if (!profileDone) {
          const existing = await db.selectFrom('record').select('uri')
            .where('uri', '=', profileUri(did)).executeTakeFirst()
          const record = existing ? undefined : await fetchProfile(origin, did, fetchRecord, logger)
          const actor = await db.selectFrom('actor').select('did').where('did', '=', did).executeTakeFirst()
          const verifiedHandle = !actor && await resolver.handle.resolve(handle).catch(() => null) === did
            ? handle.toLowerCase() : null
          const accepted = await applySnapshot(db, job, async trx => {
            if (!actor) {
              // The DID document and handle were verified outside the transaction.
              const values = { did, indexedAt: new Date().toISOString() }
              await trx.insertInto('actor').values({ ...values, handle: verifiedHandle })
                .onConflict(c => c.doNothing()).execute()
              await trx.insertInto('actor').values(values).onConflict(c => c.doNothing()).execute()
            }
            if (record) await insertMissingRecord(trx, index, did, record, logger)
            profileDone = record !== null
            await update(trx, { profile_done: profileDone })
            return true
          })
          if (!accepted) return
        }
        const records = job.posts_done ? [] : await fetchPosts(origin, did, fetchRecord, logger)
        const accepted = await applySnapshot(db, job, async trx => {
          for (const record of records) await insertMissingRecord(trx, index, did, record, logger)
          await update(trx, { posts_done: true, attempts: 0, retry_at: profileDone ? null : Date.now() + missingTtl })
          return true
        })
        if (accepted) stats.snapshotCompleted = (stats.snapshotCompleted ?? 0) + 1
      })
      hosts.set(origin, hostJob.catch(() => {}))
      await hostJob
    } catch (error) {
      const absent = error instanceof DidNotFoundError || error instanceof CounterpartRepoNotFound
      if (!absent) stats.snapshotFailures = (stats.snapshotFailures ?? 0) + 1
      logger.warn(absent ? 'Counterpart unavailable' : 'Counterpart snapshot failed',
        { did, kind: error.name, code: error.code, httpStatus: error.httpStatus })
      const attempts = absent ? 0 : Math.min(job.attempts + 1, maxExponent)
      const delay = absent ? missingTtl : Math.min(maxBackoff, 5000 * 2 ** attempts)
      await applySnapshot(db, job, trx => update(trx, { attempts, retry_at: Date.now() + delay }))
    }
  }))
  const waiting = await db.selectFrom('sunaba_counterpart_snapshot').select(eb => [
    eb.fn.countAll().filterWhere('attempts', '>', 0).as('retrying'),
    eb.fn.countAll().filterWhere('attempts', '=', 0).filterWhere('retry_at', '>', 0).as('absent'),
  ]).executeTakeFirstOrThrow()
  stats.snapshotRetrying = Number(waiting.retrying)
  stats.snapshotAbsent = Number(waiting.absent)
}
