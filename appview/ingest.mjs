import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { formatAdminAuthHeader } from '@atproto/tap'
import { websocket } from '@atproto/ws-client'
import { handleTapEvent, handleTapFrame, IngestDidResolver } from './ingest-event.mjs'
import { identityFetch } from './identity-fetch.mjs'
import { createIngestTables, membership, reconcileCounterparts } from './membership.mjs'
import { orderedIngest } from './ingest-order.mjs'
import { tapEventQueue } from './ingest-queue.mjs'
import { healthServer } from './worker-health.mjs'

const scope = process.env.SUNABA_TAP_SCOPE
if (scope && !['member', 'counterpart'].includes(scope)) throw new Error('Invalid SUNABA_TAP_SCOPE')
const db = new Database({ url: process.env.DATABASE_URL, ...(scope && { poolSize: 12 }) })
const plcUrl = process.env.BSKY_DID_PLC_URL
if (!plcUrl) throw new Error('BSKY_DID_PLC_URL is required')
const idResolver = new IdResolver({ plcUrl, fetch: identityFetch })
idResolver.did = new IngestDidResolver(plcUrl, identityFetch)
const subscription = new RepoSubscription({ service: '', db, idResolver, backgroundConcurrency: 1 })
const authorization = formatAdminAuthHeader(process.env.TAP_ADMIN_PASSWORD)
const tapUrl = process.env.TAP_URL
const shutdown = new AbortController()


async function tapRequest(operation, dids) {
  const response = await fetch(new URL('/repos/' + operation, tapUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify({ dids }),
    signal: AbortSignal.timeout(15_000),
  })
  await response.body?.cancel()
  if (!response.ok) throw new Error('Tap repos/' + operation + ' HTTP ' + response.status)
}

const stats = {}
const relay = process.env.SUNABA_RELAY_ADMIN_URL
const tapDatabase = (relay || scope) && new Database({ url: process.env.SUNABA_TAP_DATABASE_URL, poolSize: 2 })
const tapDids = async () => (await tapDatabase.db.selectFrom('repos').select('did').execute()).map(row => row.did)
const members = relay && membership({ db: db.db, resolver: idResolver.did,
  tapRequest, tapDids, scope, relay, signal: shutdown.signal, stats })
const index = handleTapEvent({ db, subscription,
  inlineAggregates: Boolean(scope) && process.env.SUNABA_INLINE_AGGREGATES === 'true',
  addRepos: members || scope ? undefined : dids => tapRequest('add', dids) })
const ingest = members || scope ? orderedIngest(db.db, index, 'tap', scope) : index
const schedule = tapEventQueue()
const receive = handleTapFrame({
  onEvent: (event, options) => schedule(event, async () => {
    if (scope === 'counterpart' && event.live) return options.ack()
    // The Tap channel can see a first commit before the membership subscriber
    // receives that account's identity event.
    if (members) await members.ensureTapActor(event.did)
    const role = await ingest(event, options)
    if (members && role === 'member' && (event.type === 'identity' ||
        ['app.bsky.graph.follow', 'app.bsky.feed.like', 'app.bsky.feed.post'].includes(event.collection))) {
      members.markDirty()
    }
  }),
  stats,
})
const wsUrl = new URL('/channel', tapUrl)
wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
let sender
const stream = websocket(wsUrl.toString(), {
  dataMode: 'text',
  headers: { authorization },
  heartbeat: {},
  signal: shutdown.signal,
  shouldReconnect: () => false,
  onConnect: connected => { sender = connected },
  onDisconnect: () => { sender = undefined },
})
const health = healthServer(() => Boolean(sender) && (!members || stats.membershipReady) &&
  (scope !== 'counterpart' || stats.counterpartsReady) && !shutdown.signal.aborted, stats)
process.once('SIGTERM', () => shutdown.abort())
console.log('Tap ingest starting')
let relayStream
let counterpartTimer
let counterpartTask
const inflight = new Set()
try {
  if (members) {
    await createIngestTables(db.db)
    await members.refresh()
    relayStream = members.start().catch(error => {
      if (!shutdown.signal.aborted) {
        console.error('Membership relay stream ended', error)
        process.exitCode = 1
        shutdown.abort()
      }
    })
  }
  if (scope === 'counterpart') {
    // The member worker creates the shared tables and publishes desired DIDs.
    // Reconcile slow registrations independently of its live events.
    const refresh = () => {
      if (counterpartTask) return
      counterpartTask = reconcileCounterparts(db.db, tapDids, tapRequest)
        .then(count => {
          stats.counterparts = count
          stats.counterpartsReady = true
          stats.counterpartsError = false
        }).catch(error => {
          stats.counterpartsError = true
          console.warn('Counterpart Tap reconciliation failed', error.message)
        }).finally(() => { counterpartTask = undefined })
    }
    counterpartTimer = setInterval(refresh, 2000)
    refresh()
  }
  const concurrency = scope ? 4 : 1
  for await (const frame of stream) {
    if (shutdown.signal.aborted) break
    const job = receive(frame, id => {
      if (!sender) throw new Error('Tap disconnected before acknowledgement')
      return sender.send(JSON.stringify({ type: 'ack', id }))
    }).catch(error => {
      if (!shutdown.signal.aborted) {
        console.error('Tap ingest failed before acknowledgement', error)
        process.exitCode = 1
        shutdown.abort()
      }
    }).finally(() => inflight.delete(job))
    inflight.add(job)
    if (inflight.size >= concurrency) await Promise.race(inflight)
  }
  if (!shutdown.signal.aborted) process.exitCode = 1
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error('Tap ingest failed before acknowledgement', error)
    process.exitCode = 1
  }
} finally {
  shutdown.abort()
  clearInterval(counterpartTimer)
  await counterpartTask
  await Promise.all(inflight)
  await relayStream
  await members?.settled()
  health.close()
  await tapDatabase?.close?.()
  await db.close()
}
