import { createRequire } from 'node:module'
import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { AtUri } from '@atproto/syntax'
import { ensureIndexedActor, IngestDidResolver } from './ingest-event.mjs'
import { identityFetch } from './identity-fetch.mjs'
import { counterpartCollections } from './jetstream-event.mjs'

const require = createRequire(import.meta.resolve('@atproto/bsky'))
const { sql } = require('kysely')
const collectionOf = sql`split_part(record.uri, '/', 4)`

async function hydrate(db, index) {
  const candidates = await db.db.selectFrom('sunaba_tracking as tracking')
    .leftJoin('actor', 'actor.did', 'tracking.did')
    .select('tracking.did')
    .where('tracking.role', '=', 'counterpart').where('actor.did', 'is', null)
    .where(eb => eb.exists(eb.selectFrom('record').select('record.did')
      .whereRef('record.did', '=', 'tracking.did').where(collectionOf, 'in', counterpartCollections)))
    .execute()
  let hydrated = 0
  let failed = 0
  for (let i = 0; i < candidates.length; i += 4) {
    await Promise.all(candidates.slice(i, i + 4).map(({ did }) => db.db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${did}))`.execute(trx)
      if (await ensureIndexedActor(db.db, index, did, new Date().toISOString())) hydrated++
    }).catch(error => {
      failed++
      console.warn('Actor hydration failed', { did, reason: error.message })
    })))
  }
  console.log(JSON.stringify({ candidates: candidates.length, hydrated, failed }))
}

export async function pruneCounterpartRecords(db, index, log = console.log) {
  let cursor = ''
  let deleted = 0
  for (;;) {
    const rows = await db.transaction(async txn => {
      // Membership changes take a write lock on this table. Hold a share
      // lock for one batch so a promoted member cannot be purged.
      await sql`LOCK TABLE sunaba_member IN SHARE MODE`.execute(txn.db)
      if (!await txn.db.selectFrom('sunaba_member').select('did').limit(1).executeTakeFirst()) {
        throw new Error('Cannot prune before membership is populated')
      }
      const rows = await txn.db.selectFrom('record').select('record.uri')
        .where('record.uri', '>', cursor)
        .where(collectionOf, 'not in', counterpartCollections)
        .where(eb => eb.not(eb.exists(eb.selectFrom('sunaba_member').select('did')
          .whereRef('sunaba_member.did', '=', 'record.did'))))
        .where(eb => eb.not(eb.exists(eb.selectFrom('sunaba_inbound_record').select('uri')
          .whereRef('sunaba_inbound_record.uri', '=', 'record.uri'))))
        .orderBy('record.uri').limit(128).execute()
      const indexingTx = index.transact(txn)
      for (const row of rows) {
        const uri = new AtUri(row.uri)
        const indexer = indexingTx.findIndexerForCollection(uri.collection)
        if (indexer) await indexer.deleteRecord(uri)
        else await txn.db.deleteFrom('record').where('uri', '=', row.uri).execute()
      }
      return rows
    })
    if (!rows.length) break
    cursor = rows.at(-1).uri
    deleted += rows.length
    if (deleted % 4096 === 0) log(JSON.stringify({ deleted }))
  }
  return deleted
}

if (import.meta.main) {
  const [mode] = process.argv.slice(2)
  if (!['hydrate', 'prune'].includes(mode)) throw new Error('Specify hydrate or prune')
  if (mode === 'prune' && process.env.SUNABA_INLINE_AGGREGATES !== 'true') {
    throw new Error('Pruning requires inline aggregate updates')
  }
  const db = new Database({ url: process.env.DATABASE_URL, poolSize: 8 })
  const plcUrl = process.env.BSKY_DID_PLC_URL
  const idResolver = new IdResolver({ plcUrl, fetch: identityFetch })
  idResolver.did = new IngestDidResolver(plcUrl, identityFetch)
  const { indexingSvc: index } = new RepoSubscription({ service: '', db, idResolver })
  try {
    if (mode === 'hydrate') await hydrate(db, index)
    else console.log(JSON.stringify({ deleted: await pruneCounterpartRecords(db, index), complete: true }))
  } finally {
    await db.close()
  }
}
