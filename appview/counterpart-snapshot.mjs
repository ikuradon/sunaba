import { randomUUID } from 'node:crypto'
import { fetchPosts, fetchProfile, insertMissingRecord, pdsOrigin, profileUri, withCounterpart } from './counterpart-records.mjs'

const retryLimit = 5
const missingTtl = 24 * 60 * 60 * 1000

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

export async function snapshotBatch({ db, index, resolver, stats }) {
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
    .where('a.takedownRef', 'is', null).where('s.retry_at', '<=', Date.now())
    .orderBy('s.retry_at').orderBy('s.did').limit(4).execute()
  const hosts = new Map()
  await Promise.all(jobs.map(async job => {
    const { did, generation } = job
    const update = (trx, values) => trx.updateTable('sunaba_counterpart_snapshot').set(values)
      .where('did', '=', did).where('generation', '=', generation).execute()
    try {
      const { pds, handle } = await resolver.did.resolveAtprotoData(did)
      const origin = pdsOrigin(pds)
      const process = (hosts.get(origin) ?? Promise.resolve()).then(async () => {
        let profileDone = job.profile_done
        if (!profileDone) {
          const existing = await db.selectFrom('record').select('uri')
            .where('uri', '=', profileUri(did)).executeTakeFirst()
          const record = !existing && await fetchProfile(origin, did)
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
            if (record) await insertMissingRecord(trx, index, did, record)
            profileDone = Boolean(existing || record)
            await update(trx, { profile_done: profileDone })
            return true
          })
          if (!accepted) return
        }
        const records = job.posts_done ? [] : await fetchPosts(origin, did)
        await applySnapshot(db, job, async trx => {
          for (const record of records) await insertMissingRecord(trx, index, did, record)
          await update(trx, { posts_done: true, attempts: 0, retry_at: profileDone ? null : Date.now() + missingTtl })
        })
        stats.snapshotCompleted = (stats.snapshotCompleted ?? 0) + 1
      })
      hosts.set(origin, process.catch(() => {}))
      await process
    } catch (error) {
      stats.snapshotFailures = (stats.snapshotFailures ?? 0) + 1
      console.warn('Counterpart snapshot failed', { did, kind: error.name, code: error.code })
      const attempts = job.attempts + 1
      await applySnapshot(db, job, trx => update(trx, {
        attempts,
        retry_at: attempts >= retryLimit ? null : Date.now() + 5000 * 2 ** attempts,
      }))
    }
  }))
}
