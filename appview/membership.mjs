import { randomUUID } from 'node:crypto'
import { isValidDid } from '@atproto/syntax'
import { decodeAll } from '@atproto/lex-cbor'
import { websocket } from '@atproto/ws-client'
import { basic, request } from './local-xrpc.mjs'
import { identityFetch } from './identity-fetch.mjs'
import { createReferenceTables } from './reference-queue.mjs'
import { relationTargets } from './ingest-event.mjs'

const collections = ['app.bsky.graph.follow', 'app.bsky.feed.like', 'app.bsky.feed.post']

// The relay admin list returns at most 10,000 hosts, blocked ones included.
export const hostListWarning = 8_000

export function activeHosts(rows, warn = console.warn) {
  if (!Array.isArray(rows) || rows.length >= 10_000) throw new Error('Incomplete relay host list')
  if (rows.length >= hostListWarning) {
    warn('Relay host list is approaching the 10,000-row admin limit', { hosts: rows.length })
  }
  return new Set(rows.filter(row => row.Registered === true && row.Blocked === false)
    .map(row => row.Host))
}

// The relay's per-host account limit (RepoLimit) also caps sunaba membership, so a
// PDS accepted through public requestCrawl cannot enrol more accounts than the relay
// carries for it. Administrators raise a host's limit with the relay's changeLimits.
export function hostLimits(rows) {
  const limits = new Map()
  for (const row of rows) {
    if (Number.isSafeInteger(row.RepoLimit) && row.RepoLimit >= 0) limits.set(row.Host, row.RepoLimit)
  }
  return limits
}

// The relay marks accounts beyond a host's limit as throttled and drops their events.
// They never become new members. On the per-account relay path the relay must also
// know the account (a 404 there is refused); the periodic scan may admit accounts the
// relay has not seen yet, because the host's whole list already fits within its limit.
export function relayAdmits(status, { requireKnown = false } = {}) {
  if (!status) return !requireKnown
  return status.status !== 'throttled' && status.status !== 'deleted'
}

// A new admission, including a move from another host, must fit the destination's
// known limit. A host without a known limit admits no one new.
export function hasRoom(members, host, limit) {
  if (!Number.isSafeInteger(limit)) return false
  let count = 0
  for (const memberHost of members.values()) if (memberHost === host) count++
  return count < limit
}

function unusuallySmall(received, previous) {
  return previous > 0 && received * 2 < previous
}

export function relayInventory(rows, previous, warn = console.warn) {
  const active = activeHosts(rows, warn)
  const reported = new Set(rows.map(row => row.Host))
  const priorHosts = new Set(previous.values())
  const missing = [...priorHosts].filter(host => !reported.has(host))
  const retained = new Set()
  if (unusuallySmall(priorHosts.size - missing.length, priorHosts.size)) {
    for (const host of missing) retained.add(host)
    warn('Relay host list shrank unexpectedly, keeping accounts on missing hosts', {
      previous: priorHosts.size, missing: missing.length,
    })
  }
  return { active, retained, limits: hostLimits(rows) }
}

function httpsHost(host) {
  const url = new URL('https://' + host)
  if (url.host !== host || url.pathname !== '/' || url.search || url.hash ||
      url.username || url.password) throw new Error('Invalid registered relay host')
  return url
}

