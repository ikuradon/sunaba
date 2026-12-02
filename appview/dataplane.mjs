import { BsyncSubscription, Database, DataPlaneServer, ServerConfig } from '@atproto/bsky'

const db = new Database({ url: process.env.DATABASE_URL })
const config = ServerConfig.readEnv()
await db.migrateToLatestOrThrow()
const server = await DataPlaneServer.create(db, config.port, config.didPlcUrl, fetch)
const bsync = new BsyncSubscription({ db, config })
bsync.start()

process.once('SIGTERM', async () => {
  await bsync.destroy()
  await server.destroy()
  await db.close()
})
