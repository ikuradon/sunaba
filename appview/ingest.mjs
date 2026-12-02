import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { formatAdminAuthHeader } from '@atproto/tap'
import { websocket } from '@atproto/ws-client'
import { handleTapEvent, handleTapFrame, IngestDidResolver } from './ingest-event.mjs'
import { identityFetch } from './identity-fetch.mjs'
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
const pending = new Set()

async function addRepos(dids) {
  const added = dids.filter(did => !pending.has(did))
  if (!added.length) return
  added.forEach(did => pending.add(did))
  try {
    const response = await fetch(new URL('/repos/add', tapUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization,
      },
      body: JSON.stringify({ dids: added }),
      signal: AbortSignal.timeout(3000),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error('HTTP ' + response.status)
  } finally {
    added.forEach(did => pending.delete(did))
  }
}

const stats = {}
const receive = handleTapFrame({ onEvent: handleTapEvent({ db, subscription, addRepos }), stats })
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
const health = healthServer(() => Boolean(sender) && !shutdown.signal.aborted, stats)
process.once('SIGTERM', () => shutdown.abort())
console.log('Tap ingest starting')
try {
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
  health.close()
  await db.close()
}
