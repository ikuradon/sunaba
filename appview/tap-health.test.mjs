import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { tapHealth } from './tap-health.mjs'
import { healthServer } from './worker-health.mjs'

test('ingest health publishes only Tap counts and bounds lookups even on failure', async t => {
  const auth = 'Basic test-auth'
  const requests = []
  let now = 0
  let phase = 'ok'
  const tap = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization])
    if (phase === 'timeout') return
    const outbox = req.url === '/stats/outbox-buffer'
    if (phase === 'invalid' && outbox) return res.writeHead(503).end(auth)
    res.end(JSON.stringify(outbox
      ? { outbox_buffer: 42, dids: ['did:plc:ignored'] }
      : { resync_buffer: phase === 'ok' ? 0 : '5' }))
  }).listen(0, '127.0.0.1')
  t.after(() => { tap.close(); tap.closeAllConnections() })
  await once(tap, 'listening')
  const readTapHealth = tapHealth('http://127.0.0.1:' + tap.address().port, auth, () => now)
  let ready = true
  const health = healthServer(() => ready, async () => ({ ...await readTapHealth(), members: 3 }))
  t.after(() => { health.close(); health.closeAllConnections() })
  await once(health, 'listening')
  const origin = 'http://127.0.0.1:' + health.address().port
  const get = async () => {
    const response = await fetch(origin + '/health')
    return [response.status, await response.json()]
  }

  assert.equal((await fetch(origin + '/other')).status, 404)
  const expected = [200, { tapOutbox: 42, tapResync: 0, members: 3 }]
  assert.deepEqual(await Promise.all([get(), get(), get()]), [expected, expected, expected])
  assert.deepEqual(requests.sort((a, b) => a[1].localeCompare(b[1])), [
    ['GET', '/stats/outbox-buffer', auth], ['GET', '/stats/resync-buffer', auth],
  ])

  now = 29_999
  phase = 'invalid'
  assert.deepEqual(await get(), expected)
  assert.equal(requests.length, 2)
  now = 30_000
  const unavailable = { tapOutbox: null, tapResync: null, members: 3 }
  assert.deepEqual(await get(), [200, unavailable])
  ready = false
  assert.deepEqual(await get(), [503, unavailable])
  assert.equal(requests.length, 4)

  ready = true
  phase = 'timeout'
  now = 60_000
  assert.deepEqual(await get(), [200, unavailable])
  assert.equal(requests.length, 6)
})
