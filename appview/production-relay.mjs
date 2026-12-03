import assert from 'node:assert/strict'
import { basic, request } from './local-xrpc.mjs'

const [action, hostname] = process.argv.slice(2)
assert(['register', 'block', 'unblock', 'list'].includes(action), 'Use register, block, unblock or list')
assert(action === 'list' || /^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(hostname ?? ''), 'Pass the PDS hostname')
const relay = 'http://relay:2470'
const auth = basic(process.env.RELAY_ADMIN_PASSWORD)
if (action === 'register') await request(relay, '/admin/pds/requestCrawl', { auth, body: { hostname } })
if (action === 'block' || action === 'unblock') {
  await request(relay, '/admin/pds/' + action + '?' + new URLSearchParams({ host: hostname }),
    { auth, body: {} })
}
const rows = await request(relay, '/admin/pds/list', { auth })
console.log(JSON.stringify(rows.map(({ Host, Registered, Blocked, HasActiveConnection, RepoCount }) =>
  ({ Host, Registered, Blocked, HasActiveConnection, RepoCount })), null, 2))
