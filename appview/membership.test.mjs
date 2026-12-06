import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Database } from '@atproto/bsky'
import { activeHosts, applySnapshots, createHostScanner, createIngestTables, hasRoom, hostLimits, listRepos, relayAdmits, memberEdges, nextTracking, reconcileTracking, refreshMembers, relayInventory } from './membership.mjs'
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

test('relay account limit caps new members per host and stops paging early', async () => {
  const pages = []
  const capped = await listRepos(hostA, async href => {
    const cursor = new URL(href).searchParams.get('cursor')
    pages.push(cursor)
    return Response.json(cursor ? { repos: [{ did: carol }], cursor: 'more' } :
      { repos: [{ did: alice }, { did: bob }], cursor: 'next' })
  }, 1)
  assert.deepEqual(pages, [null])
  assert.equal(capped.size, 2)
  const rows = [
    { Host: hostA, Registered: true, Blocked: false, RepoLimit: 2 },
    { Host: hostB, Registered: true, Blocked: false, RepoLimit: 100 },
    { Host: 'c.test', Registered: true, Blocked: false },
  ]
  assert.deepEqual([...hostLimits(rows)], [[hostA, 2], [hostB, 100]])
  const inventories = new Map([[hostA, [alice, bob, carol]], [hostB, [dan]]])
  const warnings = []
  const limits = []
  const members = await refreshMembers({
    hosts: activeHosts(rows), limits: hostLimits(rows),
    previous: new Map([[alice, hostA]]),
    list: async (host, fetchRepos, max) => { limits.push([host, max]); return inventories.get(host) },
    resolveHost: async did => did === dan ? hostB : hostA,
    warn: (message, detail) => warnings.push([message, detail]),
  })
  // A host without a known limit is not scanned and admits no one new.
  assert.deepEqual(limits, [[hostA, 2], [hostB, 100]])
  assert.deepEqual([...members].sort(), [[alice, hostA], [dan, hostB]].sort())
  assert.equal(warnings.length, 2)
  const details = warnings.map(([, detail]) => detail).sort((a, b) => a.host.localeCompare(b.host))
  assert.deepEqual(details, [{ host: hostA, limit: 2, listed: 3 }, { host: 'c.test' }])
  assert.equal(relayAdmits({ did: alice, active: false, status: 'throttled' }), false)
  assert.equal(relayAdmits({ did: alice, active: true }), true)
  assert.equal(relayAdmits({ did: alice, active: false, status: 'deactivated' }), true)
  assert.equal(relayAdmits(null), true)
  assert.equal(relayAdmits(null, { requireKnown: true }), false)
  assert.equal(relayAdmits({ did: alice, active: true }, { requireKnown: true }), true)
  const full = new Map([[alice, hostA], [bob, hostA]])
  assert.equal(hasRoom(full, hostA, 2), false)
  assert.equal(hasRoom(full, hostA, 3), true)
  assert.equal(hasRoom(full, hostB, undefined), false)
  // Raising the limit through the relay admits the remaining accounts.
  const raised = await refreshMembers({
    hosts: new Set([hostA]), limits: new Map([[hostA, 3]]), previous: members,
    list: async host => inventories.get(host), resolveHost: async () => hostA, warn() {},
  })
  assert.deepEqual([...raised.keys()].sort(), [alice, bob, carol].sort())
})

