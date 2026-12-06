import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { bearer, stagingInvite, testOrigin, xrpc } from './local-xrpc.mjs'
const pds = testOrigin('PDS_URL', 'pds')
const api = testOrigin('API_URL', 'api')
const tag = randomBytes(4).toString('hex')
const handle = `t22-${tag}.pds.staging.sunaba.network`
const account = await xrpc(pds, 'com.atproto.server.createAccount', null, {
  body: { handle, password: randomBytes(32).toString('hex'), email: `t22-${tag}@example.org`, ...await stagingInvite(pds) },
})
const auth = bearer(account.accessJwt)
const bytes = await readFile('/fixture.png')
const upload = await fetch(pds + '/xrpc/com.atproto.repo.uploadBlob', {
  method: 'POST', redirect: 'error', headers: { authorization: auth, 'content-type': 'image/png' },
  body: bytes,
})
assert(upload.ok, 'upload HTTP ' + upload.status)
const { blob } = await upload.json()
const actor = account.did
await xrpc(pds, 'com.atproto.repo.putRecord', null, {
  auth, body: { repo: actor, collection: 'app.bsky.actor.profile', rkey: 'self',
    record: { $type: 'app.bsky.actor.profile', displayName: 'Sunaba T22 CDN', avatar: blob, banner: blob } },
})
const { uri } = await xrpc(pds, 'com.atproto.repo.createRecord', null, {
  auth, body: { repo: actor, collection: 'app.bsky.feed.post', record: {
    $type: 'app.bsky.feed.post', text: 'Sunaba T22 image service test', createdAt: new Date().toISOString(),
    embed: { $type: 'app.bsky.embed.images', images: [{ image: blob, alt: 'T22 fixture',
      aspectRatio: { width: 350, height: 263 } }] },
  } },
})
const end = Date.now() + 90000
while (Date.now() < end) {
  const posts = await xrpc(api, 'app.bsky.feed.getPosts', { uris: uri })
  if (posts.posts[0]?.embed?.images?.[0]) {
    console.log(JSON.stringify({ did: actor, handle, uri, cid: blob.ref.$link }))
    process.exit(0)
  }
  await new Promise(resolve => setTimeout(resolve, 1500))
}
throw new Error('staging ingestion timed out')
