import assert from 'node:assert/strict'
import { Secp256k1Keypair } from '@atproto/crypto'
import { identityFetch } from './identity-fetch.mjs'

const did = 'did:plc:hjhlwomi2kwyrss5w5i5l7xq'
const response = await identityFetch('https://plc.directory/' + did, { signal: AbortSignal.timeout(10_000), redirect: 'error' })
assert(response.ok, 'PLC DID lookup failed')
const doc = await response.json()
assert.equal(doc.id, did)
assert(doc.service?.some(service => service.id === '#atproto_labeler' && service.type === 'AtprotoLabeler' &&
  service.serviceEndpoint === 'https://mod.sunaba.network'), 'Ozone service endpoint differs from PLC')
const method = doc.verificationMethod?.find(method => method.id === did + '#atproto_label')
const key = await Secp256k1Keypair.import(process.env.OZONE_SIGNING_KEY_HEX)
assert(method && method.controller === did && 'did:key:' + method.publicKeyMultibase === key.did(),
  'Ozone signing key differs from PLC')
console.log('Existing Ozone endpoint and signing key match PLC')
