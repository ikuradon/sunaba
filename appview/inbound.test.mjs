import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { cidForLex } from '@atproto/lex-cbor'
import { inboundCollections, inboundJetstreamOptions } from './jetstream-event.mjs'
import { dailyInboundWrites, inboundFrameHandler, inboundHealthy, inboundPoisonLimit,
  inboundSqlFailure, inboundStream, inboundTargets } from './jetstream-inbound.mjs'
import { fetchInboundProfile, profileQueue } from './jetstream-inbound-profile.mjs'
import { createIngestTables } from './membership.mjs'

const [local, outside, tracked, root] = ['a', 'b', 'c', 'd'].map(c => 'did:plc:' + c.repeat(24))
const uri = (did, collection = 'app.bsky.feed.post', rkey = 'one') => `at://${did}/${collection}/${rkey}`

test('collection-only inbound options and the exact reply, quote, mention and repost targets', () => {
  const options = JSON.parse(inboundJetstreamOptions()).payload
  assert(!Object.hasOwn(options, 'wantedDids'))
  assert.deepEqual(options.wantedCollections, inboundCollections)
  const record = {
    reply: { root: { uri: uri(root) }, parent: { uri: uri(local) } },
    embed: { record: { record: { uri: uri(tracked) } } },
    facets: [{ features: [{ $type: 'app.bsky.richtext.facet#mention', did: local }] }],
  }
  assert.deepEqual(new Set(inboundTargets({ did: outside, collection: 'app.bsky.feed.post', record })),
    new Set([root, local, tracked]))
  assert.deepEqual(inboundTargets({ did: outside, collection: 'app.bsky.feed.repost', record: {
    subject: { uri: uri(local) },
  } }), [local])
})

