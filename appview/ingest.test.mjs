import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Database, RepoSubscription } from '@atproto/bsky'
import { DidNotFoundError, IdResolver } from '@atproto/identity'
import { cidForLex } from '@atproto/lex-cbor'
import { MAX_CBOR_NESTED_LEVELS } from '@atproto/lex-data'
import { WriteOpAction } from '@atproto/repo'
import { AtUri } from '@atproto/syntax'
import { indexFetchedRecord } from './counterpart-records.mjs'
import { handleTapEvent, handleTapFrame, IngestDidResolver, relatedDids } from './ingest-event.mjs'
import { pruneCounterpartRecords } from './production-counterpart-maintenance.mjs'

test('counterpart DIDs come from follows and likes, without quote or reply targets', () => {
  const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
  const target = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
  const ref = { uri: 'at://' + target + '/app.bsky.feed.post/test' }
  const examples = [
    ['app.bsky.graph.follow', { subject: target }],
    ['app.bsky.feed.like', { subject: ref }],
  ]
  for (const [collection, record] of examples) assert.deepEqual(relatedDids({ did, collection, record }), [target])
  for (const record of [{ reply: { root: ref, parent: ref } }, { embed: { record: { record: ref } } }]) {
    assert.deepEqual(relatedDids({ did, collection: 'app.bsky.feed.post', record }), [])
  }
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
    await t.test('Jetstream creates a missing actor before indexing the first live record', async () => {
      const did = 'did:plc:dddddddddddddddddddddddd'
      const idResolver = new IdResolver({ plcUrl: 'https://plc.sunaba.test' })
      let didLookups = 0
      idResolver.did.resolveAtprotoData = async () => {
        didLookups++
        return { handle: 'counterpart.example' }
      }
      idResolver.handle.resolve = async () => did
      const subscription = new RepoSubscription({ ...dbOptions, idResolver })
      const handler = handleTapEvent({ db, subscription, logger, hydrateActor: true })
      const collection = 'app.bsky.feed.post'
      const record = { $type: collection, text: 'first live post', createdAt: new Date().toISOString() }
      const cid = String(await cidForLex(record))
      for (const rkey of ['first', 'second']) {
        await handler({ ...base, did, collection, record, cid, rkey, live: true }, {
          ack: async () => {
            assert.equal(await count('actor', 'handle', 'counterpart.example'), 1)
            assert.equal(await count('post', 'uri', 'at://' + did + '/' + collection + '/' + rkey), 1)
          },
        })
      }
      assert.equal(didLookups, 1)
    })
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
    await t.test('acknowledges a NUL post and continues after an unresolvable did:web', async () => {
      const logger = { info() {}, warn(message, details) { rejected.push(details) } }
      const idResolver = new IdResolver({ plcUrl: 'https://plc.sunaba.test' })
      let lookups = 0
      idResolver.did = new IngestDidResolver('https://plc.sunaba.test', async () => {
        lookups++
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('NXDOMAIN'), { code: 'ENOTFOUND' }),
        })
      })
      const subscription = new RepoSubscription({ ...dbOptions, idResolver })
      const receive = handleTapFrame({ onEvent: handleTapEvent({ db, subscription, addRepos, logger }), logger })
      const acknowledgements = []
      const sendAck = id => acknowledgements.push(id)
      const recordFrame = async (id, text) => {
        const collection = 'app.bsky.feed.post'
        const record = { $type: collection, text, createdAt: new Date().toISOString() }
        const rkey = randomUUID()
        const body = { did, collection, rkey, rev: 'test', action: 'create', live: true,
          cid: String(await cidForLex(record)), record }
        await receive(JSON.stringify({ id, type: 'record', record: body }), sendAck)
        return 'at://' + did + '/' + collection + '/' + rkey
      }
      const badUri = await recordFrame(20, 'bad\0post')
      const deadDid = 'did:web:dead.invalid'
      await receive(JSON.stringify({
        id: 21, type: 'identity', identity: { did: deadDid, handle: 'dead.invalid', is_active: true, status: 'active' },
      }), sendAck)
      const goodUri = await recordFrame(22, 'next valid post')
      assert.deepEqual(acknowledgements, [20, 21, 22])
      assert.equal(await count('record', 'uri', badUri), 0)
      assert.equal(await count('post', 'uri', badUri), 0)
      assert.equal(await count('post', 'uri', goodUri), 1)
      assert.deepEqual(rejected.slice(-2).map(item => [item.id, item.did, item.uri, item.sqlState]), [
        [20, did, badUri, '22021'], [21, deadDid, undefined, undefined],
      ])
      assert.match(rejected.at(-1).reason, /after 3 attempts.*ENOTFOUND/)
      assert.equal(lookups, 3)
    })
    await t.test('scope cleanup uses the indexer to remove counterpart follows and recount aggregates', async () => {
      const newMember = 'did:plc:eeeeeeeeeeeeeeeeeeeeeeee'
      const keep = 'at://' + newMember + '/' + collection + '/member'
      await db.db.schema.createTable('sunaba_member').addColumn('did', 'text', col => col.primaryKey()).execute()
      await db.db.schema.createTable('sunaba_inbound_record').addColumn('uri', 'text', col => col.primaryKey()).execute()
      await db.db.insertInto('sunaba_member').values({ did: newMember }).execute()
      const subscription = new RepoSubscription(dbOptions)
      const handler = handleTapEvent({ db, subscription, logger })
      const previous = process.env.SUNABA_INLINE_AGGREGATES
      process.env.SUNABA_INLINE_AGGREGATES = 'true'
      try {
        await handler({ ...event, did: newMember, rkey: 'member' }, { ack: async () => {} })
        assert((await pruneCounterpartRecords(db, subscription.indexingSvc, () => {})) > 0)
        assert.equal(await count('follow', 'uri', uri), 0)
        assert.equal(await count('record', 'uri', uri), 0)
        assert.equal(await count('follow', 'uri', keep), 1)
        assert.equal((await db.db.selectFrom('profile_agg').select('followersCount')
          .where('did', '=', subject).executeTakeFirstOrThrow()).followersCount, 1)
        assert.equal(await count('post', 'uri', 'at://did:plc:dddddddddddddddddddddddd/app.bsky.feed.post/first'), 1)
      } finally {
        if (previous === undefined) delete process.env.SUNABA_INLINE_AGGREGATES
        else process.env.SUNABA_INLINE_AGGREGATES = previous
      }
    })
    await t.test('indexes a post with an empty image embed without an empty SQL insert', async () => {
      const collection = 'app.bsky.feed.post'
      const rkey = 'empty-images'
      const record = {
        $type: collection, text: 'legacy empty embed', createdAt: new Date().toISOString(),
        embed: { $type: 'app.bsky.embed.images', images: [] },
      }
      const uri = 'at://' + did + '/' + collection + '/' + rkey
      await makeHandler()({ ...base, collection, record, rkey, cid: String(await cidForLex(record)) }, {
        ack: async () => {
          assert.equal(await count('post', 'uri', uri), 1)
          assert.equal(await count('post_embed_image', 'postUri', uri), 0)
        },
      })
    })
  } finally {
    await db.db.schema.dropSchema('sunaba_ingest_test').ifExists().cascade().execute()
    await db.close()
  }
})