test('throttled candidates, moves into full hosts and host order are handled alike', async () => {
  const rows = [hostA, hostB].map(Host => ({ Host, Registered: true, Blocked: false, RepoLimit: 3 }))
  const endpoints = new Map([[alice, hostB], [bob, hostA], [carol, hostA], [dan, hostB]])
  const listed = new Map([[hostA, [bob, carol, alice, dan, eve]], [hostB, [alice, dan]]])
  const run = (order, previous, statuses = new Map()) => refreshMembers({
    hosts: new Set(order), limits: hostLimits(rows), previous,
    list: async host => listed.get(host), resolveHost: async did => endpoints.get(did),
    relayStatus: async did => statuses.get(did) ?? null, warn() {},
  })
  // alice moved from the over-limit hostA to hostB; the result must not depend on order.
  const previous = new Map([[alice, hostA], [bob, hostA]])
  for (const order of [[hostA, hostB], [hostB, hostA]]) {
    const members = await run(order, previous)
    assert.deepEqual([...members].sort(), [[alice, hostB], [bob, hostA], [dan, hostB]].sort(), order.join())
  }
  // A small list still refuses a candidate the relay throttles.
  listed.set(hostA, [bob, carol])
  const throttled = await run([hostA, hostB], previous, new Map([[carol, { did: carol, active: false, status: 'throttled' }]]))
  assert(!throttled.has(carol))
  assert.equal(throttled.get(bob), hostA)
  const statusFails = await refreshMembers({
    hosts: new Set([hostA]), limits: hostLimits(rows), previous: new Map([[bob, hostA]]),
    list: async () => [bob, carol], resolveHost: async () => hostA,
    relayStatus: async () => { throw new Error('relay down') }, warn() {},
  })
  assert.deepEqual([...statusFails], [[bob, hostA]])
})

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('scanner keeps progress across scans and discards results after the deadline', async () => {
  const limits = new Map([[hostA, 10]])
  const hosts = new Set([hostA])
  const slowOnce = new Set([alice, bob])
  const scanner = createHostScanner({
    hostMs: 120, lookupMs: 1000, warn() {},
    list: async () => [alice, bob, carol],
    // Each DID is slow once (beyond the host deadline together), then fast.
    resolveHost: async did => {
      if (slowOnce.delete(did)) await sleep(80)
      return hostA
    },
    relayStatus: async did => {
      if (did === carol) await sleep(500)
      return null
    },
  })
  const apply = previous => applySnapshots({ hosts, limits, previous, warn() {},
    snapshots: scanner.snapshots, resolutions: scanner.resolutions, touched: scanner.touched })
  const started = Date.now()
  await scanner.scan({ hosts, limits, members: new Map() })
  assert(Date.now() - started < 600, 'a scan is bounded by its deadlines')
  assert.equal(scanner.snapshots.get(hostA).state, 'partial')
  assert.equal(apply(new Map()).size, 0, 'a partial host adds no one')
  // A status that arrived after the deadline was discarded.
  assert(!scanner.statuses.has(carol))
  await scanner.scan({ hosts, limits, members: new Map() })
  await scanner.scan({ hosts, limits, members: new Map() })
  // carol's status keeps timing out, so the host never completes and adds no one.
  assert.equal(scanner.snapshots.get(hostA).state, 'partial')
  assert(scanner.resolutions.has(alice) && scanner.resolutions.has(bob), 'resolutions persist between scans')
})

test('scanner completes a host over several scans and then admits its accounts', async () => {
  const limits = new Map([[hostA, 10]])
  const hosts = new Set([hostA])
  const scanner = createHostScanner({
    hostMs: 100, warn() {}, list: async () => [alice, bob, carol],
    resolveHost: async () => { await sleep(60); return hostA },
  })
  const apply = previous => applySnapshots({ hosts, limits, previous, warn() {},
    snapshots: scanner.snapshots, resolutions: scanner.resolutions, touched: scanner.touched })
  let members = new Map()
  for (let scan = 0; scan < 4 && members.size < 3; scan++) {
    await scanner.scan({ hosts, limits, members })
    members = apply(members)
  }
  assert.deepEqual([...members.keys()].sort(), [alice, bob, carol].sort())
})

test('a failed old host does not keep an account that moved to an unregistered host', async () => {
  const limits = new Map([[hostA, 10]])
  const hosts = new Set([hostA])
  const previous = new Map([[alice, hostA], [bob, hostA]])
  const members = await refreshMembers({
    hosts, limits, previous, warn() {},
    list: async () => { throw new Error('host down') },
    resolveHost: async did => did === alice ? 'elsewhere.test' : hostA,
  })
  assert.deepEqual([...members], [[bob, hostA]])
})

test('slow hosts do not hold up other hosts and applying needs no network', async () => {
  const hosts = new Set(['a-slow.test', 'b-slow.test', 'c-fast.test'])
  const limits = new Map([...hosts].map(host => [host, 10]))
  const scanner = createHostScanner({
    hostMs: 150, warn() {},
    list: async (host, fetchRepos, max, { totalMs }) => {
      if (host === 'c-fast.test') return [carol]
      await sleep(totalMs)
      throw new Error('slow host')
    },
    resolveHost: async () => 'c-fast.test',
  })
  const previous = new Map([[alice, 'a-slow.test'], [bob, 'b-slow.test']])
  const started = Date.now()
  await scanner.scan({ hosts, limits, members: previous })
  assert(Date.now() - started < 600, 'hosts are scanned concurrently with their own deadlines')
  const applyStarted = Date.now()
  const members = applySnapshots({ hosts, limits, previous, warn() {},
    snapshots: scanner.snapshots, resolutions: scanner.resolutions, touched: scanner.touched })
  assert(Date.now() - applyStarted < 50)
  // alice and bob resolve to c-fast.test here, which is positive evidence of a move.
  assert.deepEqual([...members].sort(), [[carol, 'c-fast.test']])
})

