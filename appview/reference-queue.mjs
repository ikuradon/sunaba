import { AtUri, isValidDid, isValidRecordKey } from '@atproto/syntax'

export const referenceQueueLimit = 2000
const perAuthorLimit = 40
const perTargetSources = 8
export const negativeTtl = 7 * 24 * 60 * 60 * 1000

export function referencedPosts(record) {
  const embed = record?.embed
  const quote = embed?.$type === 'app.bsky.embed.record' ? embed.record?.uri
    : embed?.$type === 'app.bsky.embed.recordWithMedia' ? embed.record?.record?.uri : undefined
  const uris = new Set()
  for (const value of [quote, record?.reply?.parent?.uri, record?.reply?.root?.uri]) {
    if (typeof value !== 'string' || value.length > 8192) continue
    try {
      const uri = new AtUri(value)
      if (isValidDid(uri.host) && uri.collection === 'app.bsky.feed.post' &&
          isValidRecordKey(uri.rkey) && value === `at://${uri.host}/${uri.collection}/${uri.rkey}`) uris.add(value)
    } catch { /* Ignore malformed or unsupported references. */ }
  }
  return [...uris]
}

export async function createReferenceTables(db) {
  await db.schema.createTable('sunaba_reference_source').ifNotExists()
    .addColumn('source_uri', 'text', c => c.notNull())
    .addColumn('source_cid', 'text', c => c.notNull())
    .addColumn('target_uri', 'text', c => c.notNull())
    .addPrimaryKeyConstraint('sunaba_reference_source_pk', ['target_uri', 'source_uri']).execute()
  await db.schema.createTable('sunaba_reference_job').ifNotExists()
    .addColumn('uri', 'text', c => c.primaryKey())
    .addColumn('attempts', 'integer', c => c.notNull().defaultTo(0))
    .addColumn('retry_at', 'bigint', c => c.notNull().defaultTo(0)).execute()
  await db.schema.alterTable('sunaba_reference_job')
    .addColumn('first_failure_at', 'bigint', c => c.ifNotExists()).execute()
  await db.schema.createTable('sunaba_reference_only').ifNotExists()
    .addColumn('uri', 'text', c => c.primaryKey()).execute()
  await db.schema.createTable('sunaba_reference_negative').ifNotExists()
    .addColumn('key', 'text', c => c.primaryKey())
    .addColumn('expires', 'bigint', c => c.notNull()).execute()
  await db.schema.createTable('sunaba_reference_check').ifNotExists()
    .addColumn('uri', 'text', c => c.primaryKey()).addColumn('due', 'bigint', c => c.notNull())
    .addColumn('final_due', 'bigint').execute()
  await db.schema.createIndex('sunaba_reference_negative_expires').ifNotExists()
    .on('sunaba_reference_negative').column('expires').execute()
  await db.schema.createIndex('sunaba_reference_check_due').ifNotExists()
    .on('sunaba_reference_check').column('due').execute()
  await db.schema.createTable('sunaba_reference_sweep_state').ifNotExists()
    .addColumn('id', 'text', c => c.primaryKey()).addColumn('since', 'text', c => c.notNull())
    .addColumn('until', 'text', c => c.notNull()).addColumn('cursor', 'text', c => c.notNull())
    .addColumn('queued', 'integer', c => c.notNull()).addColumn('done', 'boolean', c => c.notNull()).execute()

}

export function isCachedAbsent(db, ...keys) {
  return db.selectFrom('sunaba_reference_negative').select('key').where('key', 'in', keys)
    .where('expires', '>', Date.now()).limit(1).executeTakeFirst()
}

export function cacheAbsence(db, key) {
  const expires = Date.now() + negativeTtl
  return db.insertInto('sunaba_reference_negative').values({ key, expires })
    .onConflict(c => c.column('key').doUpdateSet({ expires })).execute()
}

const uriHost = (eb, field) => eb.fn('split_part', [eb.ref(field), eb.val('/'), eb.val(3)])
const rowCount = async query => Number((await query.select(eb => eb.fn.countAll().as('n'))
  .executeTakeFirstOrThrow()).n)

export async function enqueueReferences(db, { uri, cid, value }, primary = false, limit = Infinity) {
  const source = String(uri)
  const targets = referencedPosts(value).filter(target => target !== source)
  const result = { queued: 0, full: false }
  if (!primary && !targets.length) return result
  const stored = await db.selectFrom('record').select('cid').where('uri', '=', source).executeTakeFirst()
  if (stored?.cid !== String(cid)) return result
  if (primary) await db.deleteFrom('sunaba_reference_only').where('uri', '=', source).execute()
  if (!targets.length) return result

  // Serialize quota checks with admissions from Tap, Jetstream, and the sweep.
  await db.selectNoFrom(eb => eb.fn('pg_advisory_xact_lock', [eb.val(2523), eb.val(1)]).as('lock')).execute()
  const indexed = new Set((await db.selectFrom('record').select('uri').where('uri', 'in', targets)
    .execute()).map(row => row.uri))
  const missing = targets.filter(target => !indexed.has(target)).sort()
  const sourceDid = new AtUri(source).host
  let sourceCount = await rowCount(db.selectFrom('sunaba_reference_source as s')
    .where(eb => eb(uriHost(eb, 's.source_uri'), '=', sourceDid)))
  let pending = await rowCount(db.selectFrom('sunaba_reference_job'))
  for (const target of missing) {
    const did = new AtUri(target).host
    if (await isCachedAbsent(db, target, did)) continue
    const job = await db.selectFrom('sunaba_reference_job').select('uri').where('uri', '=', target)
      .forUpdate().executeTakeFirst()
    const link = await db.selectFrom('sunaba_reference_source').select('source_uri')
      .where('target_uri', '=', target).where('source_uri', '=', source).executeTakeFirst()
    if (!link && sourceCount >= perAuthorLimit) continue
    if (!job) {
      if (pending >= referenceQueueLimit || result.queued >= limit) { result.full = true; break }
      const authored = await rowCount(db.selectFrom('sunaba_reference_job as j')
        .where(eb => eb(uriHost(eb, 'j.uri'), '=', did)))
      if (authored >= perAuthorLimit) continue
      await db.insertInto('sunaba_reference_job').values({ uri: target }).execute()
      pending++
      result.queued++
    }
    if (!link && await rowCount(db.selectFrom('sunaba_reference_source')
      .where('target_uri', '=', target)) >= perTargetSources) continue
    await db.insertInto('sunaba_reference_source').values({
      source_uri: source, source_cid: stored.cid, target_uri: target,
    }).onConflict(c => c.columns(['target_uri', 'source_uri']).doUpdateSet({ source_cid: stored.cid })).execute()
    if (!link) sourceCount++
  }
  return result
}

export async function observePostReferences(db, event) {
  if (event.type === 'identity' && event.status === 'active' && event.isActive) {
    await db.deleteFrom('sunaba_reference_negative').where('key', '=', event.did).execute()
  }
  if (event.collection !== 'app.bsky.feed.post' || !event.record || !event.cid) return
  const admission = await enqueueReferences(db, {
    uri: `at://${event.did}/${event.collection}/${event.rkey}`, cid: event.cid, value: event.record,
  }, true)
  if (admission.full) console.warn('Referenced-record queue full')
}

export function activeReference(db, target) {
  return db.selectFrom('sunaba_reference_source as source')
    .innerJoin('record as record', join => join.onRef('record.uri', '=', 'source.source_uri')
      .onRef('record.cid', '=', 'source.source_cid'))
    .select('source.target_uri').where('source.target_uri', '=', target).limit(1).executeTakeFirst()
}