test('inbound handles counterparts, member-only recipients, account events, replay and delete', async () => {
  const db = new Database({ url: process.env.DATABASE_URL, schema: 'sunaba_inbound_test' })
  const collection = 'app.bsky.graph.follow'
  const stats = { indexed: 0, deleted: 0, candidates: 0, profiles: 0, profileRetries: 0 }
  const subscription = new RepoSubscription({ service: '', db, idResolver: new IdResolver({ plcUrl: 'https://plc.sunaba.test' }) })
  try {
    await db.migrateToLatestOrThrow()
    await createIngestTables(db.db)
    await db.db.insertInto('sunaba_member').values({ did: local, host: 'local.test' }).execute()
    await db.db.insertInto('sunaba_tracking').values([{ did: local, role: 'member' },
      { did: tracked, role: 'counterpart' }]).execute()
    const init = () => inboundStream(db, subscription.indexingSvc, stats)
    let worker = await init()
    let time = 100
    async function frame(did, subject, operation = 'create', rkey = 'one') {
      const record = { $type: collection, subject, createdAt: '2026-12-03T00:00:00.000Z' }
      return { did, time_us: ++time, kind: 'commit', commit: {
        collection, rkey, operation, rev: '234567abcdefg', record,
        cid: String(await cidForLex(record)),
      } }
    }
    await worker.receive(await frame(local, local))
    await worker.receive(await frame(outside, tracked))
    assert.equal(stats.indexed, 0)
    const event = await frame(outside, local)
    await worker.receive(event)
    assert.equal(stats.indexed, 1)
    worker = await init()
    await worker.receive(event)
    assert.equal(stats.indexed, 1)
    assert(await db.db.selectFrom('actor').select('did').where('did', '=', outside).executeTakeFirst())
    assert(await db.db.selectFrom('sunaba_inbound_profile').select('did').where('did', '=', outside).executeTakeFirst())
    assert(!await db.db.selectFrom('sunaba_tracking').select('did').where('did', '=', outside).executeTakeFirst())
    const notif = db.db.selectFrom('notification').select('recordUri').where('recordUri', '=', uri(outside, collection))
    assert(await notif.executeTakeFirst())
    await worker.receive({ did: outside, kind: 'identity', time_us: ++time })
    assert.equal(Number((await db.db.selectFrom('sunaba_inbound_profile_version').select('time_us')
      .where('did', '=', outside).executeTakeFirst()).time_us), time)
    const account = (status, active, stamp = ++time) =>
      worker.receive({ did: outside, kind: 'account', time_us: stamp, account: { active, status } })
    const status = () => db.db.selectFrom('actor').select('upstreamStatus')
      .where('did', '=', outside).executeTakeFirst()
    await account('deactivated', false)
    assert.equal((await status()).upstreamStatus, 'deactivated')
    await account('active', true, time - 1)
    assert.equal((await status()).upstreamStatus, 'deactivated')
    await account('takendown', false)
    assert.equal((await status()).upstreamStatus, 'takendown')
    await account('active', true)
    assert.equal((await status()).upstreamStatus, null)
    await worker.receive(await frame(outside, local, 'delete', 'other'))
    assert.equal(stats.indexed, 1)
    await worker.receive(await frame(outside, tracked, 'update'))
    assert.equal(stats.deleted, 1)
    assert(!await notif.executeTakeFirst())
    await worker.receive(await frame(outside, local))
    await worker.receive(await frame(outside, local, 'delete'))
    assert.equal(stats.deleted, 2)
    assert(!await db.db.selectFrom('sunaba_inbound_record').select('uri').executeTakeFirst())
    assert(!await notif.executeTakeFirst())
    await worker.receive(await frame(tracked, local))
    assert.equal(stats.indexed, 3)
    const like = 'app.bsky.feed.like'
    const record = { $type: like, subject: { uri: uri(root), cid: String(await cidForLex({ text: 'post' })) },
      via: { uri: uri(local, 'app.bsky.feed.repost'), cid: String(await cidForLex({ text: 'repost' })) },
      createdAt: '2026-12-03T00:00:00.000Z' }
    const likeFrame = { did: outside, kind: 'commit', time_us: ++time, commit: {
      collection: like, rkey: 'one', operation: 'create', cid: String(await cidForLex(record)), record,
    } }
    await worker.receive(likeFrame)
    const queue = profileQueue(db, {}, { indexHandle: async () => {} }, stats, new AbortController().signal)
    for (let i = 0; i < 6; i++) {
      await db.db.updateTable('sunaba_inbound_profile').set({ retry_at: 0 }).where('did', '=', outside).execute()
      await queue()
    }
    const failed = await db.db.selectFrom('sunaba_inbound_profile').selectAll()
      .where('did', '=', outside).executeTakeFirst()
    assert.equal(failed.attempts, 6)
    assert.equal(failed.retry_at, null)
    assert.equal(stats.profileFailed, 1)
    assert.equal(stats.profiles, 0)
    const rows = await db.db.selectFrom('notification').select(['did', 'reason'])
      .where('recordUri', '=', uri(outside, like)).execute()
    assert.deepEqual(rows.map(row => row.did), [local])
    await db.db.updateTable('sunaba_inbound_author').set({ writes: dailyInboundWrites })
      .where('did', '=', outside).execute()
    assert.equal(await worker.receive(await frame(outside, local, 'create', 'rate-limited')), 'capped')
    await worker.receive({ did: outside, time_us: ++time, kind: 'commit',
      commit: { collection: like, rkey: 'one', operation: 'delete' } })
    assert(!await db.db.selectFrom('record').select('uri').where('uri', '=', uri(outside, like)).executeTakeFirst())
    await db.db.updateTable('sunaba_inbound_author').set({ day: 0 }).where('did', '=', outside).execute()
    await worker.receive({ ...likeFrame, time_us: ++time })
    assert(await db.db.selectFrom('record').select('uri').where('uri', '=', uri(outside, like)).executeTakeFirst())
    await account('deleted', false)
    assert.equal((await status()).upstreamStatus, 'takendown')
    assert(!await db.db.selectFrom('record').select('uri').where('uri', '=', uri(outside, like)).executeTakeFirst())

  } finally {
    await db.db.schema.dropSchema('sunaba_inbound_test').ifExists().cascade().execute()
    await db.close()
  }
})

