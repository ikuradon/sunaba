import { setTimeout as delay } from 'node:timers/promises'
import { Database } from '@atproto/bsky'
import { enqueueReferences, referencedPosts } from './reference-queue.mjs'

const args = process.argv.slice(2)
if (args.some(arg => arg !== '--apply')) throw new Error('Usage: backfill-referenced-records.mjs [--apply]')
const database = new Database({ url: process.env.DATABASE_URL, poolSize: 2 })
const pageSize = 250
async function* historicalPosts(db) {
  let cursor = ''
  for (;;) {
    const batch = await db.selectFrom('record as r').select(['r.uri', 'r.cid', 'r.json'])
      .where('r.uri', '>', cursor).where('r.uri', 'like', 'at://%/app.bsky.feed.post/%')
      .where(eb => eb.not(eb.exists(eb.selectFrom('sunaba_reference_only as imported').select('imported.uri')
        .whereRef('imported.uri', '=', 'r.uri'))))
      .orderBy('r.uri').limit(pageSize).execute()
    if (!batch.length) return
    yield batch.map(({ uri, cid, json }) => ({ uri, cid, value: typeof json === 'string' ? JSON.parse(json) : json }))
    cursor = batch.at(-1).uri
  }
}

try {
  await database.db.connection().execute(async db => {
    await db.schema.createTable('sunaba_reference_sweep').temporary()
      .addColumn('uri', 'text', c => c.primaryKey()).execute()
    let scanned = 0
    for await (const batch of historicalPosts(db)) {
      const targets = new Set()
      for (const row of batch) {
        for (const uri of referencedPosts(row.value)) if (uri !== row.uri) targets.add(uri)
      }
      if (targets.size) await db.insertInto('sunaba_reference_sweep').values([...targets].map(uri => ({ uri })))
        .onConflict(c => c.column('uri').doNothing()).execute()
      scanned += batch.length
    }
    const missing = async () => Number((await db.selectFrom('sunaba_reference_sweep as sweep')
      .leftJoin('record as r', 'r.uri', 'sweep.uri').where('r.uri', 'is', null)
      .select(eb => eb.fn.countAll().as('count')).executeTakeFirstOrThrow()).count)
    const before = await missing()
    console.log(JSON.stringify({ scanned, before }))
    if (before && args.includes('--apply')) {
      // Discover the same eligible source posts with their current CIDs, and
      // feed the live queue in bounded batches. The live worker does the GETs.
      for await (const batch of historicalPosts(db)) {
        for (const row of batch) await enqueueReferences(db, row)
      }
      // Bound the foreground wait. Scheduled retries continue in Jetstream.
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline && await missing()) await delay(2500)
    }
    console.log(JSON.stringify({ scanned, before, after: await missing() }))
  })
} finally {
  await database.close()
}
