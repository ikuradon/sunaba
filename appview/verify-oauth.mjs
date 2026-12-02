import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { localOrigin, request } from './local-xrpc.mjs'

const pds = localOrigin('PDS_URL', 'pds')
const ozone = 'https://mod.oauth-local.sunaba.network'
const clientId = ozone + '/oauth-client.json'
const meta = await request(ozone, '/oauth-client.json')
assert.equal(meta.client_id, clientId)
assert.deepEqual(meta.redirect_uris, [ozone + '/'])
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const jwk = publicKey.export({ format: 'jwk' })
const endpoint = pds + '/oauth/par'
const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url')
const verifier = randomBytes(32).toString('base64url')
const fields = new URLSearchParams({
  client_id: clientId,
  response_type: 'code',
  redirect_uri: meta.redirect_uris[0],
  scope: meta.scope,
  state: randomUUID(),
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
  login_hint: 'moderator.pds.sunaba.test',
})

async function par(nonce) {
  const encoded = encode({ typ: 'dpop+jwt', alg: 'ES256', jwk }) + '.' + encode({
    htu: endpoint, htm: 'POST', iat: Math.floor(Date.now() / 1000), jti: randomUUID(),
    ...(nonce ? { nonce } : {}),
  })
  const signature = sign('sha256', Buffer.from(encoded), { key: privateKey, dsaEncoding: 'ieee-p1363' })
  return fetch(endpoint, {
    method: 'POST', body: fields, redirect: 'error',
    headers: { DPoP: encoded + '.' + signature.toString('base64url') },
    signal: AbortSignal.timeout(7000),
  })
}
let response = await par()
if (response.status === 400 && response.headers.get('DPoP-Nonce')) {
  await response.body?.cancel()
  response = await par(response.headers.get('DPoP-Nonce'))
}
const result = await response.json()
assert.equal(response.status, 201, String(result.error || '') + ' ' + String(result.error_description || ''))
assert.match(result.request_uri, /^urn:/)
console.log(JSON.stringify({ clientId, redirectUris: meta.redirect_uris, parStatus: response.status }))