async function readLimited(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'))
  if (declared > maxBytes) throw new Error('listRepos page too large')
  const chunks = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > maxBytes) throw new Error('listRepos page too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// Hosts accepted through public requestCrawl are untrusted, so each scan has a byte
// budget per page, a total deadline, and must make progress on every page.
export async function listRepos(host, fetchRepos = identityFetch, max = Infinity,
  { totalMs = 60_000, pageMs = 10_000, maxPageBytes = 2 * 1024 * 1024 } = {}) {
  const url = new URL('/xrpc/com.atproto.sync.listRepos', httpsHost(host))
  url.searchParams.set('limit', '1000')
  const dids = new Set()
  const cursors = new Set()
  const deadline = AbortSignal.timeout(totalMs)
  do {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(pageMs)])
    const response = await fetchRepos(url.toString(), { redirect: 'error', signal })
    if (!response.ok) throw new Error('listRepos HTTP ' + response.status)
    const page = await readLimited(response, maxPageBytes)
    if (!Array.isArray(page?.repos)) throw new Error('listRepos page without repos')
    const before = dids.size
    for (const repo of page.repos) {
      if (isValidDid(repo?.did) && repo.status !== 'deleted') dids.add(repo.did)
    }
    // Stop paging once the host is known to exceed its limit.
    if (!page.cursor || dids.size > max) break
    if (dids.size === before) throw new Error('listRepos page made no progress')
    if (typeof page.cursor !== 'string' || cursors.has(page.cursor)) throw new Error('Repeated repo cursor')
    cursors.add(page.cursor)
    url.searchParams.set('cursor', page.cursor)
  } while (true)
  return dids
}

const fresh = (entry, ttlMs, now) => entry && now - entry.at < (entry.error ? Math.min(ttlMs, 120_000) : ttlMs)

function timeout(promise, ms) {
  let timer
  return Promise.race([
    promise,
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error('timed out')), Math.max(1, ms)) }),
  ]).finally(() => clearTimeout(timer))
}

async function eachLimited(items, concurrency, work) {
  const queue = [...items]
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await work(queue.shift())
  }))
}

