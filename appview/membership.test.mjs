import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Database } from '@atproto/bsky'
import { activeHosts, createIngestTables, listRepos, memberEdges, nextTracking, refreshMembers } from './membership.mjs'
import { orderedIngest } from './ingest-order.mjs'
import { jetstreamEvent, jetstreamOptions, wantedDids } from './jetstream-event.mjs'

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
  } finally {
    await db.schema.dropSchema('sunaba_membership_test').cascade().execute()
    await database.close()
  }
})