test('a post edit keeps its history, and rejected edits are acked without changing the post', async () => {
  const db = new Database({ url: process.env.DATABASE_URL, schema: 'sunaba_edit_test' })
  const subscription = new RepoSubscription({ service: '', db,
    idResolver: new IdResolver({ plcUrl: 'https://plc.sunaba.test' }), backgroundConcurrency: 1 })
  const rejected = []
  const logger = { info() {}, warn(message, context) { if (message === 'Tap event rejected') rejected.push(context) } }
  const handler = handleTapEvent({ db, subscription, logger, inlineAggregates: true })
  const [did, subject] = ['a', 'b'].map(c => 'did:plc:' + c.repeat(24))
  const collection = 'app.bsky.feed.post'
  const uriOf = (author, rkey) => `at://${author}/${collection}/${rkey}`
  const previousInline = process.env.SUNABA_INLINE_AGGREGATES
  let id = 0
  async function write(author, rkey, record) {
    let acked = false
    await handler({ id: ++id, type: 'record', action: 'create', did: author, collection, rkey, live: true,
      record, cid: String(await cidForLex(record)) }, { ack: async () => { acked = true } })
    assert(acked)
  }
  const one = (table, column, value) => db.db.selectFrom(table).selectAll().where(column, '=', value).execute()
  const stored = async rkey => (await one('record', 'uri', uriOf(did, rkey)))[0]
  try {
    process.env.SUNABA_INLINE_AGGREGATES = 'true'
    await db.migrateToLatestOrThrow()
    const createdAt = new Date().toISOString()
    const parent = { $type: collection, text: 'parent', createdAt }
    await write(subject, 'parent', parent)
    const ref = { uri: uriOf(subject, 'parent'), cid: String(await cidForLex(parent)) }
    const post = text => ({ $type: collection, text, createdAt, reply: { root: ref, parent: ref },
      facets: [{ index: { byteStart: 0, byteEnd: 1 },
        features: [{ $type: 'app.bsky.richtext.facet#mention', did: subject }] }] })
    for (const rkey of ['edited', 'late', 'invalid']) await write(did, rkey, post('original'))
    const notifications = () => one('notification', 'recordUri', uriOf(did, 'edited'))
    const before = (await notifications()).map(row => `${row.did} ${row.reason}`).sort()
    assert(before.length > 0)

    // Stale aggregates must be recomputed by the edit itself, without the background queue.
    await db.db.updateTable('profile_agg').set({ postsCount: 99 }).where('did', '=', did).execute()
    await db.db.updateTable('post_agg').set({ replyCount: 99 }).where('uri', '=', ref.uri).execute()
    await write(did, 'edited', post('edited once'))
    const edited = await stored('edited')
    assert.equal(edited.cid, String(await cidForLex(post('edited once'))))
    assert(edited.editedAt)
    const versions = await one('post_version', 'uri', uriOf(did, 'edited'))
    assert.deepEqual(versions.map(row => [row.cid, row.editedAt]), [[String(await cidForLex(post('original'))), null]])
    assert.equal((await one('post', 'uri', uriOf(did, 'edited')))[0].text, 'edited once')
    assert.deepEqual((await notifications()).map(row => `${row.did} ${row.reason}`).sort(), before)
    assert.equal((await one('profile_agg', 'did', did))[0].postsCount, 3)
    assert.equal((await one('post_agg', 'uri', ref.uri))[0].replyCount, 3)
    assert.equal(rejected.length, 0)

    await write(did, 'edited', post('edited twice'))
    assert.match(rejected.at(-1).reason, /limit/)
    assert.equal((await stored('edited')).cid, edited.cid)
    assert.equal((await one('post_version', 'uri', uriOf(did, 'edited'))).length, 1)

    await db.db.updateTable('record').set({ indexedAt: new Date(Date.now() - 10 * 60_000).toISOString() })
      .where('uri', '=', uriOf(did, 'late')).execute()
    await write(did, 'late', post('too late'))
    assert.match(rejected.at(-1).reason, /window/)
    const late = post('fetched later')
    assert.equal(await indexFetchedRecord(subscription.indexingSvc, {
      uri: new AtUri(uriOf(did, 'late')), cid: await cidForLex(late), value: late,
    }, WriteOpAction.Update, { warn() {} }), false)

    await write(did, 'invalid', { ...post('other time'), createdAt: new Date(Date.now() + 1000).toISOString() })
    assert.match(rejected.at(-1).reason, /createdAt/)

    for (const rkey of ['late', 'invalid']) {
      const row = await stored(rkey)
      assert.equal(row.cid, String(await cidForLex(post('original'))))
      assert.equal(row.editedAt, null)
      assert.equal((await one('post_version', 'uri', uriOf(did, rkey))).length, 0)
    }

    // Deleting an edited post also removes its history.
    await handler({ id: ++id, type: 'record', action: 'delete', did, collection, rkey: 'edited', live: true },
      { ack: async () => {} })
    assert.equal((await one('post_version', 'uri', uriOf(did, 'edited'))).length, 0)
  } finally {
    if (previousInline === undefined) delete process.env.SUNABA_INLINE_AGGREGATES
    else process.env.SUNABA_INLINE_AGGREGATES = previousInline
    await db.db.schema.dropSchema('sunaba_edit_test').ifExists().cascade().execute()
    await db.close()
  }
})

