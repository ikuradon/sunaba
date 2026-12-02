import assert from 'node:assert/strict'
import { Secp256k1Keypair } from '@atproto/crypto'
import { cborEncode } from '@atproto/lex-cbor'
import { bearer, stagingInvite, testOrigin, request, xrpc } from './local-xrpc.mjs'

const pds = testOrigin('PDS_URL', 'pds')
const plc = testOrigin('PLC_URL', 'plc')
const ozone = testOrigin('OZONE_URL', 'mod')
const handle = 'moderator.' + new URL(pds).hostname
const password = process.env.OZONE_ACCOUNT_PASSWORD
let session
try {
  session = await xrpc(pds, 'com.atproto.server.createSession', null, { body: { identifier: handle, password } })
} catch (error) {
  if (!['AuthenticationRequired', 'AuthMissing', 'InvalidRequest'].includes(error.code)) throw error
  session = await xrpc(pds, 'com.atproto.server.createAccount', null, {
    body: { handle, password, email: 'moderator@example.test', ...await stagingInvite(pds) },
  })
}

const { did, accessJwt } = session
assert.match(did, /^did:plc:[a-z2-7]{24}$/)
if (process.env.OZONE_DID) assert.equal(did, process.env.OZONE_DID)
const key = await Secp256k1Keypair.import(process.env.OZONE_SIGNING_KEY_HEX)
const history = await request(plc, '/' + did + '/log/audit')
const last = history.filter(entry => !entry.nullified).at(-1)
assert(last && last.operation.type === 'plc_operation')

const { sig, ...operation } = last.operation
if (operation.verificationMethods.atproto_label !== key.did() ||
  operation.services.atproto_labeler?.endpoint !== ozone) {
  const rotationKey = await Secp256k1Keypair.import(process.env.PDS_PLC_ROTATION_KEY)
  assert(operation.rotationKeys.includes(rotationKey.did()), 'current PLC log does not authorize the PDS rotation key')
  operation.prev = last.cid
  operation.verificationMethods.atproto_label = key.did()
  operation.services.atproto_labeler = { type: 'AtprotoLabeler', endpoint: ozone }
  const signature = await rotationKey.sign(cborEncode(operation))
  // The PDS publishes the signed operation to its configured PLC and
  // refreshes its DID cache before handling requests for the labeler service.
  await xrpc(pds, 'com.atproto.identity.submitPlcOperation', null, {
    auth: bearer(accessJwt),
    body: { operation: { ...operation, sig: Buffer.from(signature).toString('base64url') } },
  })
}

const doc = await request(plc, '/' + did)
assert(doc.service.some(service => service.id.endsWith('#atproto_labeler') && service.serviceEndpoint === ozone))
assert(doc.verificationMethod.some(method => method.id.endsWith('#atproto_label') &&
  method.publicKeyMultibase === key.did().slice('did:key:'.length)))
const collection = 'app.bsky.labeler.service'
const existing = await xrpc(pds, 'com.atproto.repo.listRecords', { repo: did, collection })
if (!existing.records.some(record => record.uri.endsWith('/self'))) {
  await xrpc(pds, 'com.atproto.repo.putRecord', null, {
    auth: bearer(accessJwt),
    body: { repo: did, collection, rkey: 'self', record: {
      $type: collection,
      createdAt: new Date().toISOString(),
      policies: { labelValues: ['sunaba-warning'], labelValueDefinitions: [{
        identifier: 'sunaba-warning', severity: 'alert', blurs: 'content', defaultSetting: 'warn',
        locales: [{ lang: 'ja', name: '注意', description: '砂場のローカル検証用ラベル' }],
      }] },
    } },
  })
}
console.log(did)
