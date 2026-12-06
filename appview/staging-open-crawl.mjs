// Staging only: public requestCrawl admits a non-Bluesky PDS as sunaba members within the
// relay's account limit, and refuses banned domains, relays and plain-HTTP hosts.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Database } from '@atproto/bsky'
import { basic, bearer, request, stagingRun, xrpc } from './local-xrpc.mjs'

assert(stagingRun, 'Run only in staging ops')
const primary = 'http://pds:3000'
const outside = 'http://a5-pds:3000'
const publicRelay = 'https://relay.staging.sunaba.network'
const adminRelay = 'http://relay:2470'
const testHost = 'a5-pds.pds.staging.sunaba.network'
const intervalMs = Number(process.env.SUNABA_MEMBERSHIP_INTERVAL_SECONDS ?? 600) * 1000
assert(intervalMs <= 60_000, 'Use the A5 env (short membership interval)')
const auth = basic(process.env.RELAY_ADMIN_PASSWORD)
const database = new Database({ url: process.env.DATABASE_URL })
const db = database.db
const tag = randomBytes(3).toString('hex')
const log = (check, evidence) => console.log(JSON.stringify({ check, evidence }))

async function until(name, fn, ms = 120_000) {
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

// The public route allows 10 requests a minute per client (burst 5); stay under it.
let lastPublic = 0
async function publicCrawl(hostname, raw, { paced = true } = {}) {
  if (paced) await delay(Math.max(0, lastPublic + 6500 - Date.now()))
  lastPublic = Date.now()
  const response = await fetch(publicRelay + '/xrpc/com.atproto.sync.requestCrawl', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json' },
    body: raw ?? JSON.stringify({ hostname }),
  })
  const text = await response.text()
  let error
  try { error = JSON.parse(text).error } catch {}
  return { status: response.status, error }
}

const hosts = () => request(adminRelay, '/admin/pds/list', { auth })
const hostRow = async () => (await hosts()).find(row => row.Host === testHost)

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
      record: { $type: 'app.bsky.actor.profile', displayName: 'staging crawl ' + prefix } },
  })
  log('created staging actor', { did: actor.did, handle: session.handle })
  return actor
}
const add = (actor, collection, fields) => xrpc(actor.origin, 'com.atproto.repo.createRecord', null, {
  auth: actor.auth, body: { repo: actor.did, collection,
    record: { $type: collection, createdAt: new Date().toISOString(), ...fields } },
})
const member = ({ did }) => db.selectFrom('sunaba_member').selectAll().where('did', '=', did).executeTakeFirst()
const tracked = ({ did }) => db.selectFrom('sunaba_tracking').selectAll().where('did', '=', did).executeTakeFirst()
const tap = ({ did }) => request('http://tap:2480', '/info/' + did,
  { auth: basic(process.env.TAP_ADMIN_PASSWORD), allow404: true })
const notified = async (actor, reason, author, subject) => {
  const { notifications } = await xrpc(actor.origin, 'app.bsky.notification.listNotifications',
    { limit: 50 }, { auth: actor.auth })
  return notifications.find(item => item.reason === reason && item.author.did === author.did &&
    (!subject || item.reasonSubject === subject))
}
const setLimit = repoLimit => request(adminRelay, '/admin/pds/changeLimits',
  { auth, body: { host: testHost, repo_limit: repoLimit } })

