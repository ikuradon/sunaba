import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Database } from '@atproto/bsky'
import { basic, bearer, request, xrpc } from './local-xrpc.mjs'

const primary = 'http://pds:3000'
const outside = 'http://a5-pds:3000'
const api = 'https://api.staging.sunaba.network'
const ozone = 'https://mod.staging.sunaba.network'
const mainRelay = 'http://relay:2470'
const testHost = 'a5-pds.pds.staging.sunaba.network'
const issuer = process.env.OZONE_DID
assert(issuer && issuer !== 'did:plc:hjhlwomi2kwyrss5w5i5l7xq')
const database = new Database({ url: process.env.DATABASE_URL })
const db = database.db
const log = (check, evidence) => console.log(JSON.stringify({ check, evidence }))
const tag = randomBytes(3).toString('hex')

async function until(name, fn, ms = 90000) {
  const end = Date.now() + ms
  let error
  while (Date.now() < end) {
    try {
      const result = await fn()
      if (result) {
        log(name, result)
        return result
      }
    } catch (cause) { error = cause }
    await delay(950)
  }
  throw new Error(name + ' timed out', { cause: error })
}

async function crawl(relay, password, hostname) {
  await request(relay, '/admin/pds/requestCrawl', { auth: basic(password), body: { hostname } })
  await until('relay registered ' + hostname, async () => {
    const rows = await request(relay, '/admin/pds/list', { auth: basic(password) })
    return rows.find(row => row.Host === hostname && row.Registered && row.HasActiveConnection)
  })
}

async function createAccount(origin, prefix, password) {
  const invite = await xrpc(origin, 'com.atproto.server.createInviteCode', null, {
    auth: basic(password), body: { useCount: 1 },
  })
  const session = await xrpc(origin, 'com.atproto.server.createAccount', null, {
    body: { handle: prefix + '-' + tag + '.pds.staging.sunaba.network', email: prefix + '-' + tag + '@example.org',
      password: randomBytes(24).toString('hex'), inviteCode: invite.code },
  })
  const actor = { origin, did: session.did, auth: bearer(session.accessJwt) }
  await xrpc(origin, 'com.atproto.repo.putRecord', null, {
    auth: actor.auth, body: { repo: actor.did, collection: 'app.bsky.actor.profile', rkey: 'self',
      record: { $type: 'app.bsky.actor.profile', displayName: 'staging A5 ' + prefix } },
  })
  log('created staging actor', { did: actor.did, handle: session.handle })
  return actor
}
function add(actor, collection, fields) {
  return xrpc(actor.origin, 'com.atproto.repo.createRecord', null, {
    auth: actor.auth, body: { repo: actor.did, collection,
      record: { $type: collection, createdAt: new Date().toISOString(), ...fields } },
  })
}
function remove(actor, record) {
  const [, , , collection, rkey] = record.uri.split('/')
  return xrpc(actor.origin, 'com.atproto.repo.deleteRecord', null, {
    auth: actor.auth, body: { repo: actor.did, collection, rkey },
  })
}
const post = (actor, text) => add(actor, 'app.bsky.feed.post', { text: text + ' ' + tag })
const ref = ({ uri, cid }) => ({ $type: 'com.atproto.repo.strongRef', uri, cid })
const quote = record => ({ $type: 'app.bsky.embed.record', record: ref(record) })
const follow = (actor, subject) => add(actor, 'app.bsky.graph.follow', { subject })
const member = ({ did }) => db.selectFrom('sunaba_member').selectAll().where('did', '=', did).executeTakeFirst()
const tracked = ({ did }) => db.selectFrom('sunaba_tracking').selectAll().where('did', '=', did).executeTakeFirst()
const edges = ({ did }) => db.selectFrom('sunaba_edge').selectAll().where('target', '=', did).execute()
const tap = ({ did }) => request('http://tap:2480', '/info/' + did,
  { auth: basic(process.env.TAP_ADMIN_PASSWORD), allow404: true })