test('a relay event after a scan outranks the scan, and stale snapshots are ignored', async () => {
  const limits = new Map([[hostA, 10]])
  const hosts = new Set([hostA])
  let clock = 1_000_000
  const scanner = createHostScanner({ now: () => clock, warn() {}, list: async () => [alice, bob],
    resolveHost: async () => hostA, relayStatus: async () => null })
  const apply = (previous, extra = {}) => applySnapshots({ hosts, limits, previous, warn() {}, now: clock,
    snapshots: scanner.snapshots, resolutions: scanner.resolutions, touched: scanner.touched, ...extra })
  await scanner.scan({ hosts, limits, members: new Map([[alice, hostA]]) })
  assert.equal(scanner.snapshots.get(hostA).state, 'complete')
  // alice is deleted by a relay event after the scan; the snapshot must not re-add her.
  clock += 1000
  scanner.touch(alice)
  const afterDelete = apply(new Map())
  assert(!afterDelete.has(alice))
  assert.equal(afterDelete.get(bob), hostA)
  // A snapshot older than the allowed age admits no one new.
  clock += 31 * 60_000
  assert.equal(apply(new Map()).size, 0)
})

test('a candidate the relay reports deleted or never checked is not admitted', () => {
  const at = 1000
  const entries = new Map([
    [alice, { host: hostA, checked: true, status: { did: alice, active: false, status: 'deleted' }, resolvedAt: at, statusAt: at }],
    [bob, { host: hostA, checked: false, resolvedAt: at }],
    [carol, { host: hostA, checked: true, status: null, resolvedAt: at, statusAt: at }],
  ])
  const members = applySnapshots({ hosts: new Set([hostA]), limits: new Map([[hostA, 10]]), previous: new Map(),
    snapshots: new Map([[hostA, { state: 'complete', at, entries }]]), resolutions: new Map(), now: at, warn() {} })
  assert.deepEqual([...members], [[carol, hostA]])
})

test('relay status checks carry over between scans at the default interval', async () => {
  let clock = 0
  const dids = Array.from({ length: 8 }, (_, i) => 'did:plc:' + String.fromCharCode(97 + i).repeat(24))
  const checked = []
  const scanner = createHostScanner({ now: () => clock, warn() {}, list: async () => dids,
    resolveHost: async () => hostA,
    relayStatus: async did => { checked.push(did); clock += 11_000; return null } })
  const limits = new Map([[hostA, 100]])
  const hosts = new Set([hostA])
  let members = new Map()
  for (let round = 0; round < 3 && members.size < 8; round++) {
    await scanner.scan({ hosts, limits, members })
    members = applySnapshots({ hosts, limits, previous: members, now: clock, warn() {},
      snapshots: scanner.snapshots, resolutions: scanner.resolutions, touched: scanner.touched })
    clock += 600_000
  }
  assert.equal(members.size, 8)
  assert.equal(new Set(checked).size, 8)
  // Only a check cut off by a scan's deadline is repeated (its late result is discarded).
  assert(checked.length <= 8 + 4, 'checks are not restarted from the beginning: ' + checked.length)
})

test('lookups still running after a deadline count against the in-flight cap', async () => {
  const scanner = createHostScanner({ lookupMs: 20, hostMs: 200, maxInflight: 2, warn() {},
    list: async () => [alice, bob, carol, dan], resolveHost: () => new Promise(() => {}) })
  await scanner.scan({ hosts: new Set([hostA]), limits: new Map([[hostA, 10]]), members: new Map() })
  assert.equal(scanner.inflight(), 2)
  assert.equal(scanner.snapshots.get(hostA).state, 'partial')
})

