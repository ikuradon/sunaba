import assert from 'node:assert/strict'
import { basic, relayAdminOrigin, testOrigin, request } from './local-xrpc.mjs'

const relay = relayAdminOrigin()
const pds = testOrigin('PDS_URL', 'pds')
const auth = basic(process.env.RELAY_ADMIN_PASSWORD)
const hostname = new URL(pds).hostname
await request(relay, '/admin/pds/requestCrawl', { auth, body: { hostname } })
const hosts = await request(relay, '/admin/pds/list', { auth })
assert(hosts.some(host => host.Host === hostname && host.Registered), 'relay did not register the local PDS')
console.log(JSON.stringify(hosts, null, 2))