// External lookups for membership run here, outside the shared membership queue.
// Each host is scanned independently; DID resolutions and relay statuses are cached
// between scans, so a host that cannot finish in one scan continues in the next.
// Waiting stops at each deadline and late results are discarded; lookups still
// running count against a global in-flight cap, so abandoned calls cannot pile up.
// A completed host stores a frozen snapshot of its list and of each DID's resolution
// and relay status; applySnapshots decides from those without network access.
export function createHostScanner({ list = listRepos, resolveHost, relayStatus = async () => null,
  warn = console.warn, now = Date.now, concurrency = 4, hostMs = 60_000, resolveTtlMs = 30 * 60_000,
  statusTtlMs = 30 * 60_000, lookupMs = 15_000, maxInflight = 8, hostLookups = 4,
  touchedMs = 30 * 60_000 } = {}) {
  const snapshots = new Map()
  const resolutions = new Map()
  const statuses = new Map()
  // DIDs changed by a relay event after a scan started: snapshots older than this
  // time must not override what the event decided.
  const touched = new Map()
  let inflight = 0

  // Slots are shared by all hosts and handed out first come, first served; a lookup
  // waits for a slot until its deadline instead of giving up at once.
  const waiting = []
  function release() {
    inflight--
    waiting.shift()?.()
  }
  async function acquire(deadline) {
    while (inflight >= maxInflight) {
      const left = deadline - now()
      if (left <= 0) return false
      let timer
      let wake
      await new Promise(resolve => {
        wake = resolve
        waiting.push(resolve)
        timer = setTimeout(resolve, left)
      })
      clearTimeout(timer)
      const index = waiting.indexOf(wake)
      if (index >= 0) waiting.splice(index, 1)
    }
    if (deadline - now() <= 0) return false
    inflight++
    return true
  }

  // Runs fn with a deadline. Returns { skipped } if no slot or cut off.
  async function lookup(fn, deadline) {
    if (!await acquire(deadline)) return { skipped: true }
    const left = deadline - now()
    const call = Promise.resolve().then(fn)
    call.then(release, release)
    const started = now()
    const cutByDeadline = left < lookupMs
    try {
      const value = await timeout(call, Math.min(lookupMs, left))
      return now() <= deadline ? { value, started } : { skipped: true }
    } catch (error) {
      if (now() > deadline || (cutByDeadline && error.message === 'timed out')) return { skipped: true }
      return { error, started }
    }
  }

  async function resolve(did, deadline) {
    if (fresh(resolutions.get(did), resolveTtlMs, now())) return
    const result = await lookup(() => resolveHost(did), deadline)
    if (result.skipped) return
    // Discard a lookup that started before a relay event touched this DID.
    if ((touched.get(did) ?? -Infinity) >= result.started) return
    resolutions.set(did, result.error
      ? { error: result.error.message, at: result.started }
      : { host: result.value, at: result.started })
  }

  async function status(did, deadline) {
    if (fresh(statuses.get(did), statusTtlMs, now())) return
    const result = await lookup(() => relayStatus(did), deadline)
    if (result.skipped) return
    if ((touched.get(did) ?? -Infinity) >= result.started) return
    if (result.error) {
      statuses.set(did, { error: result.error.message, at: result.started })
      warn('Relay account status failed, not adding member yet', { did, reason: result.error.message })
    } else {
      statuses.set(did, { checked: true, value: result.value ?? null, at: result.started })
    }
  }

  async function scanHost(host, limit, members) {
    const at = now()
    if (!Number.isSafeInteger(limit)) {
      snapshots.set(host, { state: 'no-limit', at })
      warn('Relay reports no account limit for host, not adding new members', { host })
      return
    }
    const deadline = at + hostMs
    let inventory
    try {
      inventory = new Set(await list(host, undefined, limit, { totalMs: hostMs }))
    } catch (error) {
      snapshots.set(host, { state: 'failed', at })
      warn('Membership listRepos failed, keeping previous accounts', { host, reason: error.message })
      return
    }
    if (inventory.size > limit) {
      snapshots.set(host, { state: 'over-limit', at })
      warn('Host repo list exceeds the relay account limit, not adding new members', {
        host, limit, listed: inventory.size,
      })
      return
    }
    // Unresolved DIDs first, so every scan makes progress on what is missing.
    const byAge = dids => [...dids].sort((x, y) => (resolutions.get(x)?.at ?? -1) - (resolutions.get(y)?.at ?? -1))
    await eachLimited(byAge(inventory), hostLookups, did => resolve(did, deadline))
    const candidates = [...inventory].filter(did =>
      resolutions.get(did)?.host === host && members.get(did) !== host)
    const byStatusAge = dids => [...dids].sort((x, y) => (statuses.get(x)?.at ?? -1) - (statuses.get(y)?.at ?? -1))
    await eachLimited(byStatusAge(candidates), hostLookups, did => status(did, deadline))
    const t = now()
    const complete = [...inventory].every(did => fresh(resolutions.get(did), resolveTtlMs, t)) &&
      candidates.every(did => statuses.get(did)?.checked && fresh(statuses.get(did), statusTtlMs, t))
    if (!complete) {
      snapshots.set(host, { state: 'partial', at, listed: inventory })
      warn('Membership scan of host continues next time', { host, listed: inventory.size })
      return
    }
    // Freeze what this decision is based on; later cache changes do not alter it.
    const entries = new Map([...inventory].map(did => {
      const resolution = resolutions.get(did)
      const relay = statuses.get(did)
      return [did, { host: resolution.host, error: Boolean(resolution.error), resolvedAt: resolution.at,
        status: relay?.checked ? relay.value : undefined, checked: Boolean(relay?.checked),
        statusAt: relay?.checked ? relay.at : undefined }]
    }))
    snapshots.set(host, { state: 'complete', at, entries })
  }

  async function scan({ hosts, limits, members }) {
    // Hosts still missing results go first, oldest first, so none is starved.
    const rank = host => {
      const snapshot = snapshots.get(host)
      return [snapshot?.state === 'complete' ? 1 : 0, snapshot?.at ?? -Infinity]
    }
    const active = [...hosts].sort((x, y) => {
      const [a, b] = [rank(x), rank(y)]
      return a[0] - b[0] || a[1] - b[1]
    })
    await eachLimited(active, concurrency, host => scanHost(host, limits.get(host), members))
    // Current members are re-resolved too, so a move is seen even if the old host fails.
    const deadline = now() + hostMs
    await eachLimited([...members.keys()], concurrency, did => resolve(did, deadline))
    const known = new Set(members.keys())
    for (const host of active) {
      const snapshot = snapshots.get(host)
      for (const did of snapshot?.entries?.keys() ?? snapshot?.listed ?? []) known.add(did)
    }
    for (const did of resolutions.keys()) if (!known.has(did)) resolutions.delete(did)
    for (const did of statuses.keys()) if (!known.has(did)) statuses.delete(did)
    for (const host of snapshots.keys()) if (!hosts.has(host)) snapshots.delete(host)
    // Keep event times at least as long as a snapshot may be applied.
    const horizon = now() - Math.max(resolveTtlMs, statusTtlMs, touchedMs)
    for (const [did, at] of touched) if (at < horizon) touched.delete(did)
    return { partial: active.filter(host => snapshots.get(host)?.state === 'partial').length }
  }

  // Called when a relay event changes a DID's membership: cached lookups for it are
  // dropped and older snapshots no longer apply to it.
  function touch(did) {
    touched.set(did, now())
    resolutions.delete(did)
    statuses.delete(did)
  }

  return { scan, touch, snapshots, resolutions, statuses, touched, inflight: () => inflight }
}

