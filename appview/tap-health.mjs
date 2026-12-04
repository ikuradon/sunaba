import { performance } from 'node:perf_hooks'

export function tapHealth(tapUrl, authorization, now = () => performance.now()) {
  let refreshAt = -Infinity
  let sample

  async function count(buffer) {
    try {
      const response = await fetch(new URL('/stats/' + buffer + '-buffer', tapUrl), {
        headers: { authorization },
        redirect: 'error',
        signal: AbortSignal.timeout(2_000),
      })
      if (!response.ok) {
        await response.body?.cancel()
        return null
      }
      const value = (await response.json())?.[buffer + '_buffer']
      return Number.isSafeInteger(value) && value >= 0 ? value : null
    } catch {
      return null
    }
  }

  return function readTapHealth() {
    const time = now()
    if (time >= refreshAt) {
      refreshAt = time + 30_000
      sample = Promise.all([count('outbox'), count('resync')])
        .then(([tapOutbox, tapResync]) => ({ tapOutbox, tapResync }))
    }
    return sample
  }
}
