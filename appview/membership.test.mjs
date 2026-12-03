import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Database } from '@atproto/bsky'
import { activeHosts, createIngestTables, listRepos, memberEdges, nextTracking, reconcileCounterparts, reconcileTracking, refreshMembers, relayInventory } from './membership.mjs'
import { orderedIngest } from './ingest-order.mjs'
import { tapEventQueue } from './ingest-queue.mjs'
import { counterpartCollections, jetstreamEvent, jetstreamOptions, wantedDids } from './jetstream-event.mjs'

const [alice, bob, carol, dan, eve] = [...'abcde'].map(letter => 'did:plc:' + letter.repeat(24))
const hostA = 'a.test'
const hostB = 'b.test'
const follow = (did, target, key = 'key') => ({
  did, uri: `at://${did}/app.bsky.graph.follow/${key}`, json: JSON.stringify({ subject: target }),
})

test('A1/A2 one-hop scope, shared relations, record replacement and persisted expiry', () => {
  const members = new Map([[alice, hostA], [bob, hostA]])
  const source = [follow(alice, carol), follow(bob, carol), follow(carol, dan)]
  const edges = memberEdges(members, source)
  assert.deepEqual(edges.map(edge => [edge.member, edge.target, edge.reason]), [
    [alice, carol, 'follow'], [bob, carol, 'follow'],
  ])
  const first = nextTracking(members, edges, [], 100, 7)
  assert.deepEqual([...first.keys()], [alice, bob, carol])
  const shared = nextTracking(members, edges.slice(1), [...first.values()], 101, 7)
  assert.equal(shared.get(carol).expires, null)
  const changed = memberEdges(members, [follow(alice, eve), follow(carol, dan)])
  const grace = nextTracking(members, changed, [...shared.values()], 102, 7)
  assert.equal(grace.get(carol).expires, 109)
  assert.equal(grace.get(eve).expires, null)
  const restarted = JSON.parse(JSON.stringify([...grace.values()]))
  assert.equal(nextTracking(members, changed, restarted, 108, 7).get(carol).expires, 109)
  assert(!nextTracking(members, changed, restarted, 109, 7).has(carol))
  assert.equal(nextTracking(members, edges, restarted, 108, 7).get(carol).expires, null)
})

test('PDS inventory follows all pages with explicit SSRF-safe redirect handling', async () => {
  const seen = []
  const repos = await listRepos(hostA, async (href, init) => {
    const url = new URL(href)
    assert.equal(url.origin, 'https://' + hostA)
    assert.equal(init.redirect, 'error')
    const cursor = url.searchParams.get('cursor')
    seen.push(cursor)
    return Response.json(cursor ? { repos: [{ did: bob }] } :
      { repos: [{ did: alice }], cursor: 'next' })
  })
  assert.deepEqual(seen, [null, 'next'])
  assert.deepEqual([...repos], [alice, bob])
})

test('A3/A4 relay registration, bans, new members, moves and a failed host scan', async () => {
  const active = Host => ({ Host, Registered: true, Blocked: false })
  const inventories = new Map([[hostA, [alice, dan]], [hostB, [bob, carol]]])
  const endpoints = new Map([[alice, hostA], [dan, hostA], [bob, hostB], [carol, 'external.test']])
  const calls = []
  let failing
  const discover = (hosts, previous) => refreshMembers({
    hosts: activeHosts(hosts), previous,
    list: async host => {
      calls.push(host)
      if (host === failing) throw new Error('synthetic failure')
      return inventories.get(host)
    },
    resolveHost: async did => endpoints.get(did), warn() {},
  })
  let members = await discover([active(hostA)], new Map())
  assert.deepEqual(calls, [hostA])
  assert.deepEqual([...members], [[alice, hostA], [dan, hostA]])
  const withSecond = [active(hostA), active(hostB)]
  members = await discover(withSecond, members)
  assert.deepEqual([...members], [[alice, hostA], [dan, hostA], [bob, hostB]])
  failing = hostA
  members = await discover(withSecond, members)
  assert.equal(members.get(alice), hostA)
  endpoints.set(dan, 'external.test')
  members = await discover(withSecond, members)
  assert(!members.has(dan))
  const before = nextTracking(members, memberEdges(members, [follow(bob, eve)]), [], 0, 7)
  members = await discover([active(hostA), { ...active(hostB), Blocked: true }], members)
  assert.deepEqual([...members], [[alice, hostA]])
  const after = nextTracking(members, memberEdges(members, [follow(bob, eve)]), [...before.values()], 1, 7)
  assert(!after.has(bob))
  assert.equal(after.get(eve).expires, 8)
  assert(!activeHosts([{ ...active(hostB), Registered: false }]).has(hostB))
})