// Network-free: decide members from the scanner's stored results.
export function applySnapshots({ hosts, retained = new Set(), limits, previous, snapshots, resolutions,
  touched = new Map(), now = Date.now(), maxAgeMs = 30 * 60_000, warn = console.warn }) {
  const next = new Map([...previous].filter(([, host]) => retained.has(host)))
  // Kept accounts never override an assignment another host confirmed.
  const keep = accounts => {
    for (const [did, host] of accounts) if (!next.has(did)) next.set(did, host)
  }
  // The newest usable evidence of where each DID lives, across every host's snapshot
  // and the live resolutions, decided before any host is processed.
  const newest = new Map()
  const consider = (did, host, at) => {
    if (!host || !Number.isFinite(at) || now - at > maxAgeMs) return
    if ((touched.get(did) ?? -Infinity) >= at) return
    if (!newest.has(did) || newest.get(did).at < at) newest.set(did, { host, at })
  }
  for (const snapshot of snapshots.values()) {
    for (const [did, entry] of snapshot.entries ?? []) consider(did, entry.host, entry.resolvedAt)
  }
  for (const [did, resolution] of resolutions) consider(did, resolution.host, resolution.at)
  const livesAt = (did, host) => !newest.has(did) || newest.get(did).host === host
  const confirmedHere = new Map()
  for (const host of hosts) {
    const oldAccounts = [...previous].filter(([, oldHost]) => oldHost === host)
    const snapshot = snapshots.get(host)
    const limit = limits.get(host)
    if (snapshot?.state !== 'complete' || now - snapshot.at > maxAgeMs ||
        !Number.isSafeInteger(limit) || snapshot.entries.size > limit) {
      keep(oldAccounts)
      continue
    }
    if (unusuallySmall(snapshot.entries.size, oldAccounts.length)) {
      keep(oldAccounts)
      warn('Membership repo list shrank, keeping previous accounts', {
        host, previous: oldAccounts.length, listed: snapshot.entries.size,
      })
      continue
    }
    // First the accounts already settled at this host: existing members the scan
    // confirms, and members whose host a newer relay event decided.
    const settled = new Set()
    for (const [did, entry] of snapshot.entries) {
      const stays = previous.get(did) === host
      if (!stays) continue
      if ((touched.get(did) ?? -Infinity) >= snapshot.at) settled.add(did)
      else if ((entry.host === host || entry.error) && livesAt(did, host)) settled.add(did)
    }
    for (const [did] of oldAccounts) {
      if (!snapshot.entries.has(did) && (touched.get(did) ?? -Infinity) >= snapshot.at) settled.add(did)
    }
    // Then new accounts and moves, only within the host's remaining room.
    let room = limit - settled.size
    for (const [did, entry] of snapshot.entries) {
      if (settled.has(did) || entry.host !== host || !livesAt(did, host)) continue
      if ((touched.get(did) ?? -Infinity) >= snapshot.at) continue
      const fresh = now - entry.resolvedAt <= maxAgeMs && now - (entry.statusAt ?? -Infinity) <= maxAgeMs
      if (!fresh || !entry.checked || !relayAdmits(entry.status)) {
        warn('Relay throttles or lacks this account, or its evidence is stale; not adding a member', { did, host })
        continue
      }
      if (room <= 0) {
        warn('Host has no room under its relay account limit, not adding a member', { did, host, limit })
        continue
      }
      room--
      settled.add(did)
    }
    for (const did of settled) confirmedHere.set(did, host)
  }
  for (const [did, host] of confirmedHere) next.set(did, host)
  // Positive evidence of a move takes precedence over keeping the old assignment.
  for (const [did, host] of next) {
    if (host === previous.get(did) && !livesAt(did, host)) next.delete(did)
  }
  return next
}

