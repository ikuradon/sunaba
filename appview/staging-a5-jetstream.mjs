import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { zstdCompressSync } from 'node:zlib'
import { decodeAll } from '@atproto/lex-cbor'
import { websocket } from '@atproto/ws-client'
import { inboundCollections } from './jetstream-event.mjs'
import { xrpc } from './local-xrpc.mjs'

const { WebSocketServer } = createRequire(import.meta.resolve('@atproto/ws-client'))('ws')
const dictionary = readFileSync(new URL('./jetstream-zstd.dict', import.meta.url))
const filters = new Map()
const buffered = []
let lastTimeUs = 0
let lastUri
function frame(data) {
  return zstdCompressSync(Buffer.from(JSON.stringify(data)), { dictionary })
}
const server = createServer((req, res) => {
  if (req.url !== '/state') return res.writeHead(404).end()
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ wantedDids: [...filters.values()].flatMap(filter => [...(filter.dids ?? [])]),
    inbound: [...filters.values()].filter(filter => !filter.dids).length, buffered: buffered.length, lastUri, lastTimeUs }))
})
function matches(filter, event) {
  return (!filter.dids || filter.dids.has(event.did)) &&
    (!filter.collections || event.kind !== 'commit' || filter.collections.has(event.commit.collection))
}
const wss = new WebSocketServer({ server, path: '/subscribe', maxPayload: 1_048_576, perMessageDeflate: false })
wss.on('connection', (socket, req) => {
  const url = new URL(req.url, 'http://a5-jetstream')
  if (url.searchParams.get('compress') !== 'true' || url.searchParams.get('requireHello') !== 'true') {
    return socket.close(1008, 'zstd and explicit filter required')
  }
  socket.on('error', () => {})
  socket.once('close', () => filters.delete(socket))
  socket.on('message', data => {
    try {
      const message = JSON.parse(data)
      const { wantedDids, wantedCollections } = message.payload ?? {}
      assert(message.type === 'options_update')
      if (wantedDids === undefined) assert.deepEqual(wantedCollections, inboundCollections)
      else assert(Array.isArray(wantedDids) && wantedDids.length > 0)
      const first = !filters.has(socket)
      const filter = { dids: wantedDids && new Set(wantedDids), collections: wantedCollections && new Set(wantedCollections) }
      filters.set(socket, filter)
      if (first) {
        const cursor = Number(url.searchParams.get('cursor') ?? Infinity)
        for (const event of buffered) {
          if (event.time_us >= cursor && matches(filter, event)) socket.send(frame(event))
        }
      }
    } catch {
      socket.close(1008, 'invalid filter')
    }
  })
})
server.listen(3000)
function emit(event) {
  const time_us = lastTimeUs = Math.max(Date.now() * 1000, lastTimeUs + 1)
  const data = { ...event, time_us }
  buffered.push(data)
  if (buffered.length > 2000) buffered.shift()
  for (const [socket, filter] of filters) {
    if (matches(filter, data)) socket.send(frame(data))
  }
}

let cursor
const pds = 'http://a5-pds:3000'
for await (const bytes of websocket(() => {
  const url = new URL('ws://a5-pds:3000/xrpc/com.atproto.sync.subscribeRepos')
  if (cursor !== undefined) url.searchParams.set('cursor', cursor)
  return url
}, { dataMode: 'binary', heartbeat: {}, shouldReconnect: () => true })) {
  const [header, body] = decodeAll(bytes)
  if (header.op !== 1) continue
  if (header.t === '#commit') {
    for (const op of body.ops) {
      const [collection, rkey] = op.path.split('/')
      const commit = { collection, rkey, operation: op.action, rev: body.rev }
      if (op.action !== 'delete') {
        const record = await xrpc(pds, 'com.atproto.repo.getRecord', { repo: body.repo, collection, rkey,
          cid: String(op.cid) }, { allow404: true }).catch(error => {
          // The repository may have deleted the record before this fixture
          // can fetch it. Its separate delete event still gets forwarded.
          if (error.code !== 'RecordNotFound') throw error
        })
        if (!record || record.cid !== String(op.cid)) continue
        commit.cid = record.cid
        commit.record = record.value
      }
      lastUri = `at://${body.repo}/${collection}/${rkey}`
      emit({ did: body.repo, kind: 'commit', commit })
    }
  } else if (header.t === '#identity') {
    emit({ did: body.did, kind: 'identity' })
  } else if (header.t === '#account') {
    emit({ did: body.did, kind: 'account', account: { active: body.active, status: body.status } })
  }
  cursor = body.seq ?? cursor
}