try {
  const { banned_domains: BannedDomains } = await request(adminRelay, '/admin/subs/listDomainBans', { auth })
  assert(BannedDomains.includes('bsky.network') && BannedDomains.includes('bsky.social'),
    'Ban bsky.network and bsky.social first')
  const before = await hosts()
  assert(!before.some(row => row.Host === testHost), 'Reset the A5 host in the staging relay first')

  // Refusals: nothing is added and no outbound check runs for banned domains.
  const refusals = {
    hostBsky: await publicCrawl('morel.us-east.host.bsky.network'),
    bskySocial: await publicCrawl('bsky.social'),
    bskyRelay: await publicCrawl('relay1.us-east.bsky.network'),
    ownRelay: await publicCrawl('relay.staging.sunaba.network'),
    plainHttp: await publicCrawl('http://' + testHost),
    oversize: await publicCrawl(undefined, JSON.stringify({ hostname: 'a'.repeat(2000) })),
  }
  assert.deepEqual(refusals, {
    hostBsky: { status: 401, error: 'DomainBan' },
    bskySocial: { status: 401, error: 'DomainBan' },
    bskyRelay: { status: 401, error: 'DomainBan' },
    ownRelay: { status: 400, error: 'HostNotFound' },
    plainHttp: { status: 400, error: 'BadRequest' },
    oversize: { status: 413, error: undefined },
  })
  assert.deepEqual((await hosts()).map(row => row.Host).sort(), before.map(row => row.Host).sort())
  log('refusals leave the host list unchanged', refusals)

  // Rate limit: a burst from one client is cut off with 429 before the relay.
  await delay(65_000)
  const burst = []
  for (let i = 0; i < 8; i++) burst.push((await publicCrawl('bsky.social', undefined, { paced: false })).status)
  assert.deepEqual(burst.slice(0, 5), [401, 401, 401, 401, 401])
  assert(burst.slice(5).every(status => status === 429), JSON.stringify(burst))
  log('a burst from one client is limited', { burst })
  await delay(65_000)

  const local = await createAccount(primary, 'crawl-local', process.env.PDS_ADMIN_PASSWORD)
  const first = await createAccount(outside, 'crawl-ext', process.env.A5_PDS_ADMIN_PASSWORD)
  const localPost = await add(local, 'app.bsky.feed.post', { text: 'crawl local post ' + tag })
  assert(!await member(first))

  const accepted = await publicCrawl(testHost)
  assert.equal(accepted.status, 200, JSON.stringify(accepted))
  const row = await until('public requestCrawl registers the second PDS', async () => {
    const entry = await hostRow()
    return entry?.Registered && !entry.Blocked && entry.HasActiveConnection && entry.RepoLimit === 100 && entry
  })
  log('relay limits for the accepted host', { RepoLimit: row.RepoLimit, RepoCount: row.RepoCount })

  await until('accepted PDS account becomes a sunaba member with Tap', async () => {
    const entry = await member(first)
    const info = await tap(first)
    return entry?.host === testHost && info?.state === 'active' && { entry, info }
  })
  const counterpart = { did: 'did:plc:' + 'b'.repeat(24) }
  await add(first, 'app.bsky.graph.follow', { subject: counterpart.did })
  await add(first, 'app.bsky.feed.like', { subject: { uri: localPost.uri, cid: localPost.cid } })
  await add(local, 'app.bsky.graph.follow', { subject: first.did })
  await until('accepted member adds a counterpart and both sides are notified', async () => {
    const relation = await tracked(counterpart)
    const like = await notified(local, 'like', first, localPost.uri)
    const follow = await notified(first, 'follow', local)
    return relation?.role === 'counterpart' && like && follow &&
      { relation, like: like.uri, follow: follow.uri }
  })

  // Account limit: the relay's RepoLimit caps new sunaba members from this host.
  await setLimit(1)
  const late = await createAccount(outside, 'crawl-late', process.env.A5_PDS_ADMIN_PASSWORD)
  await add(late, 'app.bsky.feed.post', { text: 'crawl over limit ' + tag })
  await delay(intervalMs * 3 + 5000)
  assert(!await member(late) && !await tap(late), 'An account over the relay limit must not become a member')
  assert(await member(first), 'Existing members stay when the host is over its limit')
  log('over the limit adds no member and keeps existing ones', { limit: 1, late: late.did })
  await setLimit(100)
  await until('raising the limit admits the waiting account', async () => {
    const entry = await member(late)
    return entry?.host === testHost && (await tap(late))?.state === 'active' && { entry }
  }, intervalMs * 4 + 30_000)

  // Blocking the host removes its members on the next intervals, even while scans run.
  await request(adminRelay, '/admin/pds/block?' + new URLSearchParams({ host: testHost }), { auth, body: {} })
  await until('blocking the host removes its members', async () => {
    const left = await db.selectFrom('sunaba_member').select('did').where('host', '=', testHost).execute()
    return left.length === 0 && { host: testHost }
  }, intervalMs * 3 + 15_000)
} finally {
  // Return the A5 host to the outside state expected by staging-a5.mjs.
  if ((await hostRow().catch(() => undefined))?.Registered) {
    await request(adminRelay, '/admin/pds/block?' + new URLSearchParams({ host: testHost }), { auth, body: {} })
    log('blocked the A5 host after the run', { host: testHost })
  }
  await database.close()
}