test('a record at the nesting limit is not rejected because of its Tap envelope', async () => {
  let nested = 'leaf'
  for (let depth = 1; depth < MAX_CBOR_NESTED_LEVELS; depth++) nested = [nested]
  const events = []
  const loader = handleTapFrame({ onEvent: async event => { events.push(event) },
    logger: { warn(message, context) { assert.fail(context.reason) } } })
  await loader(JSON.stringify({ id: 1, type: 'record', record: {
    did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', collection: 'com.example.nested', rkey: 'one', rev: '234567abcdefg',
    action: 'create', live: true, cid: 'bafyreie5sviu7eeu3vf6n3lrlmqef2vdlwmgzd6zpolov56agdxtshdpda',
    record: { $type: 'com.example.nested', nested },
  } }), () => {})
  assert.equal(events.length, 1)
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

  for (const code of ['23502', '23514']) {
    indexingSvc.indexHandle = async () => { throw Object.assign(new Error('Invalid data'), { code }) }
    await handler(event, { ack })
    assert.equal(warnings.at(-1).sqlState, code)
  }
  for (const code of ['ECONNRESET', '08006', '53300', '57P01', '23503', '23505']) {
    const outage = Object.assign(new Error('Synthetic database failure'), { code })
    indexingSvc.indexHandle = async () => { throw outage }
    await assert.rejects(handler(event, { ack }), error => error === outage)
  }
  assert.equal(acks, 3)
  assert.equal(warnings.length, 3)
})

