import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { formatAdminAuthHeader } from '@atproto/tap'
import { websocket } from '@atproto/ws-client'
import { handleTapEvent, handleTapFrame, IngestDidResolver } from './ingest-event.mjs'
import { identityFetch } from './identity-fetch.mjs'
import { createIngestTables, membership } from './membership.mjs'
import { orderedIngest } from './ingest-order.mjs'
import { healthServer } from './worker-health.mjs'

const db = new Database({ url: process.env.DATABASE_URL })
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
const tapDatabase = relay && new Database({ url: process.env.SUNABA_TAP_DATABASE_URL, poolSize: 2 })
const tapDids = async () => (await tapDatabase.db.selectFrom('repos').select('did').execute()).map(row => row.did)
const members = relay && membership({ db: db.db, resolver: idResolver.did,
  tapRequest, tapDids, relay, signal: shutdown.signal, stats })
const index = handleTapEvent({ db, subscription, addRepos: members ? undefined : dids => tapRequest('add', dids) })
const ingest = members ? orderedIngest(db.db, index, 'tap') : index
const receive = handleTapFrame({
  onEvent: async (event, options) => {
    // The Tap channel can see a first commit before the membership subscriber
    // receives that account's identity event.
    if (members) await members.ensureTapActor(event.did)
    const role = await ingest(event, options)
    if (members && role === 'member' && (event.type === 'identity' ||
        ['app.bsky.graph.follow', 'app.bsky.feed.like', 'app.bsky.feed.post'].includes(event.collection))) {
      members.markDirty()
    }
  },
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
const health = healthServer(() => Boolean(sender) && (!members || stats.membershipReady) && !shutdown.signal.aborted, stats)
process.once('SIGTERM', () => shutdown.abort())
console.log('Tap ingest starting')
let relayStream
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
  for await (const frame of stream) {
    await receive(frame, id => {
      if (!sender) throw new Error('Tap disconnected before acknowledgement')
      return sender.send(JSON.stringify({ type: 'ack', id }))
    })
  }
  if (!shutdown.signal.aborted) process.exitCode = 1
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error('Tap ingest failed before acknowledgement', error)
    process.exitCode = 1
  }
} finally {
  shutdown.abort()
  await relayStream
  await members?.settled()
  health.close()
  await tapDatabase?.close?.()
  await db.close()
}
