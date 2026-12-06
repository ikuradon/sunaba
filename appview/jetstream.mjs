import { on, once } from 'node:events'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'
import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { handleTapEvent, IngestDidResolver } from './ingest-event.mjs'
import { orderedIngest } from './ingest-order.mjs'
import { identityFetch } from './identity-fetch.mjs'
import { observePostReferences } from './reference-queue.mjs'
import { pacedFetch, referencesPaused } from './reference-fetch-budget.mjs'
import { referenceBatch } from './referenced-records.mjs'
import { snapshotBatch } from './counterpart-snapshot.mjs'
import { healthServer } from './worker-health.mjs'
import { inboundFrameHandler, inboundHealthy, inboundStream } from './jetstream-inbound.mjs'
import { profileQueue } from './jetstream-inbound-profile.mjs'
import { inboundJetstreamOptions, counterpartCollections, jetstreamEvent, jetstreamOptions, wantedDids } from './jetstream-event.mjs'

// Reuse the transport dependency pinned by the AppView base. The public
// Jetstream rejects clients offering both zstd and permessage-deflate.
const require = createRequire(import.meta.resolve('@atproto/ws-client'))
const { WebSocket } = require('ws')
const inbound = process.argv[2] === 'inbound'
if (inbound && process.env.BSKY_DISABLE_SSRF_PROTECTION === 'true') {
  throw new Error('Inbound profile fetching requires SSRF protection')
}
const urls = inbound ? process.env.SUNABA_JETSTREAM_INBOUND_URLS : process.env.SUNABA_JETSTREAM_URLS
const endpoints = (urls ?? '').split(',').filter(Boolean).map(value => {
  const url = new URL(value)
  if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) {
    throw new Error('SUNABA_JETSTREAM_URLS must contain wss endpoints without query strings')
  }
  return url
})
const stats = { state: endpoints.length ? 'starting' : 'disabled', ...(inbound
  ? { candidates: 0, indexed: 0, deleted: 0, profiles: 0, profilePending: 0, profileFailed: 0, profileRetries: 0,
      poisoned: 0, consecutivePoisoned: 0, capped: 0, invalid: 0, frames: 0, compressedBytes: 0, startedAt: new Date().toISOString() }
  : { tracked: 0, snapshotRetrying: 0, snapshotAbsent: 0 }) }
const frames = inbound ? inboundFrameHandler(stats) : undefined
const health = healthServer(() => inbound ? inboundHealthy(stats) :
  ['disabled', 'idle', 'connected'].includes(stats.state), stats)
const shutdown = new AbortController()
process.once('SIGTERM', () => shutdown.abort())
const database = new Database({ url: process.env.DATABASE_URL })
const db = database.db
const plcUrl = process.env.BSKY_DID_PLC_URL
const limitedFetch = pacedFetch(identityFetch)
const timedFetch = async (url, init) => {
  const response = await limitedFetch(url, {
    ...init, signal: AbortSignal.any([AbortSignal.timeout(8000), ...(init?.signal ? [init.signal] : [])]),
  })
  // The upstream did:web resolver otherwise treats every HTTP error as a missing DID.
  if (!response.ok && response.status !== 404) {
    await response.body?.cancel()
    throw Object.assign(new Error('DID document HTTP ' + response.status), { httpStatus: response.status })
  }
  return response
}
const snapshotResolver = new IdResolver({ plcUrl, fetch: timedFetch, timeout: 8000 })
const idResolver = new IdResolver({ plcUrl, fetch: identityFetch })
idResolver.did = new IngestDidResolver(plcUrl, identityFetch)
const subscription = new RepoSubscription({ service: '', db: database, idResolver, backgroundConcurrency: 1 })
const inlineAggregates = process.env.SUNABA_INLINE_AGGREGATES === 'true'
const receive = orderedIngest(db, handleTapEvent({
  db: database, subscription, inlineAggregates, hydrateActor: true,
}), 'jetstream', 'counterpart', database, observePostReferences)
const collections = process.env.SUNABA_LIMIT_COUNTERPART_COLLECTIONS === 'true' ? counterpartCollections : undefined
const dictionary = endpoints.length ? await readFile(new URL('./jetstream-zstd.dict', import.meta.url)) : null
let inboundWorker
let profileTimer
let profileTask
let overflow = 0
async function currentDids() {
  const rows = await db.selectFrom('sunaba_tracking')
    .select('sunaba_tracking.did').where('role', '=', 'counterpart').orderBy('sunaba_tracking.did').execute()
  const wanted = wantedDids(rows)
  if (wanted.overflow && wanted.overflow !== overflow) console.warn('Jetstream DID limit exceeded', wanted.overflow)
  overflow = wanted.overflow
  stats.tracked = wanted.dids.length
  stats.overflow = overflow
  return wanted.dids
}

