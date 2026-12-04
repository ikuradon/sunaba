import assert from 'node:assert/strict'

const timeoutMs = 15_000
const sampleCount = 3

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

export async function measureAuthenticatedReads({ origin, headers, samplePost, baseline,
  request = fetch, now = () => performance.now() }) {
  const checks = [
    ['app.bsky.feed.getTimeline', { limit: 30 }, 'feed'],
    ['app.bsky.feed.getPosts', { uris: samplePost }, 'posts'],
    ['app.bsky.notification.listNotifications', { limit: 5 }, 'notifications'],
  ]
  const previous = new Map(baseline ? baseline.map(row => [row.method, row]) : [])
  if (baseline) {
    for (const [method] of checks) {
      const old = previous.get(method)
      assert(old?.passed && old.samples?.length >= sampleCount &&
        old.samples.every(sample => sample.passed && sample.status === 200 &&
          Number.isFinite(sample.ms) && sample.ms >= 0 && sample.ms <= timeoutMs),
      'Missing passing baseline for ' + method)
    }
  }

  const measured = []
  for (const [method, params, key] of checks) {
    const url = origin + '/xrpc/' + method + '?' + new URLSearchParams(params)
    async function sample() {
      const start = now()
      const elapsed = () => Math.round((now() - start) * 1_000) / 1_000
      let status = null
      try {
        const response = await request(url, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
        status = response.status
        const payload = await response.json()
        const ms = elapsed()
        const matches = Array.isArray(payload[key]) &&
          (key !== 'posts' || payload.posts.some(post => post.uri === samplePost))
        return { status, ms, passed: status === 200 && matches && ms <= timeoutMs }
      } catch (error) {
        return { status, ms: elapsed(), error: error.name, passed: false }
      }
    }

    const warmup = await sample()
    const samples = []
    for (let i = 0; i < sampleCount; i++) samples.push(await sample())

    const baselineMedianMs = baseline ? median(previous.get(method).samples.map(row => row.ms)) : null
    const limitMs = baseline ? Math.min(timeoutMs, Math.max(baselineMedianMs * 1.5, 3_000)) : timeoutMs
    const medianMs = median(samples.map(row => row.ms))
    measured.push({ method, warmup, samples, medianMs, baselineMedianMs, limitMs,
      passed: samples.every(row => row.passed) && medianMs <= limitMs })
  }
  return measured
}
