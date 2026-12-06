import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { connect, createServer as createTcpServer } from 'node:net'

const root = process.env.FIXTURES
const profileDelay = 60

const actors = new Set(['did:plc:abcdefghijklmnopqrstuvwx', 'did:web:known.example.test'])

createServer((request, response) => {
  const url = new URL(request.url, 'http://fixture:3000')
  if (url.pathname === '/xrpc/app.bsky.actor.getProfile') {
    const did = url.searchParams.get('actor')
    if (did === 'did:web:unavailable.example.test') return response.writeHead(500).end()
    if (!actors.has(did)) return response.writeHead(400).end()
    return setTimeout(() => response.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ did })), profileDelay)
  }
  if (request.url === '/requests') return response.end(String(requests))
  requests++
  const cid = request.url.split('/').at(-1)
  const fixtures = JSON.parse(readFileSync(root + '/manifest.json', 'utf8'))
  const fixture = fixtures[cid]
  if (!fixture) return response.writeHead(404).end()
  const { file, mode } = fixture
  const bytes = readFileSync(root + '/' + file)
  if (mode === 'partial' && !recovered) {
    recovered = true
    response.writeHead(200, { 'Content-Length': bytes.length + 1 })
    response.flushHeaders()
    response.write(bytes, () => response.destroy())
    return
  }
  if (mode === 'redirect') {
    response.writeHead(302, { Location: 'http://fixture:3000/redirect-target' }).end()
    return
  }
  if (mode === 'timeline') return setTimeout(() => response.end(bytes), 250)
  response.writeHead(200, mode === 'chunked' ? {} : { 'Content-Length': bytes.length })
  response.end(bytes)
}).listen(3000)

let requests = 0
let recovered = false

// Forward bytes unchanged so the contract also exercises NGINX's HTTP parser.
createTcpServer(client => {
  const upstream = connect(8080, 'cdn')
  client.on('error', () => upstream.destroy())
  upstream.on('error', () => client.destroy())
  client.pipe(upstream).pipe(client)
}).listen(8080)
