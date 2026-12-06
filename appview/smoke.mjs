import assert from 'node:assert/strict'
import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { AtUri } from '@atproto/syntax'
import { cidForCbor } from '@atproto/lex-data'
import { encode } from '@atproto/lex-cbor'
import { WriteOpAction } from '@atproto/repo'
import * as tap from '@atproto/tap'
assert.ok(Object.keys(tap).length)
const db = new Database({ url: process.env.DATABASE_URL })
const uri = new AtUri('at://did:plc:aaaaaaaaaaaaaaaaaaaaaaaa/app.bsky.feed.post/' + crypto.randomUUID())
const record = { $type: uri.collection, text: 'sunaba smoke', createdAt: new Date().toISOString() }
try {
  await db.migrateToLatestOrThrow()
  const subscription = new RepoSubscription({ service: '', db, idResolver: new IdResolver({ plcUrl: process.env.PLC_URL ?? 'https://plc.sunaba.test' }), backgroundConcurrency: 1 })
  const cid = await cidForCbor(encode(record))
  await subscription.indexingSvc.indexRecord(uri, cid, record, WriteOpAction.Create, record.createdAt, { disableNotifs: true })
  await subscription.background.processAll()
  const stored = await db.db.selectFrom('record').select('cid').where('uri', '=', uri.toString()).executeTakeFirstOrThrow()
  assert.equal(stored.cid, cid.toString())
  console.log('import, migrate, and index smoke passed')
} finally {
  await db.close()
}
