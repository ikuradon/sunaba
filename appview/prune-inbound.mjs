import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { AtUri } from '@atproto/syntax'
import { identityFetch } from './identity-fetch.mjs'
import { lockDid } from './ingest-order.mjs'
import { counterpartCollections } from './jetstream-event.mjs'

// Stop jetstream-inbound first. Keep any records that also belong to
// membership, the counterpart stream, or the referenced-record fetcher.
const mode = process.argv[2]
const dryRun = mode === '--dry-run'
if (!dryRun && (mode !== '--apply' || process.env.SUNABA_INLINE_AGGREGATES !== 'true')) {
  throw new Error('Use --dry-run, or --apply with SUNABA_INLINE_AGGREGATES=true')
}
const database = new Database({ url: process.env.DATABASE_URL })
const resolver = new IdResolver({ plcUrl: process.env.BSKY_DID_PLC_URL, fetch: identityFetch })
const { indexingSvc } = new RepoSubscription({ db: database, service: '', idResolver: resolver })
const db = database.db
let removed = 0
let retained = 0
try {
  if (!await db.selectFrom('sunaba_member').select('did').limit(1).executeTakeFirst()) {
    throw new Error('Populate membership before pruning inbound records')
  }
  let cursor = ''
  while (true) {
    const authors = await db.selectFrom('sunaba_inbound_author').select('did')
      .where('did', '>', cursor).orderBy('did').limit(64).execute()
    if (!authors.length) break
    for (const { did } of authors) {
      const result = await database.transaction(async txn => {
        const trx = txn.db
        if (!dryRun) await lockDid(trx, did)
        const member = await trx.selectFrom('sunaba_member').select('did').where('did', '=', did).executeTakeFirst()
        const tracked = trx.selectFrom('sunaba_tracking').select('role').where('did', '=', did)
        const tracking = await (dryRun ? tracked : tracked.forShare()).executeTakeFirst()
        const records = await trx.selectFrom('sunaba_inbound_record').select('uri').where('did', '=', did).execute()
        const index = indexingSvc.transact(txn)
        let deleted = 0
        for (const row of records) {
          const uri = new AtUri(row.uri)
          if (member || (tracking?.role === 'counterpart' && counterpartCollections.includes(uri.collection))) continue
          const reference = await trx.selectFrom('sunaba_reference_only').select('uri').where('uri', '=', row.uri).executeTakeFirst()
          if (reference) continue
          if (!dryRun) {
            await index.findIndexerForCollection(uri.collection).deleteRecord(uri, true)
            await trx.deleteFrom('sunaba_event_version').where('key', '=', row.uri.slice(5)).execute()
          }
          deleted++
        }
        if (dryRun) return { removed: deleted, retained: records.length - deleted }
        await trx.deleteFrom('sunaba_inbound_record').where('did', '=', did).execute()
        await trx.deleteFrom('sunaba_inbound_profile').where('did', '=', did).execute()
        await trx.deleteFrom('sunaba_inbound_profile_version').where('did', '=', did).execute()
        await trx.deleteFrom('sunaba_inbound_author').where('did', '=', did).execute()
        if (!tracking && !member) {
          const surviving = await trx.selectFrom('record').select('uri').where('did', '=', did).executeTakeFirst()
          if (!surviving) await trx.deleteFrom('actor').where('did', '=', did).execute()
        }
        return { removed: deleted, retained: records.length - deleted }
      })
      removed += result.removed
      retained += result.retained
      cursor = did
    }
  }
  if (!dryRun) await db.deleteFrom('sunaba_jetstream_cursor').where('stream', '=', 'inbound').execute()
  console.log(JSON.stringify(dryRun ? { wouldRemove: removed, wouldRetain: retained } : { removed, retained }))
} finally {
  await database.close()
}
