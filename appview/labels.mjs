import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { Database } from '@atproto/bsky'
import { decodeAll } from '@atproto/lex-cbor'
import { websocket } from '@atproto/ws-client'
import { healthServer } from './worker-health.mjs'

const db = new Database({ url: process.env.DATABASE_URL })
const issuer = process.env.OZONE_DID
assert(issuer, 'OZONE_DID is required')
const url = new URL('/xrpc/com.atproto.label.subscribeLabels', process.env.OZONE_URL)
url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
const shutdown = new AbortController()
let connected = false
const health = healthServer(() => connected)
process.once('SIGTERM', () => shutdown.abort())
await db.db.schema.createTable('sunaba_label_cursor').ifNotExists()
  .addColumn('issuer', 'text', column => column.primaryKey())
  .addColumn('seq', 'bigint', column => column.notNull()).execute()

async function save({ seq, labels }) {
  assert(Number.isSafeInteger(seq) && Array.isArray(labels), 'invalid Ozone label batch')
  await db.transaction(async ({ db: tx }) => {
    await tx.insertInto('sunaba_label_cursor').values({ issuer, seq: 0 })
      .onConflict(conflict => conflict.doNothing()).execute()
    const since = await tx.selectFrom('sunaba_label_cursor').select('seq')
      .where('issuer', '=', issuer).forUpdate().executeTakeFirstOrThrow()
    if (seq <= since.seq) return
    for (const label of labels) {
      if (label.src !== issuer) continue
      const { src, uri, val, cts, exp = null, cid = '', neg = false } = label
      const key = { src, uri, val, cid }
      const current = await tx.selectFrom('label').select(['cts', 'neg'])
        .where(eb => eb.and(key)).orderBy('cts', 'desc').limit(1).executeTakeFirst()
      if (current && (Date.parse(current.cts) > Date.parse(cts) ||
        (current.cts === cts && (!neg || current.neg)))) continue
      await tx.deleteFrom('label').where(eb => eb.and(key)).execute()
      await tx.insertInto('label').values({ ...key, cts, exp, neg }).execute()
    }
    await tx.updateTable('sunaba_label_cursor').set({ seq }).where('issuer', '=', issuer).execute()
  })
  console.log('Ozone label cursor persisted', { seq })
}

try {
  while (!shutdown.signal.aborted) {
    const checkpoint = await db.db.selectFrom('sunaba_label_cursor').select('seq')
      .where('issuer', '=', issuer).executeTakeFirst()
    url.searchParams.set('cursor', String(checkpoint?.seq ?? 0))
    try {
      for await (const bytes of websocket(url.toString(), {
        dataMode: 'binary',
        signal: shutdown.signal,
        shouldReconnect: () => false,
        onConnect: () => { connected = true },
        onDisconnect: () => { connected = false },
      })) {
        const [header, body] = decodeAll(bytes)
        if (header.op === -1) throw new Error('Ozone stream: ' + body.error)
        if (header.op === 1 && header.t === '#labels') await save(body)
      }
    } catch (error) {
      if (!shutdown.signal.aborted) console.error('Ozone label stream failed', error)
    } finally {
      connected = false
    }
    await delay(1000, undefined, { signal: shutdown.signal })
      .catch(error => { if (!shutdown.signal.aborted) throw error })
  }
} finally {
  health.close()
  await db.close()
}
