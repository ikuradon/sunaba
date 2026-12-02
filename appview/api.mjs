import assert from 'node:assert/strict'
import { BskyAppView, ServerConfig } from '@atproto/bsky'
import { Secp256k1Keypair } from '@atproto/crypto'

const config = ServerConfig.readEnv()
const signingKeyHex = process.env.BSKY_SERVICE_SIGNING_KEY
assert(signingKeyHex, 'BSKY_SERVICE_SIGNING_KEY is required')
const signingKey = await Secp256k1Keypair.import(signingKeyHex)
const appview = BskyAppView.create({ config, signingKey })

// The ordinary upstream setting supplies defaults. Filter explicit requests too.
const reqLabelers = appview.ctx.reqLabelers.bind(appview.ctx)
const allowed = new Set(config.labelsFromIssuerDids)
appview.ctx.reqLabelers = (request) => {
  const { dids, redact } = reqLabelers(request)
  return {
    dids: dids.filter(did => allowed.has(did)),
    redact: new Set([...redact].filter(did => allowed.has(did))),
  }
}

await appview.start()
process.once('SIGTERM', () => appview.destroy())
