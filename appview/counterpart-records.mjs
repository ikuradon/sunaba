import { DidNotFoundError } from '@atproto/identity'
import { cidForLex } from '@atproto/lex-cbor'
import { parseCid } from '@atproto/lex-data'
import { jsonToLex } from '@atproto/lex-json'
import { LexValidationError } from '@atproto/lex-schema'
import { WriteOpAction } from '@atproto/repo'
import { AtUri, isValidRecordKey } from '@atproto/syntax'
import { identityFetch } from './identity-fetch.mjs'
import { isInvalidRecordSqlState, isRejectedPostEdit } from './ingest-event.mjs'
import { lockDid } from './ingest-order.mjs'

export const profileCollection = 'app.bsky.actor.profile'
export const postCollection = 'app.bsky.feed.post'
export const profileUri = did => `at://${did}/${profileCollection}/self`

export class CounterpartRepoNotFound extends Error {}

const unavailableAccounts = new Set([
  'RepoNotFound', 'RepoDeactivated', 'RepoTakendown', 'RepoSuspended', 'RepoDeleted',
  'AccountNotFound', 'AccountDeactivated', 'AccountTakendown', 'AccountSuspended', 'AccountDeleted',
])

export const authorUnavailable = error => error instanceof DidNotFoundError || error instanceof CounterpartRepoNotFound

export function isRepoUnavailable(status, body) {
  return unavailableAccounts.has(body?.error) ||
    (status === 400 && body?.error === 'InvalidRequest' && /^Could not find repo(?:[:.!]|$)/i.test(body.message))
}

class PdsResponseError extends Error {
  constructor(method, httpStatus) {
    super('PDS ' + method + ' HTTP ' + httpStatus)
    this.httpStatus = httpStatus
  }
}

export function pdsOrigin(endpoint) {
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' ||
      url.search || url.hash) throw new Error('Invalid PDS origin')
  return url.origin
}

async function boundedJson(response) {
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > 2 * 1024 * 1024) throw new Error('PDS response exceeds size limit')
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel()
  }
  return JSON.parse(Buffer.concat(chunks))
}