const streamName = inbound ? 'inbound' : 'counterparts'
const rewindUs = 5_000_000
async function connect(endpoint, initialDids) {
  const saved = await db.selectFrom('sunaba_jetstream_cursor').select('time_us')
    .where('stream', '=', streamName).executeTakeFirst()
  let cursor = Number(saved?.time_us ?? 0)
  let savedCursor = cursor
  let lastSave = Date.now()
  const saveCursor = async () => {
    if (cursor === savedCursor) return
    await db.insertInto('sunaba_jetstream_cursor').values({ stream: streamName, time_us: cursor })
      .onConflict(c => c.column('stream').doUpdateSet({ time_us: cursor })).execute()
    savedCursor = cursor
    lastSave = Date.now()
  }
  const url = new URL(endpoint)
  url.searchParams.set('compress', 'true')
  url.searchParams.set('requireHello', 'true')
  url.searchParams.set('cursor', String(Math.max(0, (cursor || Date.now() * 1000) - rewindUs)))
  const connection = new AbortController()
  const signal = AbortSignal.any([shutdown.signal, connection.signal])
  const socket = new WebSocket(url, {
    perMessageDeflate: false, maxPayload: 1_048_576, handshakeTimeout: 10_000,
  })
  // Pause once a small backlog accumulates while preserving WebSocket frame
  // boundaries. The events iterator rejects on socket error and stops on close.
  const messages = on(socket, 'message', {
    signal, close: ['close'], highWaterMark: 32, lowWaterMark: 8,
  })
  const disconnected = () => socket.terminate()
  signal.addEventListener('abort', disconnected, { once: true })
  if (signal.aborted) disconnected()
  let awaitingPong = false
  socket.on('pong', () => { awaitingPong = false })
  const ping = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) return
    if (awaitingPong) socket.terminate()
    else {
      awaitingPong = true
      socket.ping()
    }
  }, 20_000)
  const sendFilter = dids => new Promise((resolve, reject) => {
    socket.send(inbound ? inboundJetstreamOptions() : jetstreamOptions(dids, collections), error => error ? reject(error) : resolve())
  })
  let subscribed = initialDids.join(',')
  let refreshing = false
  let refreshTask
  const refresh = setInterval(() => {
    if (stats.state !== 'connected' || refreshing) return
    refreshing = true
    refreshTask = (async () => {
      if (inbound) {
        // Replay the five-second overlap with the refreshed membership set.
        if (await inboundWorker.refreshMembers()) connection.abort()
        return
      }
      const dids = await currentDids()
      if (!dids.length) connection.abort()
      else if (dids.join(',') !== subscribed) {
        await sendFilter(dids)
        subscribed = dids.join(',')
      }
    })().catch(error => connection.abort(error)).finally(() => { refreshing = false })
  }, 2000)
  try {
    await once(socket, 'open', { signal })
    await sendFilter(initialDids)
    if (stats.state !== 'degraded') stats.state = 'connected'
    if (inbound) stats.lastFrameAt = Date.now()
    stats.endpoint = url.host
    for await (const [data, binary] of messages) {
      let frame
      let bytes
      if (inbound) {
        stats.frames++
        stats.compressedBytes += data.length
        if (stats.frames % 256 === 1) stats.cpuMicros = process.cpuUsage()
      }
      try {
        if (!binary) throw new Error('Expected a compressed Jetstream frame')
        const body = zstdDecompressSync(data, { dictionary, maxOutputLength: 1_048_576 })
        bytes = body.length
        frame = JSON.parse(body)
      } catch (error) {
        if (!inbound) throw error
        frames.invalid()
        continue
      }
      if (!Number.isSafeInteger(frame?.time_us) || frame.time_us < 0 ||
          frame.time_us > Date.now() * 1000 + 60_000_000) {
        if (inbound) frames.invalid()
        continue
      }
      if (inbound) {
        await frames.apply(() => inboundWorker.receive(frame, bytes), frame.time_us, frame)
        stats.lastFrameAt = Date.now()
      }
      else {
        const event = jetstreamEvent(frame, collections)
        if (event) await receive(event, { ack: async () => {} })
      }
      if (frame.time_us <= cursor) continue
      cursor = frame.time_us
      if (!inbound || Date.now() - lastSave >= 1000) await saveCursor()
      stats.cursor = cursor
    }
  } finally {
    clearInterval(refresh)
    clearInterval(ping)
    signal.removeEventListener('abort', disconnected)
    // A terminated handshake can still emit an error after the iterator
    // detaches. Keep an error listener on this discarded socket.
    socket.on('error', () => {})
    await messages.return()
    socket.terminate()
    await refreshTask
    if (inbound) await saveCursor()
    if (!shutdown.signal.aborted && stats.state !== 'degraded') stats.state = 'reconnecting'
  }
}
let snapshotTask
const backfillOptions = { db, index: subscription.indexingSvc, resolver: snapshotResolver, stats, fetchRecord: limitedFetch }
const snapshotTimer = !inbound && setInterval(() => {
  if (snapshotTask || shutdown.signal.aborted) return
  snapshotTask = (async () => {
    if (endpoints.length) {
      await snapshotBatch(backfillOptions).catch(error =>
        console.warn('Counterpart snapshot batch failed', { kind: error.name, code: error.code }))
    }
    if (!shutdown.signal.aborted && !await referencesPaused()) await referenceBatch(backfillOptions)
  })().catch(error => console.warn('Referenced record batch failed', { kind: error.name, code: error.code }))
    .finally(() => { snapshotTask = undefined })
}, 2000)
try {
  if (inbound && endpoints.length) {
    inboundWorker = await inboundStream(database, subscription.indexingSvc, stats)
    const profiles = profileQueue(database, idResolver, subscription.indexingSvc, stats, shutdown.signal)
    profileTimer = setInterval(() => {
      if (profileTask || shutdown.signal.aborted) return
      profileTask = profiles().catch(error => console.warn('Inbound profile queue failed', { code: error.code }))
        .finally(() => { profileTask = undefined })
    }, 5000)
  }
  let endpoint = 0
  while (!shutdown.signal.aborted) {
    if (endpoints.length) {
      const dids = inbound ? [] : await currentDids()
      if (!inbound && !dids.length) stats.state = 'idle'
      else {
        try {
          await connect(endpoints[endpoint], dids)
        } catch (error) {
          if (!shutdown.signal.aborted && (inbound || stats.tracked)) console.warn('Jetstream reconnect', error.message)
        }
        // Resume the blocked frame from the same endpoint's history.
        if (stats.state !== 'degraded') endpoint = (endpoint + 1) % endpoints.length
      }
    }
    await delay(2000, undefined, { signal: shutdown.signal })
  }
} catch (error) {
  if (!shutdown.signal.aborted) throw error
} finally {
  clearInterval(snapshotTimer)
  clearInterval(profileTimer)
  await Promise.all([snapshotTask, profileTask])
  health.close()
  await database.close()
}
