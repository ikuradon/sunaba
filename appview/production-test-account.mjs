import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomInt } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { basic, bearer, xrpc } from './local-xrpc.mjs'

const pds = 'https://sunaba.io'
const api = 'https://api.sunaba.network'
const ozone = 'https://mod.sunaba.network'
const issuer = 'did:plc:hjhlwomi2kwyrss5w5i5l7xq'
const handle = 'sunaba-test.sunaba.io'
const [mode, samplePost, baselinePath] = process.argv.slice(2)
assert(['create-account', 'configure-account', 'verify', 'read'].includes(mode), 'Invalid production test mode')
let credentials
try {
  credentials = JSON.parse(await readFile('/run/sunaba-test-account.json', 'utf8'))
} catch {
  throw new Error('Could not read the production test account credentials')
}
const { email, password } = credentials ?? {}
assert(typeof password === 'string' && password.length >= 12, 'Missing test-account password')

// Write only to the fixed sunaba PDS and only with the owner's explicit mode.
async function createAccount() {
  assert(typeof email === 'string' && email.includes('@'), 'Missing test-account email')
  const { code } = await xrpc(pds, 'com.atproto.server.createInviteCode', null, {
    auth: basic(process.env.PDS_ADMIN_PASSWORD), body: { useCount: 1 },
  })
  return xrpc(pds, 'com.atproto.server.createAccount', null, {
    body: { handle, email, password, inviteCode: code },
  })
}

const session = mode === 'create-account' ? await createAccount() :
  await xrpc(pds, 'com.atproto.server.createSession', null, { body: { identifier: handle, password } })
assert(session.handle === handle && session.active !== false, 'Unexpected test account')
if (mode === 'create-account' || mode === 'configure-account') {
  const collection = 'app.bsky.actor.profile'
  await xrpc(pds, 'com.atproto.repo.putRecord', null, {
    auth: bearer(session.accessJwt),
    body: { repo: session.did, collection, rkey: 'self', record: {
      $type: collection, displayName: 'sunaba の動作確認用アカウント',
      description: 'sunaba の動作確認用アカウント',
      labels: { $type: 'com.atproto.label.defs#selfLabels', values: [{ val: '!no-unauthenticated' }] },
    } },
  })
  console.log('Saved ' + handle + ' self-labeled profile')
  process.exit(0)
}

const auth = bearer(session.accessJwt)
const view = { auth, headers: {
  'atproto-proxy': 'did:web:api.sunaba.network#bsky_appview',
  'atproto-accept-labelers': issuer,
} }
const collection = 'app.bsky.actor.profile'
const profileRecord = await xrpc(pds, 'com.atproto.repo.getRecord', { repo: session.did, collection, rkey: 'self' })
assert(profileRecord.value.labels?.values?.some(label => label.val === '!no-unauthenticated'),
  'The permanent test profile must carry its self-label')