async function recordRequest(origin, method, params, fetchRecord) {
  const url = new URL('/xrpc/com.atproto.repo.' + method, pdsOrigin(origin))
  url.search = new URLSearchParams(params).toString()
  const response = await fetchRecord(url.toString(), {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) {
    if ([400, 401, 403, 404, 410].includes(response.status)) {
      const error = await boundedJson(response)
      if (isRepoUnavailable(response.status, error)) throw new CounterpartRepoNotFound('PDS repo not found')
      if (error?.error === 'RecordNotFound') {
        if (method === 'getRecord') return undefined
        throw new CounterpartRepoNotFound('PDS repo records not found')
      }
    } else {
      await response.body?.cancel()
    }
    throw new PdsResponseError(method, response.status)
  }
  return boundedJson(response)
}

async function verifiedRecord(did, collection, row) {
  const uri = new AtUri(row.uri)
  if (uri.host !== did || uri.collection !== collection || !isValidRecordKey(uri.rkey) ||
      uri.toString() !== row.uri || (collection === profileCollection && uri.rkey !== 'self')) {
    throw new Error('Unexpected PDS record URI')
  }
  const value = jsonToLex(row.value, { strict: true })
  const cid = parseCid(row.cid)
  if (value?.$type !== collection || !(await cidForLex(value)).equals(cid)) {
    throw new Error('Unexpected PDS record type or CID')
  }
  return { uri, cid, value }
}

async function verifyOrSkip(did, collection, row, position, logger, expectedUri) {
  try {
    if (expectedUri && row?.uri !== expectedUri) throw new Error('Unexpected PDS record URI')
    return await verifiedRecord(did, collection, row)
  } catch (error) {
    // The response fields and validation messages can contain arbitrary PDS data.
    logger.warn('Counterpart record verification rejected', { did, collection, position, kind: error.name })
  }
}

export async function fetchReferencedPost(origin, uri, fetchRecord = identityFetch, logger = console) {
  return fetchSingleRecord(origin, uri, fetchRecord, logger)
}

export async function fetchProfile(origin, did, fetchRecord = identityFetch, logger = console) {
  return fetchSingleRecord(origin, new AtUri(profileUri(did)), fetchRecord, logger)
}

async function fetchSingleRecord(origin, uri, fetchRecord, logger) {
  const row = await recordRequest(origin, 'getRecord', {
    repo: uri.host, collection: uri.collection, rkey: uri.rkey,
  }, fetchRecord)
  if (row === undefined) return null
  return verifyOrSkip(uri.host, uri.collection, row, 1, logger, uri.toString())
}

export async function fetchPosts(origin, did, fetchRecord = identityFetch, logger = console) {
  const page = await recordRequest(origin, 'listRecords', {
    repo: did, collection: postCollection, limit: '20', reverse: 'false',
  }, fetchRecord)
  if (!Array.isArray(page?.records) || page.records.length > 20) throw new Error('Invalid PDS post page')
  const records = []
  for (const [position, row] of page.records.entries()) {
    const record = await verifyOrSkip(did, postCollection, row, position + 1, logger)
    if (record) records.push(record)
  }
  return records
}

export async function indexFetchedRecord(index, record, action = WriteOpAction.Create, logger = console) {
  const uri = record.uri.toString()
  try {
    await index.indexRecord(record.uri, record.cid, record.value, action,
      new Date().toISOString(), { disableNotifs: true })
    return true
  } catch (error) {
    const invalidRow = isInvalidRecordSqlState(error.code)
    const nestedRecord = error instanceof RangeError && error.message === 'Maximum call stack size exceeded'
    if (!(invalidRow || isRejectedPostEdit(error) || error instanceof LexValidationError || nestedRecord)) throw error
    logger.warn('Counterpart record indexing rejected', {
      uri, kind: error.name, ...(invalidRow && { sqlState: error.code }),
    })
    return false
  }
}

export async function insertMissingRecord(db, index, did, record, logger = console) {
  const uri = record.uri.toString()
  const version = await db.selectFrom('sunaba_event_version').select('key')
    .where('key', '=', [did, record.uri.collection, record.uri.rkey].join('/')).executeTakeFirst()
  const existing = await db.selectFrom('record').select('uri').where('uri', '=', uri).executeTakeFirst()
  // A version with no record can be a tombstone from before this deployment.
  if (version || existing) return false
  return indexFetchedRecord(index, record, WriteOpAction.Create, logger)
}

export function withCounterpart(db, did, apply) {
  return db.transaction().execute(async trx => {
    await lockDid(trx, did)
    const tracked = await trx.selectFrom('sunaba_tracking').selectAll()
      .where('did', '=', did).forShare().executeTakeFirst()
    if (tracked?.role === 'counterpart') return apply(trx, tracked)
  })
}

const maxBackoff = 6 * 60 * 60 * 1000
const maxExponent = Math.ceil(Math.log2(maxBackoff / 5000))

export function nextFetchRetry(error, previousAttempts, now = Date.now()) {
  const absent = authorUnavailable(error)
  const attempts = absent ? 0 : Math.min(previousAttempts + 1, maxExponent)
  return { attempts, retry_at: absent ? null : now + Math.min(maxBackoff, 5000 * 2 ** attempts) }
}

export function actorIsUnavailable(actor) {
  return actor?.upstreamStatus != null || actor?.takedownRef != null
}

export async function readActorState(db, did) {
  return db.selectFrom('actor').select(['did', 'upstreamStatus', 'takedownRef'])
    .where('did', '=', did).executeTakeFirst()
}

export async function ensureSnapshotActor(trx, did, verifiedHandle) {
  const values = { did, indexedAt: new Date().toISOString() }
  await trx.insertInto('actor').values({ ...values, handle: verifiedHandle })
    .onConflict(c => c.doNothing()).execute()
  if (verifiedHandle) await trx.insertInto('actor').values(values).onConflict(c => c.doNothing()).execute()
}
