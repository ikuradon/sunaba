// Preserve arrival order within each DID while other DIDs can make progress.
export function tapEventQueue() {
  const tails = new Map()
  const ids = new Set()
  return async (event, work) => {
    if (ids.has(event.id)) return
    ids.add(event.id)
    const previous = tails.get(event.did)
    const job = (previous ?? Promise.resolve()).then(work)
    tails.set(event.did, job)
    try {
      return await job
    } finally {
      ids.delete(event.id)
      if (tails.get(event.did) === job) tails.delete(event.did)
    }
  }
}