test('accounts settled by relay events count against the host limit before new ones', () => {
  const at = 1000
  const entries = new Map([[alice, { host: hostA, checked: true, status: null, resolvedAt: at, statusAt: at }]])
  // bob joined through a relay event after the scan started; the limit is 1.
  const members = applySnapshots({ hosts: new Set([hostA]), limits: new Map([[hostA, 1]]),
    previous: new Map([[bob, hostA]]), snapshots: new Map([[hostA, { state: 'complete', at, entries }]]),
    resolutions: new Map(), touched: new Map([[bob, at + 10]]), now: at + 20, warn() {} })
  assert.deepEqual([...members], [[bob, hostA]])
})

test('each piece of evidence must itself be fresh, not only the snapshot', () => {
  const now = 100 * 60_000
  const old = now - 31 * 60_000
  const snapshot = { state: 'complete', at: now - 60_000, entries: new Map([
    [alice, { host: hostA, checked: true, status: null, resolvedAt: old, statusAt: now - 60_000 }],
    [bob, { host: hostA, checked: true, status: null, resolvedAt: now - 60_000, statusAt: old }],
    [carol, { host: hostA, checked: true, status: null, resolvedAt: now - 60_000, statusAt: now - 60_000 }],
  ]) }
  const members = applySnapshots({ hosts: new Set([hostA]), limits: new Map([[hostA, 10]]), previous: new Map(),
    snapshots: new Map([[hostA, snapshot]]), resolutions: new Map(), now, warn() {} })
  assert.deepEqual([...members], [[carol, hostA]])
})

test('a 48-account host completes at the default interval with 6 s relay checks', async () => {
  // Scaled clock: 1 ms of real time is 1.2 s of scanner time.
  const realStart = Date.now()
  let offset = 0
  const now = () => (Date.now() - realStart) * 1200 + offset
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567'
  const dids = Array.from({ length: 48 }, (_, i) => 'did:plc:' + alphabet[i >> 5] + alphabet[i & 31] + 'q'.repeat(22))
  assert.equal(new Set(dids).size, 48)
  const scanner = createHostScanner({ now, warn() {}, list: async () => dids,
    resolveHost: async () => hostA,
    relayStatus: () => new Promise(resolve => setTimeout(() => resolve(null), 5)) })
  const limits = new Map([[hostA, 100]])
  const hosts = new Set([hostA])
  let members = new Map()
  let rounds = 0
  while (members.size < 48 && rounds < 6) {
    await scanner.scan({ hosts, limits, members })
    members = applySnapshots({ hosts, limits, previous: members, now: now(), warn() {},
      snapshots: scanner.snapshots, resolutions: scanner.resolutions, touched: scanner.touched })
    offset += 600_000
    rounds++
  }
  assert.equal(members.size, 48, 'completed after ' + rounds + ' rounds')
  assert(rounds <= 3, 'rounds ' + rounds)
})

test('a confirmed move wins over the old host snapshot whatever the order', () => {
  const t = 10 * 60_000
  const old = { state: 'complete', at: t - 5000, entries: new Map([[alice, { host: hostA, resolvedAt: t - 5000 }]]) }
  const moved = { state: 'complete', at: t - 1000,
    entries: new Map([[alice, { host: hostB, resolvedAt: t - 1000, checked: true, status: null, statusAt: t - 1000 }]]) }
  for (const order of [[hostA, hostB], [hostB, hostA]]) {
    const run = room => applySnapshots({ hosts: new Set(order), limits: new Map([[hostA, 10], [hostB, room]]),
      previous: new Map([[alice, hostA]]), snapshots: new Map([[hostA, old], [hostB, moved]]),
      resolutions: new Map(), now: t, warn() {} })
    assert.deepEqual([...run(10)], [[alice, hostB]], order.join())
    // The destination is full: the account is not added there and has left the old host.
    assert.deepEqual([...run(0)], [], order.join())
  }
})

