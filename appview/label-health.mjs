import { createRequire } from 'node:module'

// Reuse the PostgreSQL driver pinned by the AppView package.
const { Pool } = createRequire(import.meta.resolve('@atproto/bsky'))('pg')

export function labelHealthPool(connectionString) {
  const pool = new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 400,
    statement_timeout: 800,
    query_timeout: 1_000,
    idleTimeoutMillis: 10_000,
  })
  // A DB restart can close an idle client between health samples.
  pool.on('error', () => {})
  return pool
}

function nullableInteger(value) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

async function sample(read) {
  try {
    return (await read?.()) ?? {}
  } catch {
    return {}
  }
}

export function labelHealth({ readAppview, readOzone, clock = () => performance.now(), cacheMs = 30_000 }) {
  let current
  let expires = 0
  let refresh
  return () => {
    if (refresh) return refresh
    if (current && clock() < expires) return current
    refresh = Promise.all([sample(readAppview), sample(readOzone)]).then(([appview, ozone]) => {
      current = {
        ozone_latest_seq: nullableInteger(ozone.ozone_latest_seq),
        appview_latest_seq: nullableInteger(appview.seq),
        appview_last_received_at: nullableInteger(appview.last_received_at),
        listen_connected: typeof ozone.listen_connected === 'boolean' ? ozone.listen_connected : null,
      }
      expires = clock() + cacheMs
      return current
    }).finally(() => { refresh = undefined })
    return refresh
  }
}
