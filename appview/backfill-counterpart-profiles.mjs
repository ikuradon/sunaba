import { Database, RepoSubscription } from '@atproto/bsky'
import { IdResolver } from '@atproto/identity'
import { fetchProfile, insertMissingRecord, pdsOrigin, withCounterpart } from './counterpart-records.mjs'
import { identityFetch } from './identity-fetch.mjs'

const timedIdentityFetch = (url, init) => identityFetch(url, {
  ...init, signal: AbortSignal.any([AbortSignal.timeout(8000), ...(init?.signal ? [init.signal] : [])]),
})
const db = new Database({ url: process.env.DATABASE_URL, poolSize: 10 })
const resolver = new IdResolver({ plcUrl: process.env.BSKY_DID_PLC_URL, fetch: timedIdentityFetch })
const { indexingSvc } = new RepoSubscription({ db, idResolver: resolver, service: '' })
const candidates = () => db.db.selectFrom('sunaba_tracking as t').select('t.did')
  .where('t.role', '=', 'counterpart').where(eb => eb.exists(
    eb.selectFrom('post').select('creator').whereRef('creator', '=', 't.did'),
  )).where(eb => eb.not(eb.exists(
    eb.selectFrom('record').select('uri').where('uri', '=',
      eb.fn('concat', [eb.cast(eb.val('at://'), 'text'), eb.ref('t.did'), eb.cast(eb.val('/app.bsky.actor.profile/self'), 'text')])),
  ))).orderBy('t.did').execute()

try {
  const pending = await candidates()
  const totals = { before: pending.length, added: 0, missing: 0, skipped: 0, failed: 0 }
  console.log(JSON.stringify({ before: totals.before }))
  if (process.argv.includes('--apply')) {
    if (process.env.BSKY_DISABLE_SSRF_PROTECTION === 'true') throw new Error('SSRF protection is required')
    if (process.env.SUNABA_INLINE_AGGREGATES !== 'true') throw new Error('Inline indexing is required')
    for (let offset = 0; offset < pending.length; offset += 4) {
      const hosts = new Map()
      await Promise.all(pending.slice(offset, offset + 4).map(async ({ did }) => {
        try {
          const { pds } = await resolver.did.resolveAtprotoData(did)
          const origin = pdsOrigin(pds)
          const job = (hosts.get(origin) ?? Promise.resolve()).then(async () => {
            const record = await fetchProfile(origin, did)
            if (record === null) return 'missing'
            if (!record) return 'skipped'
            const inserted = await withCounterpart(db.db, did, trx =>
              insertMissingRecord(trx, indexingSvc, did, record))
            return inserted ? 'added' : 'skipped'
          })
          hosts.set(origin, job.catch(() => {}))
          totals[await job]++
        } catch (error) {
          totals.failed++
          console.warn(JSON.stringify({ did, failure: error.name, code: error.code }))
        }
      }))
    }
  }
  console.log(JSON.stringify({ ...totals, after: (await candidates()).length }))
  if (totals.failed) process.exitCode = 1
} finally {
  await db.close()
}