// One scan and apply, for tests and callers without a long-lived scanner.
export async function refreshMembers({ hosts, retained = new Set(), limits, previous, list = listRepos, resolveHost,
  relayStatus = async () => null, warn = console.warn, scanner }) {
  scanner ??= createHostScanner({ list, resolveHost, relayStatus, warn })
  await scanner.scan({ hosts, limits, members: previous })
  return applySnapshots({ hosts, retained, limits, previous, warn, snapshots: scanner.snapshots,
    resolutions: scanner.resolutions, touched: scanner.touched })
}

export function memberEdges(members, records) {
  const edges = []
  for (const { did, uri, json } of records) {
    if (!members.has(did)) continue
    const collection = uri.split('/')[3]
    if (!collections.includes(collection)) continue
    const record = typeof json === 'string' ? JSON.parse(json) : json
    for (const { target, reason } of relationTargets({ did, collection, record })) {
      edges.push({ uri, member: did, target, reason })
    }
  }
  return edges
}

export function nextTracking(members, edges, previous, now, graceMs) {
  const next = new Map([...members.keys()].map(did => [did, { did, role: 'member', expires: null }]))
  for (const { target } of edges) {
    if (!next.has(target)) next.set(target, { did: target, role: 'counterpart', expires: null })
  }
  for (const row of previous) {
    if (next.has(row.did) || row.role === 'member') continue
    const expires = row.expires ?? now + graceMs
    if (Number(expires) > now) next.set(row.did, { ...row, expires })
  }
  return next
}