if (mode === 'read') {
  assert(/^at:\/\/[^/]+\/app\.bsky\.feed\.post\/[^/]+$/.test(samplePost), 'Pass a known public post URI')
  const baseline = baselinePath && JSON.parse(await readFile(baselinePath, 'utf8'))
  const previous = new Map(baseline ? baseline.map(row => [row.method, row]) : [])
  const timeoutMs = 15_000
  const checks = [
    ['app.bsky.feed.getTimeline', { limit: 30 }, 'feed'],
    ['app.bsky.feed.getPosts', { uris: samplePost }, 'posts'],
    ['app.bsky.notification.listNotifications', { limit: 5 }, 'notifications'],
  ]
  const measured = await Promise.all(checks.map(async ([method, params, key]) => {
    const old = previous.get(method)
    if (baseline) {
      assert(old?.passed && old.status === 200 && Number.isFinite(old.ms) && old.ms > 0,
        'Missing passing baseline for ' + method)
    }
    const limitMs = old ? Math.min(timeoutMs, old.ms * 1.5) : timeoutMs
    const begin = performance.now()
    try {
      const url = pds + '/xrpc/' + method + '?' + new URLSearchParams(params)
      const response = await fetch(url, {
        headers: { authorization: auth, ...view.headers },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
      const payload = await response.json()
      const elapsed = performance.now() - begin
      const matches = Array.isArray(payload[key]) &&
        (key !== 'posts' || payload.posts.some(post => post.uri === samplePost))
      return {
        method, status: response.status, ms: Math.round(elapsed), limitMs,
        passed: response.status === 200 && matches && elapsed <= limitMs,
      }
    } catch (error) {
      return { method, error: error.name, ms: Math.round(performance.now() - begin), limitMs, passed: false }
    }
  }))
  console.log(JSON.stringify(measured, null, 2))
  process.exit(measured.every(row => row.passed) ? 0 : 1)
}

const started = Date.now()
const deadline = started + 60_000
async function until(name, check) {
  let lastError
  do {
    try {
      if (await check() && Date.now() <= deadline) {
        console.log(name + ' verified after ' + (Date.now() - started) + ' ms')
        return
      }
    } catch (error) {
      lastError = error
    }
    await delay(1000)
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + name, { cause: lastError })
}

const created = []
const tidAlphabet = '234567abcdefghijklmnopqrstuvwxyz'
const clockId = BigInt(randomInt(1024))
let lastTime = 0
async function create(collection, fields) {
  lastTime = Math.max(Date.now() * 1000, lastTime + 1)
  let bits = (BigInt(lastTime) << 10n) | clockId
  let rkey = ''
  for (let digit = 0; digit < 13; digit++) {
    rkey = tidAlphabet[Number(bits & 31n)] + rkey
    bits >>= 5n
  }
  // Record the key before the write so even a lost HTTP response is cleaned up.
  created.push({ repo: session.did, collection, rkey })
  console.log('Test record', `at://${session.did}/${collection}/${rkey}`)
  return xrpc(pds, 'com.atproto.repo.createRecord', null, {
    auth, body: { repo: session.did, collection, rkey,
      record: { $type: collection, createdAt: new Date().toISOString(), ...fields } },
  })
}
const ref = ({ uri, cid }) => ({ uri, cid })
const label = '!hide'
let labeledPost
async function emit(createLabelVals, negateLabelVals) {
  await xrpc(ozone, 'tools.ozone.moderation.emitEvent', null, {
    auth: basic(process.env.OZONE_ADMIN_PASSWORD),
    body: { createdBy: issuer,
      subject: { $type: 'com.atproto.repo.strongRef', ...ref(labeledPost) },
      event: { $type: 'tools.ozone.moderation.defs#modEventLabel', createLabelVals, negateLabelVals,
        ...(createLabelVals.length ? { durationInHours: 1 } : {}) },
    },
  })
}
try {
  const post = await create('app.bsky.feed.post', { text: 'sunaba の動作確認' })
  const reply = await create('app.bsky.feed.post', {
    text: 'sunaba の返信確認', reply: { root: ref(post), parent: ref(post) },
  })
  await create('app.bsky.feed.like', { subject: ref(post) })
  const follows = await xrpc(pds, 'com.atproto.repo.listRecords', {
    repo: session.did, collection: 'app.bsky.graph.follow', limit: 1,
  })
  assert(!follows.records.length, 'Remove pre-existing test-account follows before running this check')
  const follow = await create('app.bsky.graph.follow', { subject: session.did })
  console.log('PDS accepted the test post, reply, like and self-follow')
  labeledPost = post
  await emit([label], [])
  await until('sunaba Ozone label', async () => {
    const { labels } = await xrpc(api, 'com.atproto.label.queryLabels', { sources: issuer, uriPatterns: post.uri })
    return labels.some(item => item.src === issuer && item.val === label && !item.neg)
  })
  console.log('AppView serves the test post label issued by sunaba Ozone')
  await emit([], [label])
  labeledPost = undefined
  await until('test author feed', async () => {
    const { feed } = await xrpc(pds, 'app.bsky.feed.getAuthorFeed', { actor: session.did }, view)
    return feed.some(item => item.post.uri === post.uri)
  })
  await until('self reply and like', async () => {
    const { thread } = await xrpc(pds, 'app.bsky.feed.getPostThread', { uri: post.uri }, view)
    return thread.post?.likeCount === 1 && thread.replies?.some(item => item.post?.uri === reply.uri)
  })
  await until('test follow notification', async () => {
    const { notifications } = await xrpc(pds, 'app.bsky.notification.listNotifications', { limit: 50 }, view)
    return notifications.some(item => item.reason === 'follow' && item.uri === follow.uri && item.author.did === session.did)
  })
  console.log('Production test post, reply, like, follow, notification and Ozone label verified')
} finally {
  const failures = []
  if (labeledPost) {
    try { await emit([], [label]) } catch (error) { failures.push(error) }
  }
  for (const record of created.reverse()) {
    try { await xrpc(pds, 'com.atproto.repo.deleteRecord', null, { auth, body: record }) }
    catch (error) {
      console.error('Cleanup failed for', `at://${record.repo}/${record.collection}/${record.rkey}`)
      failures.push(error)
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Production test cleanup failed')
}
