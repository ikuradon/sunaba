import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { cidForLex } from '@atproto/lex-cbor'
import { handleTapEvent, relatedDids } from './ingest-event.mjs'

test('counterpart DIDs come from follow, reply, quote and like', () => {
  const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
  const target = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
  const ref = { uri: 'at://' + target + '/app.bsky.feed.post/test' }
  const examples = [
    ['app.bsky.graph.follow', { subject: target }],
    ['app.bsky.feed.like', { subject: ref }],
    ['app.bsky.feed.post', { reply: { root: ref, parent: ref } }],
    ['app.bsky.feed.post', { embed: { record: { record: ref } } }],
  ]
  for (const [collection, record] of examples) assert.deepEqual(relatedDids({ did, collection, record }), [target])
})

test('backfill, redelivery after lost ack and a subsequent live event', async () => {
  const db = new Database({ url: process.env.DATABASE_URL, schema: 'sunaba_ingest_test' })
  const dbOptions = { service: '', db, idResolver: new IdResolver(), backgroundConcurrency: 1 }
  const logger = { info() {}, warn() {} }
  const addRepos = async () => { throw new Error('synthetic repos/add failure') }
  const makeHandler = () => handleTapEvent({ db, subscription: new RepoSubscription(dbOptions), logger, addRepos })
  const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
  const subject = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
  const collection = 'app.bsky.graph.follow'
  const base = { id: 1, did, type: 'record', action: 'create', collection, rkey: randomUUID(), live: false }
  const record = { $type: collection, subject, createdAt: new Date().toISOString() }
  const event = { ...base, record, cid: String(await cidForLex(record)) }
  const uri = 'at://' + did + '/' + collection + '/' + event.rkey
  const count = async (table, column, value) => (await db.db.selectFrom(table).selectAll().where(column, '=', value).execute()).length
  try {
    await db.migrateToLatestOrThrow()
    const receive = makeHandler()
    await assert.rejects(receive(event, { ack: async () => {
      assert.equal(await count('follow', 'uri', uri), 1)
      assert.equal(await count('notification', 'recordUri', uri), 0)
      throw new Error('ack lost')
    } }), /ack lost/)
    const afterRestart = makeHandler()
    let acked = false
    await afterRestart(event, { ack: async () => { acked = true } })
    assert(acked)
    assert.equal(await count('follow', 'uri', uri), 1)
    assert.equal(await count('notification', 'recordUri', uri), 0)
    const live = { ...event, id: 2, rkey: randomUUID(), live: true, did: 'did:plc:cccccccccccccccccccccccc' }
    const liveUri = 'at://' + live.did + '/' + collection + '/' + live.rkey
    await afterRestart(live, { ack: async () => {
      assert.equal(await count('notification', 'recordUri', liveUri), 1)
    } })
    await afterRestart(live, { ack: async () => {} })
    assert.equal(await count('notification', 'recordUri', liveUri), 1)
  } finally {
    await db.db.schema.dropSchema('sunaba_ingest_test').ifExists().cascade().execute()
    await db.close()
  }
})