test('did:web distinguishes an authoritative 404 from a 503 after bounded retries', async () => {
  let status = 404
  let body = null
  let attempts = 0
  const resolver = new IngestDidResolver('https://plc.sunaba.test', async () => {
    attempts++
    return new Response(body, { status })
  })
  const did = 'did:web:api.sunaba.test'
  await assert.rejects(resolver.resolveAtprotoData(did), DidNotFoundError)
  status = 503
  await assert.rejects(resolver.resolveAtprotoData(did), /after 3 attempts.*HTTP 503/)
  assert.equal(attempts, 4)
  status = 200
  body = '{'
  await assert.rejects(resolver.resolveAtprotoData(did), /Invalid DID URL or document JSON/)

  const brokenBody = new IngestDidResolver('https://plc.sunaba.test', async () => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError('truncated response')) },
  })))
  await assert.rejects(brokenBody.resolveAtprotoData(did), /after 3 attempts: truncated response/)
})

test('counts malformed Tap events and alerts on sustained rejection', async () => {
  const stats = {}
  const alerts = []
  const receive = handleTapFrame({
    stats, onEvent: async (event, { ack }) => ack(),
    logger: { warn() {}, error(message, context) { alerts.push(context) } },
  })
  const sendAck = () => {}
  for (let id = 0; id < 21; id++) await receive(JSON.stringify({ id, type: 'unknown' }), sendAck)
  assert.deepEqual(alerts, [{ parseRejected: 20, consecutiveParseRejected: 20 }])
  await receive(JSON.stringify({
    id: 21, type: 'identity', identity: {
      did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', handle: 'alice.pds.sunaba.test', is_active: true, status: 'active',
    },
  }), sendAck)
  assert.deepEqual(stats, { parseRejected: 21, consecutiveParseRejected: 0 })
})

test('identity fetch enables the local exception only for explicit true', async t => {
  let dispatched = 0
  t.mock.method(globalThis, 'fetch', async () => {
    dispatched++
    return new Response(null, { status: 200 })
  })
  const previous = process.env.BSKY_DISABLE_SSRF_PROTECTION
  try {
    delete process.env.BSKY_DISABLE_SSRF_PROTECTION
    const safe = await import('./identity-fetch.mjs?protected')
    assert.notEqual(safe.identityFetch, globalThis.fetch)
    await assert.rejects(safe.identityFetch('http://localhost/', { redirect: 'error' }))
    assert.equal(dispatched, 0)
    process.env.BSKY_DISABLE_SSRF_PROTECTION = 'true'
    const local = await import('./identity-fetch.mjs?local')
    assert.equal(local.identityFetch, globalThis.fetch)
  } finally {
    if (previous === undefined) delete process.env.BSKY_DISABLE_SSRF_PROTECTION
    else process.env.BSKY_DISABLE_SSRF_PROTECTION = previous
  }
})
