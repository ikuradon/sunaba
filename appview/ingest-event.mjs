import { setTimeout as delay } from 'node:timers/promises'
import {
  DidNotFoundError,
  DidResolver,
  ensureAtpDocument,
  PoorlyFormattedDidDocumentError,
  PoorlyFormattedDidError,
  UnsupportedDidMethodError,
  UnsupportedDidWebPathError,
} from '@atproto/identity'
import { parseCid } from '@atproto/lex-data'
import { jsonToLex } from '@atproto/lex-json'
import { LexValidationError } from '@atproto/lex-schema'
import { WriteOpAction } from '@atproto/repo'
import { AtUri, isValidDid } from '@atproto/syntax'
import { parseTapEvent } from '@atproto/tap'

function subjectDid(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('at://')) return undefined
  return uri.slice(5).split('/', 1)[0]
}

export function relationTargets({ record, collection, did }) {
  const targets = []
  const seen = new Set()
  const add = (target, reason) => {
    if (typeof target !== 'string' || target === did || !isValidDid(target)) return
    const key = target + '/' + reason
    if (!seen.has(key)) {
      seen.add(key)
      targets.push({ target, reason })
    }
  }
  if (collection === 'app.bsky.graph.follow') add(record.subject, 'follow')
  if (collection === 'app.bsky.feed.like') add(subjectDid(record.subject?.uri), 'like')
  if (collection === 'app.bsky.feed.post') {
    for (const facet of Array.isArray(record.facets) ? record.facets : []) {
      for (const feature of Array.isArray(facet?.features) ? facet.features : []) {
        if (feature?.$type === 'app.bsky.richtext.facet#mention') add(feature.did, 'mention')
      }
    }
  }
  return targets
}

export function relatedDids(event) {
  return [...new Set(relationTargets(event).map(edge => edge.target))]
}

class RejectedTapEvent extends Error {}
export function isInvalidRecordSqlState(code) {
  return typeof code === 'string' && (/^22[A-Z0-9]{3}$/.test(code) || code === '23502' || code === '23514')
}

// Upstream rejects a post edit that is late, repeated or changes more than the
// editable fields. The stored post stays as it was, so replaying cannot help.
const rejectedPostEdits = new Set(['PostEditWindowError', 'PostEditLimitError', 'InvalidPostEditError'])
export const isRejectedPostEdit = error => rejectedPostEdits.has(error?.name)

class DidRequestError extends Error {}

const webAttempts = 3
const parseAlertInterval = 20

const activeStatuses = new Set(['active', 'deactivated', 'suspended', 'takendown'])

export function handleTapFrame({ onEvent, logger = console, stats = {} }) {
  stats.parseRejected = 0
  stats.consecutiveParseRejected = 0
  return async (frame, sendAck) => {
    const raw = JSON.parse(frame)
    if (!Number.isSafeInteger(raw?.id) || raw.id < 0) {
      throw new Error('Tap frame has no usable event ID')
    }
    const ack = () => sendAck(raw.id)
    let event
    try {
      // Like @atproto/tap, do not apply the record structure limits to the
      // envelope that wraps a record.
      event = parseTapEvent(jsonToLex(raw, {
        strict: true, maxNestedLevels: Infinity, maxContainerLength: Infinity, maxObjectKeyLen: Infinity,
      }))
    } catch (error) {
      // The envelope ID is safe to acknowledge even if its body is malformed.
      const { did, collection, rkey } = raw.record ?? raw.identity ?? {}
      const uri = [did, collection, rkey].every(value => typeof value === 'string')
        ? `at://${did}/${collection}/${rkey}` : undefined
      stats.parseRejected++
      stats.consecutiveParseRejected++
      logger.warn('Tap event rejected', { id: raw.id, did, uri, reason: error.message, ...stats })
      if (stats.consecutiveParseRejected % parseAlertInterval === 0) {
        logger.error('Consecutive Tap parse rejections', { ...stats })
      }
      await ack()
      return
    }
    stats.consecutiveParseRejected = 0
    await onEvent(event, { ack })
  }
}

export class IngestDidResolver extends DidResolver {
  constructor(plcUrl, fetchDid) {
    super({
      plcUrl,
      fetch: async (input, init) => {
        let response
        try {
          response = await fetchDid(input, init)
        } catch (cause) {
          const reason = cause?.cause?.code ?? cause?.code ?? cause?.message ?? String(cause)
          throw new DidRequestError('DID document request failed (' + reason + ')', { cause })
        }
        // Upstream did:web returns null for every non-OK response.
        // Keep non-404 failures distinct from an authoritative absence.
        if (!response.ok && response.status !== 404) {
          await response.body?.cancel()
          throw new DidRequestError('DID document request failed (HTTP ' + response.status + ')')
        }
        return response
      },
    })
  }