test('Jetstream converts records, deletes, identity and account status', () => {
  const base = { did: alice, time_us: 1234 }
  const post = { collection: 'app.bsky.feed.post', rkey: 'abc', rev: '234567abcdefg',
    cid: 'sample-cid', record: { text: 'hello' } }
  const create = jetstreamEvent({ ...base, kind: 'commit', commit: { ...post, operation: 'create' } })
  assert.equal(create.rev, post.rev)
  assert.equal(create.record.text, 'hello')
  assert.equal(create.action, 'create')
  assert.equal(create.live, true)
  assert.equal(jetstreamEvent({ ...base, kind: 'commit', commit: { ...post, operation: 'delete' } }).record, undefined)
  assert.equal(jetstreamEvent({ ...base, kind: 'identity' }).status, undefined)
  assert.equal(jetstreamEvent({ ...base, kind: 'account', account: { active: false, status: 'deleted' } }).status, 'deleted')
  assert.equal(jetstreamEvent({ ...base, kind: 'account', account: { active: true } }).isActive, true)
  assert.equal(jetstreamEvent({ ...base, kind: 'commit', commit: { ...post, rkey: 'x/y', operation: 'create' } }), undefined)
  assert.throws(() => jetstreamOptions([]), /unfiltered/)
  assert.deepEqual(JSON.parse(jetstreamOptions([alice])).payload.wantedDids, [alice])
  assert.deepEqual(JSON.parse(jetstreamOptions([alice], counterpartCollections)).payload.wantedCollections, counterpartCollections)
  const like = { ...post, collection: 'app.bsky.feed.like', operation: 'delete' }
  assert.equal(jetstreamEvent({ ...base, kind: 'commit', commit: like }, counterpartCollections), undefined)
  assert.equal(jetstreamEvent({ ...base, kind: 'identity' }, counterpartCollections).type, 'identity')
  assert.deepEqual(wantedDids([{ did: alice }, { did: bob }], 1), { dids: [alice], overflow: 1 })
})

test('durable revision ordering and subscription scope across reconnects', async () => {
  const database = new Database({ url: process.env.DATABASE_URL, schema: 'sunaba_membership_test' })
  const db = database.db
  try {
    await db.schema.createSchema('sunaba_membership_test').ifNotExists().execute()
    await createIngestTables(db)
    await db.deleteFrom('sunaba_event_version').execute()
    await db.deleteFrom('sunaba_tracking').execute()
    await db.insertInto('sunaba_tracking').values([
      { did: alice, role: 'member' }, { did: carol, role: 'counterpart' },
    ]).execute()
    const actions = []
    const index = async event => actions.push(event.action)
    const tap = orderedIngest(db, index, 'tap')
    const jetstream = orderedIngest(db, index, 'jetstream')
    const base = { did: carol, type: 'record', collection: 'app.bsky.feed.post', rkey: 'key' }
    const ack = async () => {}
    await jetstream({ ...base, did: alice, action: 'create' }, { ack })
    await tap({ ...base, did: dan, action: 'create' }, { ack })
    const latest = { ...base, action: 'delete', rev: '3333333333333', time_us: 200 }
    await jetstream(latest, { ack })
    await tap({ ...base, action: 'create', rev: '2222222222222' }, { ack })
    await orderedIngest(db, index, 'jetstream')(latest, { ack })
    assert.deepEqual(actions, ['delete'])
    const memberTap = orderedIngest(db, index, 'tap', 'member')
    const counterpartTap = orderedIngest(db, index, 'tap', 'counterpart')
    await memberTap({ ...base, action: 'rejected-counterpart' }, { ack })
    await counterpartTap({ ...base, did: alice, action: 'rejected-member' }, { ack })
    await memberTap({ ...base, did: alice, action: 'member-write' }, { ack })
    await counterpartTap({ ...base, action: 'counterpart-write' }, { ack })
    assert.deepEqual(actions, ['delete', 'member-write', 'counterpart-write'])
  } finally {
    await db.schema.dropSchema('sunaba_membership_test').cascade().execute()
    await database.close()
  }
})

test('incomplete relay or PDS inventories preserve members; explicit bans and moves still apply', async () => {
  const third = 'c.test'
  const previous = new Map([[alice, hostA], [bob, hostA], [carol, hostA], [dan, hostB], [eve, third]])
  const warnings = []
  const warn = message => warnings.push(message)
  const host = (Host, Blocked = false) => ({ Host, Registered: !Blocked, Blocked })
  const empty = relayInventory([], previous, warn)
  assert.deepEqual([...empty.retained], [hostA, hostB, third])
  const allBanned = relayInventory([host(hostA, true), host(hostB, true), host(third, true)], previous, warn)
  assert.equal(allBanned.retained.size, 0)
  assert.equal(allBanned.active.size, 0)
  const short = relayInventory([host(hostA)], previous, warn)
  assert.deepEqual([...short.retained], [hostB, third])
  const endpoints = new Map(previous)
  endpoints.set(bob, 'migrated.test')
  endpoints.delete(eve)
  const refresh = (inventory, list) => refreshMembers({
    hosts: inventory.active, retained: inventory.retained, previous, list,
    resolveHost: async did => endpoints.get(did), warn,
  })
  for (const list of [async () => [], async () => [alice]]) {
    const actual = await refresh(short, list)
    assert.deepEqual([...actual].sort(), [...previous].filter(([did]) => did !== bob).sort())
  }
  assert.equal((await refresh(allBanned, async () => [])).size, 0)
  assert.equal(warnings.length, 4)
})