test('hosts share lookup slots fairly and each makes progress', async () => {
  const hosts = ['h1.test', 'h2.test', 'h3.test', 'h4.test']
  const listed = new Map(hosts.map((host, i) => [host,
    Array.from({ length: 4 }, (_, j) => 'did:plc:' + 'abcd'[i] + 'abcdefgh'[j] + 'q'.repeat(22))]))
  const checked = new Map(hosts.map(host => [host, 0]))
  const owner = did => hosts[[...'abcd'].indexOf(did[8])]
  const scanner = createHostScanner({ hostMs: 200, lookupMs: 100, maxInflight: 8, warn() {},
    list: async host => listed.get(host), resolveHost: async did => owner(did),
    relayStatus: did => new Promise(resolve => setTimeout(() => {
      checked.set(owner(did), checked.get(owner(did)) + 1)
      resolve(null)
    }, 10)) })
  await scanner.scan({ hosts: new Set(hosts), limits: new Map(hosts.map(host => [host, 10])), members: new Map() })
  for (const host of hosts) {
    assert.equal(checked.get(host), 4, host)
    assert.equal(scanner.snapshots.get(host).state, 'complete', host)
  }
})

test('listRepos bounds page size, total time and progress for untrusted hosts', async () => {
  const page = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  await assert.rejects(listRepos(hostA, async () => page({ repos: [{ did: alice }], pad: 'x'.repeat(4096) }),
    Infinity, { maxPageBytes: 1024 }), /too large/)
  let calls = 0
  await assert.rejects(listRepos(hostA, async () => { calls++; return page({ repos: [{ did: alice }], cursor: 'c' + calls }) }),
    /no progress/)
  assert.equal(calls, 2)
  await assert.rejects(listRepos(hostA, async (href, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason))
  }), Infinity, { totalMs: 50, pageMs: 1000 }))
  await assert.rejects(listRepos(hostA, async () => page({ cursor: 'x' })), /without repos/)
})

test('A3/A4 relay registration, bans, new members, moves and a failed host scan', async () => {
  const active = Host => ({ Host, Registered: true, Blocked: false, RepoLimit: 100 })
  const inventories = new Map([[hostA, [alice, dan]], [hostB, [bob, carol]]])
  const endpoints = new Map([[alice, hostA], [dan, hostA], [bob, hostB], [carol, 'external.test']])
  const calls = []
  let failing
  const discover = (hosts, previous) => refreshMembers({
    hosts: activeHosts(hosts), limits: hostLimits(hosts), previous,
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
    await memberTap({ ...base, action: 'rejected-counterpart' }, { ack })
    await memberTap({ ...base, did: alice, action: 'member-write' }, { ack })
    assert.deepEqual(actions, ['delete', 'member-write'])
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
  const host = (Host, Blocked = false) => ({ Host, Registered: !Blocked, Blocked, RepoLimit: 100 })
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
    hosts: inventory.active, retained: inventory.retained, limits: inventory.limits, previous, list,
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
  const snapshot = did => db.selectFrom('sunaba_counterpart_snapshot').selectAll()
    .where('did', '=', did).executeTakeFirst()
  try {
    await db.schema.createSchema('sunaba_reconcile_test').ifNotExists().execute()
    await db.schema.createTable('record').addColumn('uri', 'text', col => col.primaryKey())
      .addColumn('did', 'text').addColumn('json', 'text').execute()
    await createIngestTables(db)
    await db.insertInto('record').values([follow(alice, bob), follow(bob, carol)]).execute()
    await reconcile(100)
    assert.deepEqual(calls, [])
    assert.deepEqual(await db.selectFrom('sunaba_edge').select('target').execute(), [{ target: bob }])
    const first = await snapshot(bob)
    assert(first.generation)
    members.set(bob, hostB)
    await assert.rejects(reconcile(101), /Tap unavailable/)
    assert.equal(await snapshot(bob), undefined)
    assert(await snapshot(carol))
    unavailable = undefined
    await reconcile(102)
    assert(actual.has(bob))
    assert.deepEqual(calls, [['add', [bob]], ['add', [bob]]])

    members.delete(bob)
    unavailable = 'remove'
    await assert.rejects(reconcile(103), /Tap unavailable/)
    assert.notEqual((await snapshot(bob)).generation, first.generation)
    assert(actual.has(bob))
    unavailable = undefined
    await reconcile(104)
    assert(!actual.has(bob))
    assert.deepEqual(calls.slice(2), [['remove', [bob]], ['remove', [bob]]])
    await db.deleteFrom('record').where('did', '=', alice).execute()
    await reconcile(105)
    await reconcile(112)
    assert.equal(await snapshot(bob), undefined)
    assert.equal(stats.counterparts, 0)
  } finally {
    try {
      await db.schema.dropSchema('sunaba_reconcile_test').ifExists().cascade().execute()
    } finally {
      await database.close()
    }
  }
})