const wanted = () => request('http://a5-jetstream:3000', '/state')
const seenInFeed = async (actor, record) =>
  (await xrpc(api, 'app.bsky.feed.getAuthorFeed', { actor: actor.did, limit: 30 })).feed
    .find(item => item.post.uri === record.uri)?.post.uri
const seenInTimeline = async (actor, record) =>
  (await xrpc(primary, 'app.bsky.feed.getTimeline', { limit: 30 }, { auth: actor.auth })).feed
    .find(item => item.post.uri === record.uri)?.post.uri

try {
  await until('public test hostname selects the second PDS', async () => {
    const server = await xrpc('https://' + testHost, 'com.atproto.server.describeServer')
    return server.did === 'did:web:' + testHost && { did: server.did }
  })
  const mainAuth = basic(process.env.RELAY_ADMIN_PASSWORD)
  const initial = await request(mainRelay, '/admin/pds/list', { auth: mainAuth })
  const oldEntry = initial.find(row => row.Host === testHost)
  assert(!oldEntry?.Registered, 'A5 test PDS must begin outside')
  const x = await createAccount(primary, 'a5-local-x', process.env.PDS_ADMIN_PASSWORD)
  const y = await createAccount(primary, 'a5-local-y', process.env.PDS_ADMIN_PASSWORD)
  const b = await createAccount(outside, 'a5-ext-b', process.env.A5_PDS_ADMIN_PASSWORD)
  const c = await createAccount(outside, 'a5-ext-c', process.env.A5_PDS_ADMIN_PASSWORD)
  const external = await createAccount(outside, 'a5-ext-refs', process.env.A5_PDS_ADMIN_PASSWORD)
  const nested = await post(c, 'A5 nested reference stays outside')
  const quoted = await add(external, 'app.bsky.feed.post', { text: 'A5 direct quote', embed: quote(nested) })
  const root = await post(external, 'A5 reply root')
  const parent = await add(external, 'app.bsky.feed.post', { text: 'A5 reply parent',
    reply: { root: ref(root), parent: ref(root) } })
  const snapshotTarget = await post(external, 'A5 referenced by counterpart snapshot')
  const earlier = []
  for (let i = 0; i < 20; i++) earlier.push(await post(b, 'A5 post before follow ' + i))
  earlier.push(await add(b, 'app.bsky.feed.post', { text: 'A5 quote in counterpart snapshot',
    embed: quote(snapshotTarget) }))
  const first = earlier.at(-1)
  await until('A4 new primary account automatically indexed', async () => {
    const row = await member(x)
    const info = await tap(x)
    return row && info?.state === 'active' && { row, info }
  })
  assert(!await member(b) && !await tracked(b) && !await tap(b))
  log('A1 external PDS prior to follow', { stagingMembers: false, wanted: await wanted() })

  await until("A1 external PDS produced test events", async () => {
    const state = await wanted()
    return state.lastUri === first.uri && state
  })
  await delay(5500)
  const xf = await follow(x, b.did)
  const yf = await follow(y, b.did)
  await until('A2 follow membership, bounded PDS snapshot and wanted set', async () => {
    const row = await tracked(b)
    const reasons = await edges(b)
    const info = await tap(b)
    const filter = await wanted()
    const oldPost = await seenInFeed(b, first).catch(() => undefined)
    const profile = await xrpc(api, 'app.bsky.actor.getProfile', { actor: b.did }).catch(() => null)
    const snapshot = await db.selectFrom('sunaba_counterpart_snapshot').selectAll()
      .where('did', '=', b.did).executeTakeFirst()
    if (!(row?.role === 'counterpart' && reasons.length === 2 && !info &&
        filter.wantedDids.includes(b.did) && oldPost && profile?.displayName === 'staging A5 a5-ext-b' &&
        snapshot?.posts_done && snapshot.profile_done)) return
    const feed = await xrpc(api, 'app.bsky.feed.getAuthorFeed', { actor: b.did, limit: 30 })
    const uris = new Set(feed.feed.map(item => item.post.uri))
    assert.deepEqual(earlier.filter(record => !uris.has(record.uri)), [earlier[0]])
    return { row, reasons, filter, oldPost, snapshot, visiblePosts: uris.size }

  })
  await until('T23 counterpart snapshot resolves its direct quote', async () => {
    const { posts } = await xrpc(api, 'app.bsky.feed.getPosts', { uris: first.uri })
    return posts[0]?.embed?.record?.uri === snapshotTarget.uri &&
      posts[0]?.embed?.record?.$type === 'app.bsky.embed.record#viewRecord'
  })
  const memberQuote = await add(x, 'app.bsky.feed.post', { text: 'A5 member quote', embed: quote(quoted) })
  const memberReply = await add(x, 'app.bsky.feed.post', { text: 'A5 member reply',
    reply: { root: ref(root), parent: ref(parent) } })
  await until('T23 member quote, parent, root and profile resolve', async () => {
    const { posts } = await xrpc(api, 'app.bsky.feed.getPosts', { uris: memberQuote.uri })
    const { thread } = await xrpc(api, 'app.bsky.feed.getPostThread', { uri: memberReply.uri })
    const rootPost = await xrpc(api, 'app.bsky.feed.getPosts', { uris: root.uri })
    const profile = await xrpc(api, 'app.bsky.actor.getProfile', { actor: external.did })
    if (posts[0]?.embed?.record?.$type !== 'app.bsky.embed.record#viewRecord' ||
        posts[0].embed.record.uri !== quoted.uri || thread.parent?.post?.uri !== parent.uri ||
        !rootPost.posts.some(item => item.uri === root.uri) ||
        profile.displayName !== 'staging A5 a5-ext-refs') return
    const filter = await wanted()
    assert(!await tracked(external) && !await tap(external) && !filter.wantedDids.includes(external.did))
    assert(!await tracked(c) && !await tap(c) && !filter.wantedDids.includes(c.did))
    const nestedRecord = await db.selectFrom('record').select('uri').where('uri', '=', nested.uri).executeTakeFirst()
    const nestedJob = await db.selectFrom('sunaba_reference_job').select('uri').where('uri', '=', nested.uri).executeTakeFirst()
    assert(!nestedRecord && !nestedJob, 'A referenced post must not seed another job')
    return { quote: quoted.uri, root: root.uri, parent: parent.uri, nested: 'absent', filter }
  })
  const live = await post(b, 'A5 live external post')
  await until('A2 live Jetstream author feed and follower timeline', async () => {
    const version = await db.selectFrom('sunaba_event_version').selectAll()
      .where('key', '=', live.uri.slice('at://'.length)).executeTakeFirst()
    const feed = await seenInFeed(b, live)
    const timeline = await seenInTimeline(x, live)
    return version?.time_us && feed && timeline && { version, feed, timeline }
  })
  const rkey = live.uri.split('/').at(-1)
  const text = 'A5 edited ' + tag
  // Only the editable fields may differ from the original record, createdAt included.
  const { value } = await xrpc(b.origin, 'com.atproto.repo.getRecord',
    { repo: b.did, collection: 'app.bsky.feed.post', rkey })
  await xrpc(b.origin, 'com.atproto.repo.putRecord', null, {
    auth: b.auth, body: { repo: b.did, collection: 'app.bsky.feed.post', rkey,
      record: { ...value, text } },
  })
  await until('A2 external live edit', async () => {
    const feed = await xrpc(api, 'app.bsky.feed.getAuthorFeed', { actor: b.did, limit: 30 })
    return feed.feed.some(item => item.post.uri === live.uri && item.post.record.text === text)
  })
  await remove(b, live)
  await until('A2 external live delete', async () => !await seenInFeed(b, live))
  const marker = await add(b, 'app.bsky.feed.post', { text: '@outside',
    facets: [{ index: { byteStart: 0, byteEnd: 8 },
      features: [{ $type: 'app.bsky.richtext.facet#mention', did: c.did }] }],
  })
  await until('A5 external reference indexed without expansion', async () => {
    const indexed = await seenInFeed(b, marker)
    if (!indexed) return
    const filter = await wanted()
    assert(!await tracked(c) && !await tap(c) && !filter.wantedDids.includes(c.did))
    return { indexed, filter }
  })
  await remove(x, xf)
  await until('A3 first unfollow retains other member relation', async () => {
    const reasons = await edges(b)
    const row = await tracked(b)
    return reasons.length === 1 && reasons[0].member === y.did && row?.expires === null && { reasons, row }
  })
  await remove(y, yf)
  await until('A3 last unfollow starts grace', async () => {
    const row = await tracked(b)
    return row?.expires && { row, filter: await wanted() }
  })
  await until('A3 grace removes Tap and Jetstream target', async () => {
    const filter = await wanted()
    return !await tracked(b) && !await tap(b) && !filter.wantedDids.includes(b.did) && { filter }
  })

  await follow(x, b.did)
  const synthetic = { did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa' }
  await follow(b, synthetic.did)
  if (oldEntry?.Blocked) await request(mainRelay, "/admin/pds/unblock?" + new URLSearchParams({ host: testHost }),
    { auth: mainAuth, body: {} })
  await crawl(mainRelay, process.env.RELAY_ADMIN_PASSWORD, testHost)
  await until('A6 second PDS becomes member; relation expansion and backfill', async () => {
    const row = await member(b)
    const other = await member(c)
    const info = await tap(b)
    const reasons = await edges(synthetic)
    const filter = await wanted()
    return row?.host === testHost && other?.host === testHost && info?.state === 'active' &&
      reasons.some(edge => edge.member === b.did) && filter.wantedDids.includes(synthetic.did) &&
      !filter.wantedDids.includes(b.did) && { row, other, info, reasons, filter }
  })
  await request(mainRelay, '/admin/pds/block?' + new URLSearchParams({ host: testHost }), { auth: mainAuth, body: {} })
  await until('A6 ban removes second PDS membership; its sole counterpart enters grace', async () => {
    const row = await tracked(synthetic)
    const sources = await edges(synthetic)
    return !await member(b) && !await member(c) && row?.expires && !sources.length && { row }
  })
  await until('A6 banned member and counterpart no longer tracked', async () => {
    const filter = await wanted()
    return !await tap(b) && !await tracked(synthetic) && !await tap(synthetic) &&
      (await tracked(b))?.role === 'counterpart' && filter.wantedDids.includes(b.did) &&
      !filter.wantedDids.includes(synthetic.did) && { filter }
  })
  const demoted = await post(b, 'A6 after demotion')
  await until('A6 demoted account keeps history and receives live', async () =>
    await seenInFeed(b, first) && await seenInFeed(b, demoted))
  const labeled = await post(x, 'A5 Ozone regression')
  await until('A7 label subject indexed', () => seenInFeed(x, labeled))
  const emit = (createLabelVals, negateLabelVals) => xrpc(ozone, 'tools.ozone.moderation.emitEvent', null, {
    auth: basic(process.env.OZONE_ADMIN_PASSWORD), body: { createdBy: issuer,
      subject: { $type: 'com.atproto.repo.strongRef', uri: labeled.uri, cid: labeled.cid },
      event: { $type: 'tools.ozone.moderation.defs#modEventLabel', createLabelVals, negateLabelVals },
    },
  })
  await emit(['!hide'], [])
  try {
    await until('A7 staging Ozone label reaches AppView', async () => {
      const result = await xrpc(api, 'com.atproto.label.queryLabels', { sources: issuer, uriPatterns: labeled.uri })
      return result.labels.some(label => label.src === issuer && label.val === '!hide' && !label.neg) && result
    })
  } finally {
    await emit([], ['!hide'])
  }
} finally {
  await database.close()
}