test('Tap queue orders each DID and coalesces a retry without blocking another DID', async () => {
  const run = tapEventQueue()
  const { promise: release, resolve } = Promise.withResolvers()
  const events = []
  const first = run({ did: alice, id: 1 }, async () => {
    await release
    events.push(1)
  })
  const second = run({ did: alice, id: 2 }, () => events.push(2))
  await run({ did: alice, id: 1 }, () => assert.fail('duplicate in flight'))
  await run({ did: bob, id: 3 }, () => events.push(3))
  assert.deepEqual(events, [3])
  resolve()
  await Promise.all([first, second])
  assert.deepEqual(events, [3, 1, 2])
})

test('reconcile with PostgreSQL persists edges and retries partial Tap failures', async () => {
  const database = new Database({ url: process.env.DATABASE_URL, schema: 'sunaba_reconcile_test' })
  const db = database.db
  const members = new Map([[alice, hostA]])
  const actual = new Set([alice])
  const calls = []
  const stats = {}
  let unavailable = 'add'
  const tapRequest = async (operation, dids) => {
    calls.push([operation, dids])
    if (operation === unavailable) throw new Error('Tap unavailable')
    for (const did of dids) actual[operation === 'add' ? 'add' : 'delete'](did)
  }
  const reconcile = now => reconcileTracking({
    db, members, tapDids: async () => [...actual], tapRequest, graceMs: 7, stats, now,
  })
  const counterpartDids = async () => (await db.selectFrom('sunaba_tracking')
    .innerJoin('sunaba_tap_managed', 'sunaba_tap_managed.did', 'sunaba_tracking.did')
    .select('sunaba_tracking.did').where('role', '=', 'counterpart').execute()).map(row => row.did)
  try {
    await db.schema.createSchema('sunaba_reconcile_test').ifNotExists().execute()
    await db.schema.createTable('record').addColumn('uri', 'text', col => col.primaryKey())
      .addColumn('did', 'text').addColumn('json', 'text').execute()
    await createIngestTables(db)
    await db.insertInto('record').values([follow(alice, bob), follow(bob, carol)]).execute()
    await assert.rejects(reconcile(100), /Tap unavailable/)
    assert.deepEqual(await counterpartDids(), [])
    assert.deepEqual(await db.selectFrom('sunaba_edge').select('target').execute(), [{ target: bob }])
    unavailable = undefined
    await reconcile(101)
    await reconcile(102)
    assert.deepEqual(await counterpartDids(), [bob])
    assert.deepEqual(calls, [['add', [bob]], ['add', [bob]]])
    await db.deleteFrom('record').where('did', '=', alice).execute()
    await reconcile(103)
    assert.equal((await db.selectFrom('sunaba_tracking').select('expires').where('did', '=', bob)
      .executeTakeFirst()).expires, 110)
    assert.deepEqual(await counterpartDids(), [bob])
    unavailable = 'remove'
    await assert.rejects(reconcile(110), /Tap unavailable/)
    assert.deepEqual(await counterpartDids(), [])
    assert(actual.has(bob))
    unavailable = undefined
    await reconcile(111)
    assert(!actual.has(bob))
    assert.deepEqual(calls.slice(2), [['remove', [bob]], ['remove', [bob]]])
    assert.equal(stats.counterparts, 0)

    // The member registration finishes even when the other Tap API fails.
    await db.insertInto('record').values(follow(alice, bob)).execute()
    await reconcileTracking({ db, members, tapDids: async () => [...actual], tapRequest,
      scope: 'member', graceMs: 7, stats, now: 112 })
    assert.deepEqual([...actual], [alice])
    assert.deepEqual(await counterpartDids(), [])
    const other = new Set()
    const counterpartRequest = async (operation, dids) => {
      assert.equal(operation, 'add')
      assert.deepEqual(dids, [bob])
      other.add(bob)
    }
    await assert.rejects(reconcileCounterparts(db, async () => [], async () => {
      throw new Error('Counterpart Tap unavailable')
    }), /Counterpart Tap unavailable/)
    assert(stats.membershipReady)
    assert.deepEqual(await counterpartDids(), [])
    assert.equal(await reconcileCounterparts(db, async () => [...other], counterpartRequest), 1)
    assert.deepEqual(await counterpartDids(), [bob])
  } finally {
    try {
      await db.schema.dropSchema('sunaba_reconcile_test').ifExists().cascade().execute()
    } finally {
      await database.close()
    }
  }
})
