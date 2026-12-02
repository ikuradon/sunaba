import { parseCid } from '@atproto/lex-data'
import { WriteOpAction } from '@atproto/repo'
import { AtUri, isValidDid } from '@atproto/syntax'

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

export function handleTapEvent({ db, subscription, addRepos, logger = console }) {
  const { indexingSvc: index, background } = subscription
  return async (event, { ack }) => {
    const timestamp = new Date().toISOString()
    if (event.type === 'identity') {
      if (event.status === 'deleted') {
        await index.deleteActor(event.did)
      } else {
        await index.indexHandle(event.did, timestamp, true)
        await index.updateActorStatus(event.did, event.isActive, event.status)
      }
    } else {
      const uri = new AtUri(`at://${event.did}/${event.collection}/${event.rkey}`)
      if (event.action === 'delete') {
        await index.deleteRecord(uri)
      } else {
        if (!event.record || !event.cid) throw new Error('Tap write is missing CID or record')
        const previous = await db.db.selectFrom('record').select('cid')
          .where('uri', '=', uri.toString()).executeTakeFirst()
        if (previous?.cid !== event.cid) {
          const action = previous ? WriteOpAction.Update : WriteOpAction.Create
          await index.indexRecord(uri, parseCid(event.cid), event.record, action, timestamp,
            { disableNotifs: !event.live })
        }
        const dids = relatedDids(event)
        if (dids.length) {
          void Promise.resolve().then(() => addRepos(dids))
            .catch(error => logger.warn('Tap repos/add failed', error.message))
        }
      }
    }
    await background.processAll()
    await ack()
    logger.info('Tap event persisted', { id: event.id, did: event.did, type: event.type })
  }
}
