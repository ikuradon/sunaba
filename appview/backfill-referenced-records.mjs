import { Database } from '@atproto/bsky'
import { referencesPaused } from './reference-fetch-budget.mjs'
import { enqueueReferences, referencedPosts } from './reference-queue.mjs'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const limitArg = args.find(arg => arg.startsWith('--limit='))
const limit = limitArg ? Number(limitArg.slice(8)) : 250
if (args.some(arg => arg !== '--apply' && arg !== limitArg) ||
    !Number.isInteger(limit) || limit < 1 || limit > 1000) {
  throw new Error('Usage: backfill-referenced-records.mjs [--apply] [--limit=1..1000]')
}

const database = new Database({ url: process.env.DATABASE_URL, poolSize: 3 })
const stateTable = 'sunaba_reference_sweep_state'
const campaign = 'references-seven-day-v1'
const campaignLimit = 5000
const week = 7 * 24 * 60 * 60 * 1000
const now = Date.now()
const defaults = { id: campaign, since: new Date(now - week).toISOString(),
  until: new Date(now).toISOString(), cursor: '', queued: 0, done: false }

async function* historicalPosts(db, window, cursor = '') {
  for (;;) {
    const batch = await db.selectFrom('post as p').innerJoin('record as r', 'r.uri', 'p.uri')
      .innerJoin('sunaba_tracking as t', 't.did', 'p.creator').select(['r.uri', 'r.cid', 'r.json'])
      .where('p.uri', '>', cursor).where('p.createdAt', '>=', window.since)
      .where('p.createdAt', '<=', window.until).where('t.role', 'in', ['member', 'counterpart'])
      .where(eb => eb.not(eb.exists(eb.selectFrom('sunaba_reference_only as imported').select('imported.uri')
        .whereRef('imported.uri', '=', 'r.uri'))))
      .orderBy('p.uri').limit(250).execute()
    if (!batch.length) return
    for (const { uri, cid, json } of batch) {
      yield { uri, cid, value: typeof json === 'string' ? JSON.parse(json) : json }
    }
    cursor = batch.at(-1).uri
  }
}

try {
  if (await referencesPaused()) {
    console.log(JSON.stringify({ stopped: 'pause file' }))
  } else await database.db.connection().execute(async db => {
    if (apply) {
      await db.insertInto(stateTable).values(defaults).onConflict(c => c.column('id').doNothing()).execute()
    }
    const readState = (executor = db) => executor.selectFrom(stateTable).selectAll().where('id', '=', campaign)
    const window = await readState().executeTakeFirst() ?? defaults
    await db.schema.createTable('sunaba_reference_sweep').temporary()
      .addColumn('uri', 'text', c => c.primaryKey()).execute()

    let scanned = 0
    let targets = new Set()
    const flush = async () => {
      if (!targets.size) return
      await db.insertInto('sunaba_reference_sweep').values([...targets].map(uri => ({ uri })))
        .onConflict(c => c.column('uri').doNothing()).execute()
      targets = new Set()
    }
    for await (const row of historicalPosts(db, window)) {
      if (await referencesPaused()) { console.log(JSON.stringify({ scanned, stopped: 'pause file' })); return }
      for (const uri of referencedPosts(row.value)) if (uri !== row.uri) targets.add(uri)
      if (++scanned % 250 === 0) await flush()
    }
    await flush()
    const missing = async () => Number((await db.selectFrom('sunaba_reference_sweep as sweep')
      .leftJoin('record as r', 'r.uri', 'sweep.uri').where('r.uri', 'is', null)
      .select(eb => eb.fn.countAll().as('count')).executeTakeFirstOrThrow()).count)
    const before = await missing()
    console.log(JSON.stringify({ since: window.since, until: window.until, scanned, before }))

    let admitted = 0
    let stopped
    if (apply && !window.done && window.queued < campaignLimit) {
      for await (const row of historicalPosts(db, window, window.cursor)) {
        if (await referencesPaused()) { stopped = 'pause file'; break }
        const outcome = await db.transaction().execute(async trx => {
          const state = await readState(trx).forUpdate().executeTakeFirstOrThrow()
          if (state.done || state.cursor >= row.uri) return { queued: 0 }
          const budget = Math.min(limit - admitted, campaignLimit - state.queued)
          if (budget <= 0) return { queued: 0, stop: 'limit' }
          const result = await enqueueReferences(trx, row, false, budget)
          await trx.updateTable(stateTable).set({
            queued: state.queued + result.queued,
            cursor: result.full ? state.cursor : row.uri,
          }).where('id', '=', campaign).execute()
          return { queued: result.queued, stop: result.full ? 'queue or admission limit' : undefined }
        })
        admitted += outcome.queued
        if (outcome.stop) { stopped = outcome.stop; break }
      }
      if (!stopped) await db.updateTable(stateTable).set({ done: true }).where('id', '=', campaign).execute()
    }
    const progress = await readState().executeTakeFirst()
    console.log(JSON.stringify({ scanned, before, after: await missing(), admitted,
      totalQueued: progress?.queued ?? 0, cursor: progress?.cursor, done: progress?.done ?? false, stopped }))
  })
} finally {
  await database.close()
}