export async function createIngestTables(db) {
  await db.schema.createTable('sunaba_member').ifNotExists()
    .addColumn('did', 'text', c => c.primaryKey()).addColumn('host', 'text', c => c.notNull()).execute()
  await db.schema.createTable('sunaba_edge').ifNotExists()
    .addColumn('uri', 'text', c => c.notNull()).addColumn('member', 'text', c => c.notNull())
    .addColumn('target', 'text', c => c.notNull()).addColumn('reason', 'text', c => c.notNull())
    .addPrimaryKeyConstraint('sunaba_edge_pk', ['uri', 'target', 'reason']).execute()
  await db.schema.createTable('sunaba_tracking').ifNotExists()
    .addColumn('did', 'text', c => c.primaryKey()).addColumn('role', 'text', c => c.notNull())
    .addColumn('expires', 'bigint').execute()
  await db.schema.createTable('sunaba_counterpart_snapshot').ifNotExists()
    .addColumn('did', 'text', c => c.primaryKey())
    .addColumn('generation', 'text', c => c.notNull())
    .addColumn('profile_done', 'boolean', c => c.notNull().defaultTo(false))
    .addColumn('posts_done', 'boolean', c => c.notNull().defaultTo(false))
    .addColumn('attempts', 'integer', c => c.notNull().defaultTo(0))
    .addColumn('retry_at', 'bigint').execute()
  await db.schema.createTable('sunaba_counterpart_blocked').ifNotExists()
    .addColumn('did', 'text', c => c.primaryKey()).execute()
  await db.schema.createTable('sunaba_jetstream_cursor').ifNotExists()
    .addColumn('stream', 'text', c => c.primaryKey()).addColumn('time_us', 'bigint', c => c.notNull()).execute()
  await db.schema.createTable('sunaba_event_version').ifNotExists()
    .addColumn('key', 'text', c => c.primaryKey()).addColumn('rev', 'text')
    .addColumn('time_us', 'bigint').execute()
  await db.schema.createTable('sunaba_inbound_record').ifNotExists()
    .addColumn('uri', 'text', c => c.primaryKey()).addColumn('did', 'text', c => c.notNull()).execute()
  await db.schema.createIndex('sunaba_inbound_record_did').ifNotExists()
    .on('sunaba_inbound_record').column('did').execute()
  await db.schema.createTable('sunaba_inbound_author').ifNotExists()
    .addColumn('did', 'text', c => c.primaryKey())
    .addColumn('account_at', 'bigint').addColumn('status', 'text')
    .addColumn('day', 'bigint').addColumn('writes', 'integer', c => c.notNull().defaultTo(0)).execute()
  await db.schema.createTable('sunaba_inbound_profile').ifNotExists()
    .addColumn('did', 'text', c => c.primaryKey())
    .addColumn('attempts', 'integer', c => c.notNull().defaultTo(0))
    .addColumn('retry_at', 'bigint').execute()
  await db.schema.createTable('sunaba_inbound_profile_version').ifNotExists()
    .addColumn('did', 'text', c => c.primaryKey()).addColumn('time_us', 'bigint', c => c.notNull()).execute()
  await createReferenceTables(db)
}

async function chunks(rows, execute) {
  for (let i = 0; i < rows.length; i += 500) await execute(rows.slice(i, i + 500))
}

export async function reconcileTracking({ db, members, tapDids, tapRequest, graceMs, stats, now = Date.now() }) {
  const rows = [...members].map(([did, host]) => ({ did, host }))
  const desired = await db.transaction().execute(async trx => {
    await trx.deleteFrom('sunaba_member').execute()
    await chunks(rows, batch => trx.insertInto('sunaba_member').values(batch).execute())
    const records = await trx.selectFrom('record').innerJoin('sunaba_member', 'sunaba_member.did', 'record.did')
      .select(['record.did', 'record.uri', 'record.json'])
      .where(eb => eb.not(eb.exists(eb.selectFrom('sunaba_reference_only').select('uri')
        .whereRef('sunaba_reference_only.uri', '=', 'record.uri'))))
      .where(eb => eb.or(collections.map(name => eb('record.uri', 'like', '%/' + name + '/%'))))
      .execute()
    const edges = memberEdges(members, records)
    const previous = await trx.selectFrom('sunaba_tracking').selectAll().execute()
    const next = nextTracking(members, edges, previous, now, graceMs)
    await trx.deleteFrom('sunaba_edge').execute()
    await chunks(edges, batch => trx.insertInto('sunaba_edge').values(batch).execute())
    const old = new Map(previous.map(row => [row.did, row]))
    const removed = previous.filter(row => !next.has(row.did)).map(row => row.did)
    const changed = [...next.values()].filter(row => {
      const prior = old.get(row.did)
      return prior?.role !== row.role || String(prior.expires) !== String(row.expires)
    })
    await chunks(removed, batch => trx.deleteFrom('sunaba_tracking').where('did', 'in', batch).execute())
    await chunks(changed, batch => trx.insertInto('sunaba_tracking').values(batch)
      .onConflict(c => c.column('did').doUpdateSet(eb => ({
        role: eb.ref('excluded.role'), expires: eb.ref('excluded.expires'),
      }))).execute())
    const invalidated = [...removed, ...changed.filter(row => row.role === 'member').map(row => row.did)]
    await chunks(invalidated, batch => trx.deleteFrom('sunaba_counterpart_snapshot')
      .where('did', 'in', batch).execute())
    const counterparts = [...next.values()].filter(row => row.role === 'counterpart')
    await chunks(counterparts, batch => trx.insertInto('sunaba_counterpart_snapshot')
      .values(batch.map(({ did }) => ({ did, generation: randomUUID(), retry_at: 0 })))
      .onConflict(c => c.column('did').doNothing()).execute())
    return next
  })
  await reconcileTap([...members.keys()], tapDids, tapRequest)
  stats.membershipReady = true
  stats.membershipError = false
  stats.members = members.size
  stats.counterparts = desired.size - members.size
}