test('inbound post edits keep their history, and rejected edits leave the post unchanged', async () => {
  const db = new Database({ url: process.env.DATABASE_URL, schema: 'sunaba_inbound_edit_test' })
  const stats = { indexed: 0, deleted: 0, candidates: 0 }
  const subscription = new RepoSubscription({ service: '', db, idResolver: new IdResolver({ plcUrl: 'https://plc.sunaba.test' }) })
  const previousInline = process.env.SUNABA_INLINE_AGGREGATES
  try {
    process.env.SUNABA_INLINE_AGGREGATES = 'true'
    await db.migrateToLatestOrThrow()
    await createIngestTables(db.db)
    await db.db.insertInto('sunaba_member').values({ did: local, host: 'local.test' }).execute()
    await db.db.insertInto('sunaba_tracking').values({ did: local, role: 'member' }).execute()
    const worker = await inboundStream(db, subscription.indexingSvc, stats)
    let time = 100
    const createdAt = new Date().toISOString()
    const ref = { uri: uri(local), cid: String(await cidForLex({ text: 'parent' })) }
    async function frame(text, operation) {
      const record = { $type: 'app.bsky.feed.post', text, createdAt, reply: { root: ref, parent: ref },
        facets: [{ index: { byteStart: 0, byteEnd: 1 },
          features: [{ $type: 'app.bsky.richtext.facet#mention', did: local }] }] }
      return { did: outside, time_us: ++time, kind: 'commit', commit: {
        collection: 'app.bsky.feed.post', rkey: 'one', operation, record, cid: String(await cidForLex(record)),
      } }
    }
    const reply = uri(outside)
    const state = async () => ({
      text: (await db.db.selectFrom('post').select('text').where('uri', '=', reply).executeTakeFirstOrThrow()).text,
      versions: (await db.db.selectFrom('post_version').selectAll().where('uri', '=', reply).execute()).length,
      notifications: (await db.db.selectFrom('notification').select('did').where('recordUri', '=', reply).execute())
        .map(row => row.did),
    })
    assert.equal(await worker.receive(await frame('original', 'create')), 'processed')
    assert.deepEqual(await state(), { text: 'original', versions: 0, notifications: [local] })
    assert.equal(await worker.receive(await frame('edited once', 'update')), 'processed')
    assert.deepEqual(await state(), { text: 'edited once', versions: 1, notifications: [local] })
    assert((await db.db.selectFrom('record').select('editedAt').where('uri', '=', reply).executeTakeFirstOrThrow()).editedAt)
    assert.equal(await worker.receive(await frame('edited twice', 'update')), 'invalid')
    assert.deepEqual(await state(), { text: 'edited once', versions: 1, notifications: [local] })
  } finally {
    if (previousInline === undefined) delete process.env.SUNABA_INLINE_AGGREGATES
    else process.env.SUNABA_INLINE_AGGREGATES = previousInline
    await db.db.schema.dropSchema('sunaba_inbound_edit_test').ifExists().cascade().execute()
    await db.close()
  }
})

test('54000 skips the poisoned like after three attempts and the next like is applied', async () => {
  const stats = { poisoned: 0, capped: 0, invalid: 0 }
  const frames = inboundFrameHandler(stats, { pause: async () => {}, logger: { warn() {} } })
  let attempts = 0
  await frames.apply(() => {
    attempts++
    throw Object.assign(new Error('program limit'), { code: '54000' })
  }, 100, { did: outside })
  let applied = false
  await frames.apply(() => { applied = true; return 'processed' }, 100, { did: tracked })
  assert.equal(attempts, 3)
  assert.equal(applied, true)
  assert.deepEqual(stats, { poisoned: 1, consecutivePoisoned: 0, capped: 0, invalid: 0 })
  assert.equal(inboundSqlFailure({ code: '42P01' }), 'system')
  assert.equal(inboundSqlFailure({ code: '22001' }), 'invalid')
  assert.equal(inboundSqlFailure({ code: 'ZZ001' }), 'frame')
})

