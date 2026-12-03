import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'

const root = process.env.FIXTURES
const fixtures = JSON.parse(readFileSync(root + '/manifest.json', 'utf8'))

createServer((request, response) => {
  if (request.url === '/requests') return response.end(String(requests))
  requests++
  const cid = request.url.split('/').at(-1)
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
  response.writeHead(200, mode === 'chunked' ? {} : { 'Content-Length': bytes.length })
  response.end(bytes)
}).listen(3000)

let requests = 0
let recovered = false