async function reconcileTap(wanted, tapDids, tapRequest) {
  const desired = new Set(wanted)
  const actual = new Set(await tapDids())
  await chunks(wanted.filter(did => !actual.has(did)), batch => tapRequest('add', batch))
  await chunks([...actual].filter(did => !desired.has(did)), batch => tapRequest('remove', batch))
}

export function membership({ db, resolver, tapRequest, tapDids, relay, signal, stats }) {
  const intervalMs = Number(process.env.SUNABA_MEMBERSHIP_INTERVAL_SECONDS ?? 600) * 1000
  const graceMs = Number(process.env.SUNABA_RELATION_GRACE_SECONDS ?? 604800) * 1000
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 ||
      !Number.isSafeInteger(graceMs) || graceMs < 0) throw new Error('Invalid membership timing')
  const auth = basic(process.env.RELAY_ADMIN_PASSWORD)
  const inventory = async previous =>
    relayInventory(await request(relay, '/admin/pds/list', { auth }), previous)
  const relayStatus = did => request(relay,
    '/xrpc/com.atproto.sync.getRepoStatus?' + new URLSearchParams({ did }), { allow404: true })
  const resolveHost = async did => {
    const doc = await resolver.resolve(did, true)
    const endpoint = doc?.service?.find(service => service.id === '#atproto_pds' ||
      service.id === did + '#atproto_pds')?.serviceEndpoint
    if (typeof endpoint !== 'string') return
    const url = new URL(endpoint)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.host
  }
  let queue = Promise.resolve()
  function enqueue(operation) {
    const job = queue.then(() => signal.aborted ? undefined : operation())
    queue = job.catch(error => {
      stats.membershipError = true
      console.warn('Membership reconciliation failed', error.message)
    })
    return job
  }
  async function getMembers() {
    const rows = await db.selectFrom('sunaba_member').selectAll().execute()
    return new Map(rows.map(({ did, host }) => [did, host]))
  }
  const reconcile = members => reconcileTracking({ db, members, tapDids, tapRequest, graceMs, stats })
  // How long scan evidence may be applied; relay event times are kept as long.
  const maxAgeMs = Math.max(3 * intervalMs, 30 * 60_000)
  const scanner = createHostScanner({ resolveHost, relayStatus, touchedMs: maxAgeMs })
  let rescanTimer
  let scanning
  function scanOnce() {
    // The scan reads the relay and remote hosts outside the queue.
    scanning ??= (async () => {
      const members = await getMembers()
      const { active, limits } = await inventory(members)
      const { partial } = await scanner.scan({ hosts: active, limits, members })
      // Unfinished hosts are scanned again soon, so their evidence stays fresh enough.
      if (partial && !signal.aborted && !rescanTimer) {
        rescanTimer = setTimeout(() => {
          rescanTimer = undefined
          void scanOnce().then(apply).catch(error => console.warn('Membership scan failed', error.message))
        }, Math.min(intervalMs, 30_000))
      }
    })().finally(() => { scanning = undefined })
    return scanning
  }
  const apply = () => enqueue(async () => {
    const previous = await getMembers()
    const { active, retained, limits } = await inventory(previous)
    await reconcile(applySnapshots({ hosts: active, retained, limits, previous,
      snapshots: scanner.snapshots, resolutions: scanner.resolutions, touched: scanner.touched,
      maxAgeMs }))
  })
  // Startup waits briefly for the first scan, then applies what is known; a scan that
  // is still running is applied when it finishes.
  async function refresh({ waitMs = 30_000 } = {}) {
    const scan = scanOnce()
    let timer
    const finished = await Promise.race([
      scan.then(() => true, () => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), waitMs) }),
    ])
    clearTimeout(timer)
    await apply()
    if (!finished) void scan.then(apply, () => {}).catch(() => {})
  }
  async function updateFromRelay(did, deleted) {
    const members = await getMembers()
    const { active, retained, limits } = await inventory(members)
    for (const [member, host] of members) {
      if (!active.has(host) && !retained.has(host)) members.delete(member)
    }
    const host = deleted ? undefined : await resolveHost(did)
    const oldHost = members.get(did)
    if (active.has(host)) {
      // Same host: unchanged. New or moved here: limit and relay state decide.
      if (oldHost === host || (hasRoom(members, host, limits.get(host)) &&
          relayAdmits(await relayStatus(did), { requireKnown: true }))) {
        members.set(did, host)
      } else {
        console.warn('Account not admitted (host limit or relay throttling)', { did, host })
        if (oldHost && oldHost !== host) members.delete(did)
      }
    } else if (deleted || !retained.has(oldHost) || (host && host !== oldHost)) members.delete(did)
    // This event's decision outranks any scan result gathered before it.
    scanner.touch(did)
    await reconcile(members)
  }
  async function ensureTapActor(did) {
    const { role } = await db.selectFrom('sunaba_tracking').select('role')
      .where('did', '=', did).executeTakeFirst() ?? {}
    if (role === 'member') return
    await enqueue(async () => {
      // A first member commit can race the relay membership subscriber.
      const status = await request(relay, '/xrpc/com.atproto.sync.getRepoStatus?' + new URLSearchParams({ did }),
        { allow404: true })
      if (status?.did === did && status.status !== 'deleted') await updateFromRelay(did, false)
    })
  }
  let dirty = false
  let refreshPending = false
  function start() {
    const refreshTimer = setInterval(() => {
      // Scans may take longer than an interval; applying does not wait for them, so a
      // block or a relay host change takes effect on the next interval.
      if (!scanning) void scanOnce().then(apply).catch(error => console.warn('Membership scan failed', error.message))
      if (refreshPending) return
      refreshPending = true
      void apply().catch(() => {}).finally(() => { refreshPending = false })
    }, intervalMs)
    let reconcilePending = false
    const edgeTimer = setInterval(() => {
      if ((!dirty && !stats.membershipError) || reconcilePending || refreshPending) return
      dirty = false
      reconcilePending = true
      void enqueue(async () => reconcile(await getMembers()))
        .catch(() => {}).finally(() => { reconcilePending = false })
    }, 2000)
    signal.addEventListener('abort', () => {
      clearInterval(refreshTimer)
      clearInterval(edgeTimer)
      clearTimeout(rescanTimer)
    }, { once: true })
    const url = new URL('/xrpc/com.atproto.sync.subscribeRepos', relay)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    return (async () => {
      for await (const frame of websocket(url, { dataMode: 'binary', heartbeat: {}, signal,
        shouldReconnect: () => true, onReconnect: error => console.warn('Membership relay reconnect', error.message) })) {
        const [header, body] = decodeAll(frame)
        if (header?.op !== 1 || !['#account', '#identity'].includes(header.t) || !isValidDid(body?.did)) continue
        await enqueue(() => updateFromRelay(body.did, header.t === '#account' && body.status === 'deleted'))
          .catch(() => {})
      }
    })()
  }
  return { refresh, start, ensureTapActor, markDirty: () => { dirty = true }, settled: () => queue }
}
