import assert from 'node:assert/strict'
import { basic, request } from './local-xrpc.mjs'

const usage = 'Use list, register, block, unblock, limit <host> <accounts>, domain-bans, ban-domain <domain> or unban-domain <domain>'
const [action, name, value] = process.argv.slice(2)
const hostActions = ['register', 'block', 'unblock', 'limit']
const domainActions = ['ban-domain', 'unban-domain']
assert(['list', 'domain-bans', ...hostActions, ...domainActions].includes(action), usage)
if (hostActions.includes(action) || domainActions.includes(action)) {
  assert(/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(name ?? ''), 'Pass a lower-case hostname or domain')
}
if (action === 'limit') assert(/^[0-9]+$/.test(value ?? ''), 'Pass the account limit as a non-negative integer')
const relay = 'http://relay:2470'
const auth = basic(process.env.RELAY_ADMIN_PASSWORD)

if (action === 'register') await request(relay, '/admin/pds/requestCrawl', { auth, body: { hostname: name } })
if (action === 'block' || action === 'unblock') {
  await request(relay, '/admin/pds/' + action + '?' + new URLSearchParams({ host: name }),
    { auth, body: {} })
}
if (action === 'limit') {
  await request(relay, '/admin/pds/changeLimits', { auth, body: { host: name, repo_limit: Number(value) } })
}
if (action === 'ban-domain') await request(relay, '/admin/subs/banDomain', { auth, body: { Domain: name } })
if (action === 'unban-domain') await request(relay, '/admin/subs/unbanDomain', { auth, body: { Domain: name } })

if (action === 'domain-bans' || domainActions.includes(action)) {
  const { banned_domains: BannedDomains } = await request(relay, '/admin/subs/listDomainBans', { auth })
  console.log(JSON.stringify({ BannedDomains: [...BannedDomains].sort() }, null, 2))
} else {
  const [rows, perDay] = await Promise.all([
    request(relay, '/admin/pds/list', { auth }),
    request(relay, '/admin/subs/perDayLimit', { auth }),
  ])
  console.log(JSON.stringify({
    NewHostsPerDayLimit: perDay.limit,
    Hosts: rows.map(({ Host, Registered, Blocked, HasActiveConnection, RepoCount, RepoLimit }) =>
      ({ Host, Registered, Blocked, HasActiveConnection, RepoCount, RepoLimit })),
  }, null, 2))
}
