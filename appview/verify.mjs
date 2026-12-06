import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Database } from '@atproto/bsky'
import { basic, bearer, relayAdminOrigin, stagingInvite, stagingRun, testOrigin, request, xrpc } from './local-xrpc.mjs'

const pds = testOrigin('PDS_URL', 'pds')
const api = testOrigin('API_URL', 'api')
const relay = testOrigin('RELAY_URL', 'relay')
const ozone = testOrigin('OZONE_URL', 'mod')
const pdsHost = new URL(pds).hostname
const issuer = process.env.OZONE_DID
assert.match(issuer, /^did:plc:[a-z2-7]{24}$/)
assert.equal(process.env.TAP_URL, 'http://tap:2480')

async function until(name, fn) {
  const end = Date.now() + 90000
  let lastError
  do {
    try {
      const result = await fn()
      if (result) return result
    } catch (error) {
      lastError = error
    }
    await delay(1000)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for ' + name, { cause: lastError })
}

const resource = 'com.atproto.repo.createRecord'
async function createRecord(actor, collection, fields) {
  return xrpc(pds, resource, null, {
    auth: bearer(actor.accessJwt),
    body: { repo: actor.did, collection, record: { $type: collection, createdAt: new Date().toISOString(), ...fields } },
  })
}
const tag = randomBytes(4).toString('hex')
async function createAccount(prefix) {
  const name = prefix + '-' + tag
  const account = await xrpc(pds, 'com.atproto.server.createAccount', null, { body: {
    email: name + '@example.test', handle: name + '.' + pdsHost,
    password: randomBytes(18).toString('hex'),
    ...await stagingInvite(pds),
  } })
  await xrpc(pds, 'com.atproto.repo.putRecord', null, {
    auth: bearer(account.accessJwt),
    body: { repo: account.did, collection: 'app.bsky.actor.profile', rkey: 'self',
      record: { $type: 'app.bsky.actor.profile', displayName: name, createdAt: new Date().toISOString() } },
  })
  return account
}

const hosts = await until('relay active', async () => {
  const result = await request(relayAdminOrigin(), '/admin/pds/list', { auth: basic(process.env.RELAY_ADMIN_PASSWORD) })
  return result.some(host => host.Host === pdsHost && host.HasActiveConnection) && result
})
if (stagingRun) await request(relay, '/xrpc/_health')
const a = await createAccount('alice')
const b = await createAccount('bob')
const profile = (actor, viewer, options = {}) =>
  xrpc(viewer ? pds : api, 'app.bsky.actor.getProfile', { actor: actor.did }, {
    auth: viewer && bearer(viewer.accessJwt), ...options,
  })
const evidence = { accounts: [], hosts }
for (const actor of [a, b]) {
  if (stagingRun) {
    assert(actor.handle.endsWith('.' + pdsHost))
    const handle = await fetch('https://' + actor.handle + '/.well-known/atproto-did', {
      redirect: 'error', signal: AbortSignal.timeout(7000),
    })
    assert.equal(handle.status, 200)
    assert.equal((await handle.text()).trim(), actor.did)
    const plc = testOrigin('PLC_URL', 'plc')
    const doc = await request(plc, '/' + actor.did)
    assert.equal(doc.id, actor.did)
    assert(doc.service.some(service => service.id.endsWith('#atproto_pds') && service.serviceEndpoint === pds))
  }
  const tap = await until(actor.handle + ' Tap active', async () => {
    const info = await request(process.env.TAP_URL, '/info/' + actor.did, { auth: basic(process.env.TAP_ADMIN_PASSWORD), allow404: true })
    return info?.state === 'active' && info
  })
  const initialProfile = await until(actor.handle + ' initial profile', async () => {
    const info = await profile(actor)
    return info.handle === actor.handle && info.displayName && info
  })
  evidence.accounts.push({ did: actor.did, handle: actor.handle, tap, profile: initialProfile })
}
const ref = ({ uri, cid }) => ({ uri, cid })
const follow = await createRecord(b, 'app.bsky.graph.follow', { subject: a.did })
const post = await createRecord(a, 'app.bsky.feed.post', { text: 'Sunaba ' + tag })
// Tap preserves repo-local order. A's parent must be indexed before B replies
// so the AppView can find its ancestor when generating the reply notification.
await until('A parent post indexed', async () => {
  const result = await xrpc(api, 'app.bsky.feed.getPosts', { uris: post.uri })
  return result.posts.some(item => item.uri === post.uri && item.cid === post.cid)
})
const reply = await createRecord(b, 'app.bsky.feed.post', {
  text: 'Sunaba reply ' + tag, reply: { parent: ref(post), root: ref(post) },
})
const like = await createRecord(b, 'app.bsky.feed.like', { subject: ref(post) })
const authA = { auth: bearer(a.accessJwt) }
const authB = { auth: bearer(b.accessJwt) }
const view = (nsid, params, options = {}) => xrpc(pds, nsid, params, options)

evidence.followedProfile = await until('viewer follow', async () => {
  const info = await profile(a, b)
  return info.viewer?.following === follow.uri && info
})
evidence.timeline = await until('B timeline post', async () => {
  const timeline = await view('app.bsky.feed.getTimeline', { limit: 20 }, authB)
  return timeline.feed.some(item => item.post.uri === post.uri) && timeline
})
evidence.thread = await until('reply thread and like count', async () => {
  const thread = await view('app.bsky.feed.getPostThread', { uri: post.uri }, authA)
  return thread.thread.post?.likeCount === 1 &&
    thread.thread.replies?.some(item => item.post?.uri === reply.uri) && thread
})
evidence.notifications = await until('A follow, reply and like notifications', async () => {
  const list = await view('app.bsky.notification.listNotifications', { limit: 50 }, authA)
  const match = (reason, record, subject) => list.notifications.filter(n =>
    n.reason === reason && n.uri === record.uri && n.author.did === b.did && n.reasonSubject === subject)
  return match('follow', follow).length === 1 &&
    match('reply', reply, post.uri).length === 1 &&
    match('like', like, post.uri).length === 1 && list
})
evidence.unread = await until('A unread count', async () => {
  const result = await view('app.bsky.notification.getUnreadCount', null, authA)
  return result.count >= 3 && result
})

evidence.ozoneService = await until('Ozone labeler service/self indexed', async () => {
  const services = await xrpc(api, 'app.bsky.labeler.getServices', { dids: issuer, detailed: 'true' })
  return services.views.some(service => service.creator.did === issuer) && services
})

const appDb = new Database({ url: process.env.DATABASE_URL })
const ozoneDbUrl = new URL(process.env.DATABASE_URL)
assert.equal(ozoneDbUrl.hostname, 'postgres')
ozoneDbUrl.pathname = '/ozone'
const ozoneDb = new Database({ url: ozoneDbUrl.toString() })
try {
  async function emit(createLabelVals, negateLabelVals) {
    await xrpc(ozone, 'tools.ozone.moderation.emitEvent', null, {
      auth: basic(process.env.OZONE_ADMIN_PASSWORD),
      body: { event: { $type: 'tools.ozone.moderation.defs#modEventLabel', createLabelVals, negateLabelVals,
        ...(createLabelVals.length ? { durationInHours: 1 } : {}) },
        subject: { $type: 'com.atproto.repo.strongRef', ...ref(post) }, createdBy: issuer },
    })
  }
  const playback = async (origin, labelers) => {
    const result = await xrpc(origin, 'app.bsky.feed.getPosts', { uris: post.uri }, {
      auth: origin === pds ? authA.auth : undefined,
      headers: labelers ? { 'atproto-accept-labelers': labelers } : undefined,
    })
    return result.posts[0]?.labels ?? []
  }
  const positive = ['!hide', 'sunaba-warning']
  await emit(positive, [])
  evidence.appliedLabels = await until('applied Ozone labels', async () => {
    const labels = await playback(pds, issuer)
    return positive.every(value => labels.some(label => label.src === issuer && label.val === value && !label.neg && label.exp)) && labels
  })
  const foreign = 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz'
  const row = await ozoneDb.db.insertInto('label').values({
    src: foreign, uri: post.uri, cid: post.cid, val: 'other-issuer', neg: false,
    cts: new Date().toISOString(), exp: null, sig: null,
  }).returning('id').executeTakeFirstOrThrow()
  await ozoneDb.pool.query('NOTIFY label_channel')
  await until('cursor passed the foreign issuer event', async () => {
    const cursor = await appDb.db.selectFrom('sunaba_label_cursor').select('seq').where('issuer', '=', issuer).executeTakeFirst()
    return cursor?.seq >= row.id
  })
  const storedForeign = await appDb.db.selectFrom('label').select('src').where('src', '=', foreign).execute()
  assert.equal(storedForeign.length, 0)
  evidence.foreignLabel = { issuer: foreign, ozoneStreamSeq: row.id, storedInAppView: storedForeign.length }

  // Independently exercise the AppView API allowlist with a row already indexed.
  // A direct dataplane request is the positive control for this exact row.
  const fixture = { src: foreign, uri: post.uri, cid: post.cid, val: 'api-only-test', cts: new Date().toISOString() }
  await appDb.db.insertInto('label').values({ ...fixture, neg: false, exp: null }).execute()
  try {
    const dataplane = await fetch('http://dataplane:3000/bsky.Service/GetLabels', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
      body: JSON.stringify({ issuers: [foreign], subjects: [post.uri] }),
      signal: AbortSignal.timeout(7000),
    })
    assert.equal(dataplane.status, 200)
    const { labels } = await dataplane.json()
    const decoded = labels.map(data => JSON.parse(Buffer.from(data, 'base64').toString()))
    assert(decoded.some(label => label.src === foreign && label.uri === post.uri && label.val === fixture.val))
    const requestedLabels = await playback(api, foreign)
    const mixedLabels = await playback(api, foreign + ', ' + issuer)
    assert(!requestedLabels.some(label => label.src === foreign))
    assert(!mixedLabels.some(label => label.src === foreign))
    assert(mixedLabels.some(label => label.src === issuer))
    evidence.apiIssuerFilter = { issuer: foreign, dataplane: decoded, requestedLabels, mixedLabels }
  } finally {
    await appDb.db.deleteFrom('label').where(eb => eb.and(fixture)).execute()
  }
  await emit([], positive)
  evidence.revokedLabels = await until('Ozone label negation', async () => {
    const labels = await playback(pds, issuer)
    const revoked = await appDb.db.selectFrom('label').select(['val', 'neg'])
      .where('src', '=', issuer).where('uri', '=', post.uri).execute()
    return positive.every(value => revoked.some(row => row.val === value && row.neg) &&
      !labels.some(label => label.val === value && !label.neg)) && { labels, revoked }
  })
} finally {
  await appDb.close()
  await ozoneDb.close()
}

const didWebProfile = await profile(a, b, { headers: { 'atproto-proxy': 'did:web:' + new URL(api).hostname + '#bsky_notif' } })
assert.equal(didWebProfile.handle, a.handle)
evidence.didWebProfile = didWebProfile
console.log(JSON.stringify(evidence, null, 2))