  async resolveNoCheck(did) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await super.resolveNoCheck(did)
      } catch (cause) {
        if (cause instanceof SyntaxError || cause instanceof URIError || cause?.code === 'ERR_INVALID_URL') {
          throw new RejectedTapEvent('Invalid DID URL or document JSON: ' + cause.message, { cause })
        }
        // A body read can fail after fetch has already returned headers.
        const requestFailed = cause instanceof DidRequestError || cause instanceof TypeError ||
          cause?.name === 'AbortError' || cause?.name === 'TimeoutError'
        if (!did.startsWith('did:web:') || !requestFailed) throw cause
        if (attempt === webAttempts) {
          throw new RejectedTapEvent('did:web unresolved after ' + attempt + ' attempts: ' + cause.message, { cause })
        }
        await delay(250 * attempt)
      }
    }
  }

  async resolveAtprotoData(did, forceRefresh) {
    const doc = await this.ensureResolve(did, forceRefresh)
    try {
      return ensureAtpDocument(doc)
    } catch (cause) {
      throw new RejectedTapEvent('Invalid AT Protocol DID document: ' + cause.message, { cause })
    }
  }
}

export async function ensureIndexedActor(db, index, did, timestamp) {
  const actor = await db.selectFrom('actor').select('did').where('did', '=', did).executeTakeFirst()
  if (!actor) await index.indexHandle(did, timestamp)
  return !actor
}

export function handleTapEvent({ db, subscription, addRepos, logger = console, inlineAggregates = false, hydrateActor = false }) {
  const { indexingSvc: index, background } = subscription
  return async (event, { ack, txn }) => {
    const timestamp = new Date().toISOString()
    const uri = event.type === 'record'
      ? new AtUri(`at://${event.did}/${event.collection}/${event.rkey}`) : undefined
    const context = { id: event.id, did: event.did, uri: uri?.toString(), type: event.type }
    try {
      if (event.type === 'identity') {
        if (event.status === 'deleted') {
          await index.deleteActor(event.did)
        } else {
          if (event.status === undefined) {
            await index.indexHandle(event.did, timestamp, true)
          } else if (!activeStatuses.has(event.status) || event.isActive !== (event.status === 'active')) {
            throw new RejectedTapEvent('Unrecognized account status or active flag: ' + event.status)
          } else {
            await index.indexHandle(event.did, timestamp, true)
            await index.updateActorStatus(event.did, event.isActive, event.status)
          }
        }
      } else if (event.action === 'delete') {
        const indexer = txn && index.transact(txn).findIndexerForCollection(uri.collection)
        if (indexer) await indexer.deleteRecord(uri)
        else await index.deleteRecord(uri)
      } else {
        if (!event.record || !event.cid) throw new RejectedTapEvent('Tap write is missing CID or record')
        let cid
        try {
          cid = parseCid(event.cid)
        } catch (cause) {
          throw new RejectedTapEvent('Invalid record CID', { cause })
        }
        if (hydrateActor) {
          // Identity resolution is best-effort. A temporary PDS or DNS error
          // must not discard an otherwise valid live record.
          try {
            await ensureIndexedActor(db.db, index, event.did, timestamp)
          } catch (error) {
            logger.warn('Could not hydrate the Jetstream actor', { did: event.did, reason: error.message })
          }
        }
        const previous = await db.db.selectFrom('record').select('cid')
          .where('uri', '=', uri.toString()).executeTakeFirst()
        if (previous?.cid !== event.cid) {
          const action = previous ? WriteOpAction.Update : WriteOpAction.Create
          try {
            await index.indexRecord(uri, cid, event.record, action, timestamp,
              { disableNotifs: !event.live })
          } catch (cause) {
            // Upstream raises TypeError for unknown collections with mismatched $type.
            if (cause instanceof TypeError && cause.message === 'Record type must match its collection') {
              throw new RejectedTapEvent(cause.message, { cause })
            }
            throw cause
          }
        }
        const dids = addRepos ? relatedDids(event) : []
        if (dids.length) {
          void Promise.resolve().then(() => addRepos(dids))
            .catch(error => logger.warn('Tap repos/add failed', error.message))
        }
      }
    } catch (error) {
      // Class 22 is a data exception. A missing required field or a failed
      // CHECK is row-local. Unique/FK conflicts may clear on replay.
      const code = typeof error?.code === 'string' && error.code
      const invalidRow = isInvalidRecordSqlState(code)
      if (!(invalidRow || isRejectedPostEdit(error) ||
        error instanceof RejectedTapEvent || error instanceof LexValidationError ||
        error instanceof DidNotFoundError || error instanceof PoorlyFormattedDidDocumentError ||
        error instanceof PoorlyFormattedDidError || error instanceof UnsupportedDidMethodError ||
        error instanceof UnsupportedDidWebPathError)) throw error
      logger.warn('Tap event rejected', { ...context, reason: error.message, ...(invalidRow && { sqlState: code }) })
      await ack()
      return
    }
    if (!inlineAggregates) await background.processAll()
    await ack()
    logger.info('Tap event persisted', context)
  }
}
