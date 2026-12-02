import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Database, RepoSubscription } from '@atproto/bsky'
import { DidNotFoundError, IdResolver } from '@atproto/identity'
import { cidForLex } from '@atproto/lex-cbor'
import { handleTapEvent, handleTapFrame, IngestDidResolver, relatedDids } from './ingest-event.mjs'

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

test('backfill and redelivery after lost ack', async t => {
  const db = new Database({ url: process.env.DATABASE_URL, schema: 'sunaba_ingest_test' })
  const dbOptions = { service: '', db, idResolver: new IdResolver({ plcUrl: 'https://plc.sunaba.test' }), backgroundConcurrency: 1 }
  const rejected = []
  const logger = { info() {}, warn(message, event) { if (message === 'Tap event rejected') rejected.push(event) } }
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
    await t.test('acknowledges an invalid record and indexes the following live write', async () => {
      const receiveFrame = handleTapFrame({ onEvent: afterRestart, logger })
      const acknowledgements = []
      const badRecord = { ...record, subject: 42 }
      const badKey = randomUUID()
      const frame = ({ id, did, collection, rkey, action, live, cid, record }) => JSON.stringify({
        id, type: 'record', record: { did, rev: 'test', collection, rkey, action, live, cid, record },
      })
      const sendAck = id => acknowledgements.push(id)
      await receiveFrame(frame({ ...event, id: 10, rkey: badKey, cid: String(await cidForLex(badRecord)), record: badRecord }), sendAck)
      await receiveFrame(frame({ ...event, id: 11 }), sendAck)
      assert.deepEqual(acknowledgements, [10, 11])
      assert.equal(await count('record', 'uri', 'at://' + did + '/' + collection + '/' + badKey), 0)
      assert.equal(rejected.length, 1)
      assert.equal(rejected[0].id, 10)
      assert.equal(rejected[0].did, did)
      assert(rejected[0].uri.endsWith('/' + badKey))
      assert.match(rejected[0].reason, /subject/)
      const live = { ...event, id: 2, rkey: randomUUID(), live: true, did: 'did:plc:cccccccccccccccccccccccc' }
      const liveUri = 'at://' + live.did + '/' + collection + '/' + live.rkey
      await receiveFrame(frame({ ...live, id: 12 }), async id => {
        acknowledgements.push(id)
        assert.equal(await count('notification', 'recordUri', liveUri), 1)
      })
      assert.deepEqual(acknowledgements, [10, 11, 12])
      await afterRestart(live, { ack: async () => {} })
      assert.equal(await count('notification', 'recordUri', liveUri), 1)
    })
  } finally {
    await db.db.schema.dropSchema('sunaba_ingest_test').ifExists().cascade().execute()
    await db.close()
  }
})

test('unknown status is acked on the wire, but an invalid event ID is not', async () => {
  const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
  const identity = { did, handle: 'alice.pds.sunaba.test', is_active: false, status: 'future-status' }
  const warnings = []
  const acknowledgements = []
  const loader = handleTapFrame({
    onEvent() { assert.fail('invalid frames must not reach the indexer') },
    logger: { warn(message, context) { warnings.push(context) } },
  })
  const sendAck = id => acknowledgements.push(id)
  await loader(JSON.stringify({ id: 42, type: 'identity', identity }), sendAck)
  await assert.rejects(loader(JSON.stringify({ id: '43', type: 'identity', identity }), sendAck), /event ID/)
  assert.deepEqual(acknowledgements, [42])
  assert.equal(warnings[0].did, did)
  assert.match(warnings[0].reason, /status/)
})

test('an absent DID is acked, a database outage leaves its event unacked', async () => {
  const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
  const event = { id: 13, type: 'identity', did, status: 'active', isActive: true }
  const warnings = []
  const indexingSvc = {
    async indexHandle() { throw new DidNotFoundError(did) },
    updateActorStatus() { assert.fail('indexHandle failed') },
  }
  const handler = handleTapEvent({
    subscription: { indexingSvc },
    logger: { warn(message, context) { warnings.push(context) } },
  })
  let acks = 0
  const ack = async () => { acks++ }
  await handler(event, { ack })
  assert.equal(acks, 1)
  assert.match(warnings[0].reason, /Could not resolve DID/)

  const outage = Object.assign(new Error('DB connection interrupted'), { code: 'ECONNRESET' })
  indexingSvc.indexHandle = async () => { throw outage }
  await assert.rejects(handler(event, { ack }), error => error === outage)
  assert.equal(acks, 1)
  assert.equal(warnings.length, 1)
})

test('did:web distinguishes an authoritative 404 from a temporary 503', async t => {
  let status = 404
  let body = null
  t.mock.method(globalThis, 'fetch', async () => new Response(body, { status }))
  const resolver = new IngestDidResolver('https://plc.sunaba.test')
  const did = 'did:web:api.sunaba.test'
  await assert.rejects(resolver.resolveAtprotoData(did), DidNotFoundError)
  status = 503
  await assert.rejects(resolver.resolveAtprotoData(did), /HTTP 503/)
  status = 200
  body = '{'
  await assert.rejects(resolver.resolveAtprotoData(did), /Invalid DID URL or document JSON/)
})
