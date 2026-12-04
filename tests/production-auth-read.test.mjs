import assert from 'node:assert/strict'
import test from 'node:test'
import { measureAuthenticatedReads } from '../appview/production-auth-read.mjs'

const origin = 'https://pds.example.test'
const samplePost = 'at://did:plc:fixture/app.bsky.feed.post/test'
const headers = { authorization: 'Bearer fixture' }
const methods = [
  'app.bsky.feed.getTimeline',
  'app.bsky.feed.getPosts',
  'app.bsky.notification.listNotifications',
]
const bodies = [{ feed: [] }, { posts: [{ uri: samplePost }] }, { notifications: [] }]

function fixture(rows, baseline) {
  const expected = rows.flatMap((samples, i) => samples.map(sample => ({ ...sample, method: methods[i], body: bodies[i] })))
  let active = false
  let clock = 0
  const invoked = []
  async function request(url, options) {
    assert.equal(active, false)
    active = true
    try {
      await Promise.resolve()
      const { method, ms, status = 200, body, error } = expected[invoked.length]
      assert.equal(new URL(url).pathname, '/xrpc/' + method)
      assert.equal(options.headers, headers)
      assert(options.signal instanceof AbortSignal)
      invoked.push(method)
      clock += ms
      if (error) throw new DOMException('fixture timeout', error)
      return Response.json(body, { status })
    } finally {
      active = false
    }
  }
  return { request, origin, headers, samplePost, baseline, now: () => clock, invoked }
}

const times = (...ms) => ms.map(time => ({ ms: time }))

test('drops each cold warmup, reads in sequence, and applies each median, floor and ceiling', async () => {
  const old = fixture([times(6_597, 629, 640, 620), times(65, 3_000, 4_000, 5_000),
    times(110, 12_000, 11_000, 13_000)])
  const baseline = await measureAuthenticatedReads(old)
  assert.deepEqual(old.invoked, methods.flatMap(method => Array(4).fill(method)))
  assert.deepEqual(baseline.map(row => row.medianMs), [629, 4_000, 12_000])
  assert.equal(baseline[0].warmup.ms, 6_597)
  assert(baseline.every(row => row.passed))

  const result = await measureAuthenticatedReads(fixture([times(6_500, 2_100, 2_200, 8_000),
    times(1_000, 6_001, 6_200, 6_300), times(200, 14_800, 14_900, 15_000)], baseline))
  assert.deepEqual(result.map(row => row.limitMs), [3_000, 6_000, 15_000])
  assert.deepEqual(result.map(row => row.medianMs), [2_200, 6_200, 14_900])
  assert.deepEqual(result.map(row => row.passed), [true, false, true])
  assert.deepEqual(result[0].samples.map(row => row.ms), [2_100, 2_200, 8_000])
})

test('keeps HTTP and timeout failures even when the remaining measured responses are quick', async () => {
  const result = await measureAuthenticatedReads(fixture([
    times(350, 220, 200, 300),
    [...times(500, 420, 350), { ms: 340, status: 503 }],
    [{ ms: 15_000, error: 'TimeoutError' }, ...times(200, 220), { ms: 15_000, error: 'TimeoutError' }],
  ]))
  assert.deepEqual(result.map(row => row.passed), [true, false, false])
  assert.equal(result[1].samples[2].status, 503)
  assert.equal(result[2].warmup.error, 'TimeoutError')
  assert.deepEqual(result[2].samples[2], { status: null, ms: 15_000, error: 'TimeoutError', passed: false })
})

test('refuses a single pre-change timing as a baseline before sending requests', async () => {
  const old = [{ method: methods[0], ms: 500, passed: true, status: 200 }]
  const config = fixture([times(1, 2, 3, 4)], old)
  await assert.rejects(measureAuthenticatedReads(config), /Missing passing baseline/)
  assert.equal(config.invoked.length, 0)
})
