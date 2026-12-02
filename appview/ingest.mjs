import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { Tap } from '@atproto/tap'
import { handleTapEvent } from './ingest-event.mjs'
import { healthServer } from './worker-health.mjs'

const db = new Database({ url: process.env.DATABASE_URL })
const idResolver = new IdResolver({ plcUrl: process.env.BSKY_DID_PLC_URL, fetch })
const subscription = new RepoSubscription({ service: '', db, idResolver, backgroundConcurrency: 1 })
const password = process.env.TAP_ADMIN_PASSWORD
const tap = new Tap(process.env.TAP_URL, { adminPassword: password })
let shuttingDown = false
let failed = false
const pending = new Set()

async function addRepos(dids) {
  const added = dids.filter(did => !pending.has(did))
  if (!added.length) return
  added.forEach(did => pending.add(did))
  try {
    const response = await fetch(new URL('/repos/add', tap.url), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Basic ' + Buffer.from('admin:' + password).toString('base64'),
      },
      body: JSON.stringify({ dids: added }),
      signal: AbortSignal.timeout(3000),
    })
    await response.body?.cancel()
    if (!response.ok) throw new Error('HTTP ' + response.status)
  } finally {
    added.forEach(did => pending.delete(did))
  }
}

const channel = tap.channel({
  onEvent: handleTapEvent({ db, subscription, addRepos }),
  onError(error) {
    failed = true
    console.error('Tap ingest failed before acknowledgement', error)
    void channel.destroy()
  },
})
const health = healthServer(() => !failed && !shuttingDown)
process.once('SIGTERM', () => {
  shuttingDown = true
  void channel.destroy()
})
console.log('Tap ingest starting')
try {
  await channel.start()
  if (!shuttingDown) process.exitCode = 1
} finally {
  health.close()
  await db.close()
}
