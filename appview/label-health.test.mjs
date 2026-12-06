import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Server } from 'node:http'
import { test } from 'node:test'
import { labelHealth } from './label-health.mjs'
import { healthServer } from './worker-health.mjs'

test('coalesces requests and refreshes both snapshots at most every 30 seconds', async () => {
  let time = 0
  let appviewReads = 0
  let ozoneReads = 0
  let seq = 24
  let listener = true
  const read = labelHealth({
    clock: () => time,
    readAppview: async () => {
      appviewReads++
      return { seq: '24', last_received_at: '1796500000' }
    },
    readOzone: async () => {
      ozoneReads++
      return { ozone_latest_seq: seq, listen_connected: listener }
    },
  })
  const first = {
    ozone_latest_seq: 24, appview_latest_seq: 24, appview_last_received_at: 1_796_500_000, listen_connected: true,
  }
  assert.deepEqual(await Promise.all([read(), read(), read()]), [first, first, first])
  seq = 25
  listener = false
  time = 29_999
  assert.deepEqual(await read(), first)
  assert.deepEqual([appviewReads, ozoneReads], [1, 1])
  time = 30_000
  assert.deepEqual(await read(), { ...first, ozone_latest_seq: 25, listen_connected: false })
  assert.deepEqual([appviewReads, ozoneReads], [2, 2])
})

test('failed reads are cached as null independently and leave /health status alone', async t => {
  let time = 0
  let connected = true
  let ozoneAvailable = false
  let appviewAvailable = true
  let ozoneReads = 0
  const stats = labelHealth({
    clock: () => time,
    readOzone: async () => {
      ozoneReads++
      if (!ozoneAvailable) throw new Error('private database address')
      return { ozone_latest_seq: '25', listen_connected: false }
    },
    readAppview: async () => {
      if (!appviewAvailable) throw new Error('private database address')
      return { seq: 24, last_received_at: 1_796_500_000 }
    },
  })
  const listen = Server.prototype.listen
  t.mock.method(Server.prototype, 'listen', function (port, host) {
    assert.equal(port, 3000)
    assert.equal(host, '127.0.0.1')
    return listen.call(this, 0, host)
  })
  const server = healthServer(() => connected, async () => ({ labels: await stats() }))
  t.after(() => server.close())
  await once(server, 'listening')
  const health = `http://127.0.0.1:${server.address().port}/health`
  let response = await fetch(health)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { labels: {
    ozone_latest_seq: null, appview_latest_seq: 24, appview_last_received_at: 1_796_500_000, listen_connected: null,
  } })
  await stats()
  assert.equal(ozoneReads, 1)
  time += 30_000
  ozoneAvailable = true
  appviewAvailable = false
  response = await fetch(health)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { labels: {
    ozone_latest_seq: 25, appview_latest_seq: null, appview_last_received_at: null, listen_connected: false,
  } })
  connected = false
  response = await fetch(health)
  assert.equal(response.status, 503)
  await response.body.cancel()
})

test('keeps an absent receipt time and an unconfigured or invalid probe null', async () => {
  const read = labelHealth({ readAppview: () => ({ seq: '9007199254740993', last_received_at: null }) })
  assert.deepEqual(await read(), {
    ozone_latest_seq: null, appview_latest_seq: null, appview_last_received_at: null, listen_connected: null,
  })
})