test('systemic errors open the poison circuit across replay and retry the blocked frame', async () => {
  const stats = { poisoned: 0, capped: 0, invalid: 0, state: 'connected', lastFrameAt: 0 }
  const frames = inboundFrameHandler(stats, { pause: async () => {}, logger: { warn() {}, error() {} } })
  const fail = () => { throw new TypeError('index.transact unavailable') }
  for (let time = 1; time < inboundPoisonLimit; time++) {
    await frames.apply(fail, time)
    await frames.apply(() => undefined, time + 100)
  }
  await assert.rejects(frames.apply(fail, inboundPoisonLimit), TypeError)
  assert.equal(stats.state, 'degraded')
  assert.equal(inboundHealthy(stats, 1), false)
  await frames.apply(fail, inboundPoisonLimit - 1)
  await assert.rejects(frames.apply(fail, inboundPoisonLimit), TypeError)
  assert.equal(stats.poisoned, inboundPoisonLimit)
  await assert.rejects(frames.apply(() => assert.fail('must hold cursor'), inboundPoisonLimit + 1),
    /did not replay the blocked frame/)
  await frames.apply(() => 'processed', inboundPoisonLimit)
  assert.equal(inboundHealthy(stats, 1), true)
  assert.equal(inboundHealthy(stats, 120_000), false)
})

test('pg connection failures without a code are retried by the connection, and invalid warnings are limited', async () => {
  let now = 0
  let warnings = 0
  const stats = { poisoned: 0, capped: 0, invalid: 0 }
  const frames = inboundFrameHandler(stats, { now: () => now,
    pause: () => assert.fail('connection errors must escape the frame handler'),
    logger: { warn() { warnings++ } } })
  for (const message of ['Connection terminated unexpectedly', 'timeout exceeded when trying to connect',
    'connect ECONNRESET', 'connect ETIMEDOUT']) {
    await assert.rejects(frames.apply(() => { throw new Error(message) }, 1), { message })
  }
  await frames.apply(() => 'capped', 2)
  frames.invalid()
  frames.invalid()
  assert.equal(warnings, 1)
  now = 60_000
  frames.invalid()
  assert.equal(warnings, 2)
  assert.deepEqual(stats, { poisoned: 0, capped: 1, invalid: 3 })
})

test('rejects oversized URI and facet work before selecting a target', () => {
  const event = { did: outside, collection: 'app.bsky.feed.post' }
  const mention = { $type: 'app.bsky.richtext.facet#mention', did: local }
  assert.deepEqual(inboundTargets({ ...event, record: { facets: [{ features: Array(65).fill(mention) }] } }), [])
  assert.deepEqual(inboundTargets({ ...event, record: {
    facets: [{ features: [mention] }], reply: { root: { uri: uri(root, undefined, 'a'.repeat(2048)) } },
  } }), [])
})

test('PDS profile fetch is read-only, forbids redirects and rejects a loopback endpoint', async () => {
  const controller = new AbortController()
  const resolver = host => ({ did: { resolveAtprotoData: async () => ({ pds: host }) } })
  const profileUri = uri(outside, 'app.bsky.actor.profile', 'self')
  const profile = await fetchInboundProfile(resolver('https://pds.example'), outside, controller.signal, async (url, init) => {
    assert.equal(new URL(url).pathname, '/xrpc/com.atproto.repo.getRecord')
    assert.equal(new URL(url).searchParams.get('repo'), outside)
    assert.equal(init.redirect, 'error')
    assert.equal(init.method, undefined)
    return Response.json({ uri: profileUri, cid: 'sample-cid',
      value: { $type: 'app.bsky.actor.profile', displayName: 'outside' } })
  })
  assert.equal(profile.uri, profileUri)
  assert.equal(profile.event.live, false)
  await assert.rejects(fetchInboundProfile(resolver('https://127.0.0.1'), outside, controller.signal))
})
