import { AtUri, isValidDid, isValidRecordKey } from '@atproto/syntax'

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
  await db.schema.createTable('sunaba_reference_only').ifNotExists()
    .addColumn('uri', 'text', c => c.primaryKey()).execute()
}

export async function enqueueReferences(db, { uri, cid, value }, primary = false) {
  const source = String(uri)
  const targets = referencedPosts(value).filter(target => target !== source)
  if (!primary && !targets.length) return []
  const stored = await db.selectFrom('record').select('cid').where('uri', '=', source).executeTakeFirst()
  if (stored?.cid !== String(cid)) return []
  if (primary) await db.deleteFrom('sunaba_reference_only').where('uri', '=', source).execute()
  if (!targets.length) return []
  const indexed = new Set((await db.selectFrom('record').select('uri').where('uri', 'in', targets)
    .execute()).map(row => row.uri))
  const missing = targets.filter(target => !indexed.has(target)).sort()
  for (const target of missing) {
    await db.insertInto('sunaba_reference_source').values({
      source_uri: source, source_cid: stored.cid, target_uri: target,
    }).onConflict(c => c.columns(['target_uri', 'source_uri']).doUpdateSet({ source_cid: stored.cid })).execute()
    await db.insertInto('sunaba_reference_job').values({ uri: target })
      .onConflict(c => c.column('uri').doNothing()).execute()
  }
  return missing
}

export async function observePostReferences(db, event) {
  if (event.collection !== 'app.bsky.feed.post' || !event.record || !event.cid) return
  await enqueueReferences(db, {
    uri: `at://${event.did}/${event.collection}/${event.rkey}`, cid: event.cid, value: event.record,
  }, true)
}

export function activeReference(db, target) {
  return db.selectFrom('sunaba_reference_source as source')
    .innerJoin('record as record', join => join.onRef('record.uri', '=', 'source.source_uri')
      .onRef('record.cid', '=', 'source.source_cid'))
    .select('source.target_uri').where('source.target_uri', '=', target).limit(1).executeTakeFirst()
}
