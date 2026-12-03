import { isValidDid, isValidNsid, isValidRecordKey } from '@atproto/syntax'
import { jsonToLex } from '@atproto/lex-json'

const accountStatuses = new Set(['active', 'deactivated', 'deleted', 'suspended', 'takendown'])
export const counterpartCollections = ['app.bsky.actor.profile', 'app.bsky.feed.post', 'app.bsky.feed.repost']
export const inboundCollections = ['app.bsky.feed.post', 'app.bsky.feed.like', 'app.bsky.feed.repost', 'app.bsky.graph.follow']

export function jetstreamEvent(frame, collections) {
  const { did, time_us, kind, commit, account } = frame
  if (typeof did !== 'string' || !isValidDid(did) || !Number.isSafeInteger(time_us) || time_us < 0) return
  const base = { did, time_us, id: time_us }
  if (kind === 'identity') return { ...base, type: 'identity' }
  if (kind === 'account' && typeof account?.active === 'boolean') {
    const status = account.active ? 'active' : account.status ?? 'deactivated'
    if (!accountStatuses.has(status) || account.active !== (status === 'active')) return
    return { ...base, type: 'identity', isActive: account.active, status }
  }
  if (kind !== 'commit' || !commit ||
      !['create', 'update', 'delete'].includes(commit.operation) ||
      typeof commit.collection !== 'string' || !isValidNsid(commit.collection) ||
      (collections && !collections.includes(commit.collection)) ||
      typeof commit.rkey !== 'string' || !isValidRecordKey(commit.rkey)) return
  const record = {
    ...base, type: 'record', live: true, action: commit.operation,
    collection: commit.collection, rkey: commit.rkey, rev: commit.rev,
  }
  if (commit.operation === 'delete') return record
  if (typeof commit.cid !== 'string' || !commit.record || typeof commit.record !== 'object') return
  try {
    return { ...record, cid: commit.cid, record: jsonToLex(commit.record, { strict: true }) }
  } catch {
    return undefined
  }
}

export function wantedDids(rows, limit = 10_000) {
  return { dids: rows.slice(0, limit).map(row => row.did), overflow: Math.max(0, rows.length - limit) }
}

export function jetstreamOptions(dids, collections) {
  if (!dids.length) throw new Error('Refusing an unfiltered Jetstream subscription')
  return JSON.stringify({
    type: 'options_update', payload: { wantedDids: dids, wantedCollections: collections, maxMessageSizeBytes: 1_048_576 },
  })
}

export function inboundJetstreamOptions() {
  return JSON.stringify({
    type: 'options_update',
    payload: { wantedCollections: inboundCollections, maxMessageSizeBytes: 1_048_576 },
  })
}
