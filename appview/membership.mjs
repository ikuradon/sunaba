import { randomUUID } from 'node:crypto'
import { isValidDid } from '@atproto/syntax'
import { decodeAll } from '@atproto/lex-cbor'
import { websocket } from '@atproto/ws-client'
import { basic, request } from './local-xrpc.mjs'
import { identityFetch } from './identity-fetch.mjs'
import { createReferenceTables } from './reference-queue.mjs'
import { relationTargets } from './ingest-event.mjs'

const collections = ['app.bsky.graph.follow', 'app.bsky.feed.like', 'app.bsky.feed.post']

export function activeHosts(rows) {
  if (!Array.isArray(rows) || rows.length >= 10_000) throw new Error('Incomplete relay host list')
  return new Set(rows.filter(row => row.Registered === true && row.Blocked === false)
    .map(row => row.Host))
}

function unusuallySmall(received, previous) {
  return previous > 0 && received * 2 < previous
}

export function relayInventory(rows, previous, warn = console.warn) {
  const active = activeHosts(rows)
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
  return { active, retained }
}

function httpsHost(host) {
  const url = new URL('https://' + host)
  if (url.host !== host || url.pathname !== '/' || url.search || url.hash ||
      url.username || url.password) throw new Error('Invalid registered relay host')
  return url
}

export async function listRepos(host, fetchRepos = identityFetch) {
  const url = new URL('/xrpc/com.atproto.sync.listRepos', httpsHost(host))
  url.searchParams.set('limit', '1000')
  const dids = new Set()
  const cursors = new Set()
  do {
    const response = await fetchRepos(url.toString(), { redirect: 'error', signal: AbortSignal.timeout(10_000) })
    if (!response.ok) throw new Error('listRepos HTTP ' + response.status)
    const page = await response.json()
    for (const repo of page.repos) {
      if (isValidDid(repo.did) && repo.status !== 'deleted') dids.add(repo.did)
    }
    if (!page.cursor) break
    if (cursors.has(page.cursor)) throw new Error('Repeated repo cursor')
    cursors.add(page.cursor)
    url.searchParams.set('cursor', page.cursor)
  } while (true)
  return dids
}

export async function refreshMembers({ hosts, retained = new Set(), previous, list = listRepos, resolveHost, warn = console.warn }) {
  const resolution = new Map()
  const lookup = did => {
    if (!resolution.has(did)) resolution.set(did, Promise.resolve().then(() => resolveHost(did)))
    return resolution.get(did)
  }
  const next = new Map([...previous].filter(([, host]) => retained.has(host)))
  for (const host of hosts) {
    const oldAccounts = [...previous].filter(([, oldHost]) => oldHost === host)
    try {
      const inventory = new Set(await list(host))
      if (unusuallySmall(inventory.size, oldAccounts.length)) {
        throw new Error('repo list shrank from ' + oldAccounts.length + ' to ' + inventory.size)
      }
      const confirmed = []
      for (const did of inventory) {
        try {
          if (await lookup(did) === host) confirmed.push(did)
        } catch (error) {
          if (previous.get(did) === host) confirmed.push(did)
          warn('Membership DID lookup failed', { did, host, reason: error.message })
        }
      }
      for (const did of confirmed) next.set(did, host)
    } catch (error) {
      for (const [did] of oldAccounts) {
        if (!next.has(did)) next.set(did, host)
      }
      warn('Membership listRepos failed, keeping previous accounts', { host, reason: error.message })
    }
  }
  // Positive evidence of a move takes precedence over a failed old-host scan.
  for (const [did, host] of next) {
    if (host !== previous.get(did)) continue
    // This also removes moved accounts when the old host is unreachable.
    try {
      const current = await lookup(did)
      if (current && current !== host) next.delete(did)
    } catch { /* Failures preserve the previous account assignment. */ }
  }
  return next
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
  const refresh = () => enqueue(async () => {
    const previous = await getMembers()
    const { active, retained } = await inventory(previous)
    await reconcile(await refreshMembers({ hosts: active, retained, previous, resolveHost }))
  })
  async function updateFromRelay(did, deleted) {
    const members = await getMembers()
    const { active, retained } = await inventory(members)
    for (const [member, host] of members) {
      if (!active.has(host) && !retained.has(host)) members.delete(member)
    }
    const host = deleted ? undefined : await resolveHost(did)
    const oldHost = members.get(did)
    if (active.has(host)) members.set(did, host)
    else if (deleted || !retained.has(oldHost) || (host && host !== oldHost)) members.delete(did)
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
      if (refreshPending) return
      refreshPending = true
      void refresh().catch(() => {}).finally(() => { refreshPending = false })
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
