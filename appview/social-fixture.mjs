import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Database } from '@atproto/bsky'
import { basic, bearer, localOrigin, request, xrpc } from './local-xrpc.mjs'

const pds = localOrigin('PDS_URL', 'pds')
const api = localOrigin('API_URL', 'api')
const db = new Database({ url: process.env.DATABASE_URL })
const tag = randomBytes(4).toString('hex')
const foreign = 'did:plc:zzzzzzzzzzzzzzzzzzzzzzzz'

async function until(message, check) {
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) {
      if (attempt === 89) throw error
    }
    await delay(1000)
  }
  throw new Error(message)
}

async function create(name) {
  const handle = name + '-' + tag + '.pds.sunaba.test'
  const password = randomBytes(18).toString('hex')
  const { did, accessJwt } = await xrpc(pds, 'com.atproto.server.createAccount', null, {
    body: { handle, password, email: name + '-' + tag + '@example.test' },
  })
  await xrpc(pds, 'app.bsky.actor.putPreferences', null, {
    auth: bearer(accessJwt),
    body: { preferences: [{
      $type: 'app.bsky.actor.defs#personalDetailsPref', birthDate: '1990-01-01T00:00:00.000Z',
    }] },
  })
  await xrpc(pds, 'com.atproto.repo.putRecord', null, {
    auth: bearer(accessJwt),
    body: { repo: did, collection: 'app.bsky.actor.profile', rkey: 'self',
      record: { $type: 'app.bsky.actor.profile', displayName: name + '-' + tag } },
  })
  const tap = await until('Tap account did not become active', async () => {
    const result = await request('http://tap:2480', '/info/' + did,
      { auth: basic(process.env.TAP_ADMIN_PASSWORD), allow404: true })
    return result?.state === 'active' && result
  })
  await until('Profile not indexed', async () => {
    const result = await xrpc(api, 'app.bsky.actor.getProfile', { actor: did })
    return result.handle === handle && result.displayName === name + '-' + tag
  })
  return { did, handle, password, accessJwt, tap }
}

try {
  if (process.argv[2] === 'cleanup') {
    const fixture = JSON.parse(await new Response(process.stdin).text())
    await db.db.deleteFrom('label').where('src', '=', foreign).where('uri', '=', fixture.negative.uri)
      .where('val', '=', '!hide').execute()
  } else {
    const a = await create('alice')
    const b = await create('bob')
    const auth = bearer(b.accessJwt)
    let { preferences } = await xrpc(pds, 'app.bsky.actor.getPreferences', null, { auth })
    preferences = preferences.filter(pref => pref.$type !== 'app.bsky.actor.defs#labelersPref')
    preferences.push({ $type: 'app.bsky.actor.defs#labelersPref', labelers: [{ did: foreign }] })
    await xrpc(pds, 'app.bsky.actor.putPreferences', null, { auth, body: { preferences } })
    const saved = await xrpc(pds, 'app.bsky.actor.getPreferences', null, { auth })
    assert(saved.preferences.some(pref => pref.labelers?.some(labeler => labeler.did === foreign)))

    const text = 'Foreign label control ' + tag
    const collection = 'app.bsky.feed.post'
    const { uri, cid } = await xrpc(pds, 'com.atproto.repo.createRecord', null, {
      auth: bearer(a.accessJwt), body: { repo: a.did, collection,
        record: { $type: collection, text, createdAt: new Date().toISOString() } },
    })
    await until('Foreign control post not indexed', async () => {
      const result = await xrpc(api, 'app.bsky.feed.getPosts', { uris: uri })
      return result.posts.some(post => post.uri === uri)
    })
    await db.db.insertInto('label').values({ src: foreign, uri, cid, val: '!hide', neg: false,
      cts: new Date().toISOString(), exp: new Date(Date.now() + 3600000).toISOString() }).execute()
    console.log(JSON.stringify({ a, b, tag, foreign, negative: { uri, cid, text }, saved }, null, 2))
  }
} finally {
  await db.close()
}
