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

export function relatedDids(event) {
  const { record, collection, did } = event
  const targets = []
  if (collection === 'app.bsky.graph.follow') targets.push(record.subject)
  if (collection === 'app.bsky.feed.like') targets.push(subjectDid(record.subject?.uri))
  if (collection === 'app.bsky.feed.post') {
    targets.push(subjectDid(record.reply?.parent?.uri), subjectDid(record.reply?.root?.uri))
    const quote = record.embed?.record
    targets.push(subjectDid(quote?.uri ?? quote?.record?.uri))
  }
  return [...new Set(targets.filter(target => typeof target === 'string' && isValidDid(target) && target !== did))]
}

class RejectedTapEvent extends Error {}

const activeStatuses = new Set(['active', 'deactivated', 'suspended', 'takendown'])

export function handleTapFrame({ onEvent, logger = console }) {
  return async (frame, sendAck) => {
    const raw = JSON.parse(frame)
    if (!Number.isSafeInteger(raw?.id) || raw.id < 0) {
      throw new Error('Tap frame has no usable event ID')
    }
    const ack = () => sendAck(raw.id)
    let event
    try {
      event = parseTapEvent(jsonToLex(raw, { strict: true }))
    } catch (error) {
      // The envelope ID is safe to acknowledge even if its body is malformed.
      const { did, collection, rkey } = raw.record ?? raw.identity ?? {}
      const uri = [did, collection, rkey].every(value => typeof value === 'string')
        ? `at://${did}/${collection}/${rkey}` : undefined
      logger.warn('Tap event rejected', { id: raw.id, did, uri, reason: error.message })
      await ack()
      return
    }
    await onEvent(event, { ack })
  }
}

export class IngestDidResolver extends DidResolver {
  constructor(plcUrl) {
    super({
      plcUrl,
      fetch: async (input, init) => {
        const response = await fetch(input, init)
        // Upstream did:web returns null for every non-OK response.
        // Preserve 429/5xx and other failures for retry.
        if (!response.ok && response.status !== 404) {
          await response.body?.cancel()
          throw new Error('DID document request failed (HTTP ' + response.status + ')')
        }
        return response
      },
    })
  }

  async resolveNoCheck(did) {
    try {
      return await super.resolveNoCheck(did)
    } catch (cause) {
      if (cause instanceof SyntaxError || cause instanceof URIError || cause?.code === 'ERR_INVALID_URL') {
        throw new RejectedTapEvent('Invalid DID URL or document JSON: ' + cause.message, { cause })
      }
      throw cause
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

export function handleTapEvent({ db, subscription, addRepos, logger = console }) {
  const { indexingSvc: index, background } = subscription
  return async (event, { ack }) => {
    const timestamp = new Date().toISOString()
    const uri = event.type === 'record'
      ? new AtUri(`at://${event.did}/${event.collection}/${event.rkey}`) : undefined
    const context = { id: event.id, did: event.did, uri: uri?.toString(), type: event.type }
    try {
      if (event.type === 'identity') {
        if (event.status === 'deleted') {
          await index.deleteActor(event.did)
        } else {
          if (!activeStatuses.has(event.status) || event.isActive !== (event.status === 'active')) {
            throw new RejectedTapEvent('Unrecognized account status or active flag: ' + event.status)
          }
          await index.indexHandle(event.did, timestamp, true)
          await index.updateActorStatus(event.did, event.isActive, event.status)
        }
      } else if (event.action === 'delete') {
        await index.deleteRecord(uri)
      } else {
        if (!event.record || !event.cid) throw new RejectedTapEvent('Tap write is missing CID or record')
        let cid
        try {
          cid = parseCid(event.cid)
        } catch (cause) {
          throw new RejectedTapEvent('Invalid record CID', { cause })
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
        const dids = relatedDids(event)
        if (dids.length) {
          void Promise.resolve().then(() => addRepos(dids))
            .catch(error => logger.warn('Tap repos/add failed', error.message))
        }
      }
    } catch (error) {
      // Accept only explicit data errors. I/O, DB errors and unexpected
      // exceptions escape without an ack, so Tap can redeliver on reconnect.
      if (!(error instanceof RejectedTapEvent || error instanceof LexValidationError ||
        error instanceof DidNotFoundError || error instanceof PoorlyFormattedDidDocumentError ||
        error instanceof PoorlyFormattedDidError || error instanceof UnsupportedDidMethodError ||
        error instanceof UnsupportedDidWebPathError)) throw error
      logger.warn('Tap event rejected', { ...context, reason: error.message })
      await ack()
      return
    }
    await background.processAll()
    await ack()
    logger.info('Tap event persisted', context)
  }
}
