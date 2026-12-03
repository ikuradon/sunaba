import { access } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

export const referencePauseFile = process.env.SUNABA_REFERENCE_PAUSE_FILE || '/tmp/sunaba-reference-paused'

export async function referencesPaused() {
  try {
    await access(referencePauseFile)
    return true
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return false
  }
}

// Both T20 and T23 share this request-start budget. PLC can be the only
// destination during a failed lookup burst, so stay below 500 starts/5 min.
export function pacedFetch(fetch, interval = 1000) {
  let next = 0
  return async (url, options) => {
    const start = Math.max(next, performance.now())
    next = start + interval
    await delay(Math.max(0, start - performance.now()))
    return fetch(url, options)
  }
}
