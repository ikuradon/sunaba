import assert from 'node:assert/strict'
import { BsyncSubscription, Database, DataPlaneServer, ServerConfig } from '@atproto/bsky'
import { identityFetch } from './identity-fetch.mjs'

const db = new Database({ url: process.env.DATABASE_URL })
const config = ServerConfig.readEnv()
const handoff = process.env.SUNABA_DATAPLANE_HANDOFF === 'true'
if (handoff) {
  // Keep the old instance as the sole migration and Bsync worker. RPCs
  // still use the shared database, including writes such as updateSeen.
  const migrations = await db.migrator.getMigrations()
  assert(migrations.length > 0 && migrations.every(migration => migration.executedAt),
    'Dataplane handoff requires the current database schema')
} else {
  await db.migrateToLatestOrThrow()
}
const server = await DataPlaneServer.create(db, config.port, config.didPlcUrl, identityFetch)
const bsync = handoff ? undefined : new BsyncSubscription({ db, config })
bsync?.start()

process.once('SIGTERM', async () => {
  await bsync?.destroy()
  await server.destroy()
  await db.close()
})
