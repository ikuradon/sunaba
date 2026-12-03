import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Database } from '@atproto/bsky'
import { DidNotFoundError } from '@atproto/identity'
import { LexValidationError } from '@atproto/lex-schema'
import { cidForLex } from '@atproto/lex-cbor'
import { CounterpartRepoNotFound, isRepoUnavailable, fetchProfile, fetchPosts, insertMissingRecord, pdsOrigin } from './counterpart-records.mjs'
import { applySnapshot, snapshotBatch } from './counterpart-snapshot.mjs'
import { orderedIngest } from './ingest-order.mjs'
import { createIngestTables } from './membership.mjs'

const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const origin = 'https://pds.example'
const collection = 'app.bsky.actor.profile'
const value = { $type: collection, displayName: 'Example' }
const row = { uri: `at://${did}/${collection}/self`, cid: (await cidForLex(value)).toString(), value }

test('snapshot fetch uses one bounded page and distinguishes failure from missing profile', async () => {
  const profile = await fetchProfile(origin, did, (url, options) => {
    assert.equal(new URL(url).searchParams.get('rkey'), 'self')
    assert.equal(options.redirect, 'error')
    assert.equal(options.method, 'GET')
    return Response.json(row)
  })
  assert.equal(profile.cid.toString(), row.cid)
  assert.equal(await fetchProfile(origin, did, () =>
    Response.json({ error: 'RecordNotFound' }, { status: 400 })), null)
  await assert.rejects(fetchProfile(origin, did, () => Response.json({}, { status: 404 })), /HTTP 404/)
  await assert.rejects(fetchPosts(origin, did, () =>
    Response.json({ error: 'RepoNotFound' }, { status: 400 })), CounterpartRepoNotFound)
  const warnings = []
  const logger = { warn: (...args) => warnings.push(args) }
  assert.equal(await fetchProfile(origin, did, () => Response.json({
    ...row, value: { ...value, displayName: 'CID mismatch' },
  }), logger), undefined)
  assert.equal(await fetchProfile(origin, did, () => Response.json(null), logger), undefined)
  assert.equal(warnings.length, 2)
  await assert.rejects(fetchPosts(origin, did, url => {
    assert.equal(new URL(url).searchParams.get('limit'), '20')
    assert.equal(new URL(url).searchParams.get('reverse'), 'false')
    return Response.json({ records: Array(21).fill(row) })
  }), /Invalid PDS post page/)
  assert.throws(() => pdsOrigin('https://user:pass@pds.example/'))
  assert.throws(() => pdsOrigin('http://pds.example/'))
})

test('recognizes Bluesky missing repos without classifying unrelated HTTP 400 as absent', async () => {
  for (const error of ['RepoNotFound', 'RepoDeactivated', 'RepoTakendown', 'RepoSuspended', 'RepoDeleted']) {
    assert(isRepoUnavailable(403, { error }))
  }
  const body = { error: 'InvalidRequest', message: 'Could not find repo: ' + did }
  await assert.rejects(fetchPosts(origin, did, () => Response.json(body, { status: 400 })), CounterpartRepoNotFound)
  assert(!isRepoUnavailable(400, { error: 'InvalidRequest', message: 'Unsupported collection' }))
  assert(!isRepoUnavailable(503, body))
})

test('snapshot preserves existing CID and honors delete, account guard, and role generation', async () => {
  const schema = 'sunaba_snapshot_test'
  const database = new Database({ url: process.env.DATABASE_URL, schema })
  const db = database.db
  try {
    await db.schema.createSchema(schema).execute()
    await createIngestTables(db)
    await db.schema.createTable('actor').addColumn('did', 'text', c => c.primaryKey())
      .addColumn('upstreamStatus', 'text').addColumn('takedownRef', 'text').execute()
    await db.schema.createTable('record').addColumn('uri', 'text', c => c.primaryKey())
      .addColumn('cid', 'text').execute()
    await db.insertInto('sunaba_tracking').values({ did, role: 'counterpart' }).execute()
    const job = { did, generation: 'initial' }
    await db.insertInto('sunaba_counterpart_snapshot').values(job).execute()
    const record = await fetchProfile(origin, did, () => Response.json(row))
    const index = {
      indexRecord: async (uri, cid, _record, _action, _time, opts) => {
        assert.equal(opts.disableNotifs, true)
        await db.insertInto('record').values({ uri: String(uri), cid: String(cid) }).execute()
      },
    }
    const apply = () => applySnapshot(db, job, trx => insertMissingRecord(trx, index, did, record))
    await db.insertInto('record').values({ uri: row.uri, cid: 'existing' }).execute()
    assert.equal(await apply(), false)
    assert.equal((await db.selectFrom('record').select('cid').executeTakeFirst()).cid, 'existing')
    await db.deleteFrom('record').execute()
    assert.equal(await apply(), true)
    const observe = orderedIngest(db, async (event, { txn }) => {
      if (event.type === 'record') {
        await txn.db.deleteFrom('record').where('uri', '=', row.uri).execute()
      }
    }, 'jetstream', 'counterpart', database)
    await observe({ type: 'record', did, action: 'delete', rkey: 'self', collection, time_us: 20 },
      { ack: async () => {} })
    assert.equal(await apply(), false)
    await observe({ type: 'identity', did, status: 'deleted', isActive: false, time_us: 21 },
      { ack: async () => {} })
    assert.equal(await apply(), undefined)
    await observe({ type: 'identity', did, status: 'active', isActive: true, time_us: 22 },
      { ack: async () => {} })
    // A PDS can report an unavailable repo before a block event ever arrives.
    await db.insertInto('sunaba_counterpart_snapshot').values({ did, generation: 'unavailable' }).execute()
    await observe({ type: 'identity', did, status: 'active', isActive: true, time_us: 23 },
      { ack: async () => {} })
    assert.equal(await db.selectFrom('sunaba_counterpart_snapshot').select('did').executeTakeFirst(), undefined)
    await db.insertInto('sunaba_counterpart_snapshot').values({ did, generation: 'completed', posts_done: true }).execute()
    await observe({ type: 'identity', did, status: 'active', isActive: true, time_us: 24 },
      { ack: async () => {} })
    assert.equal((await db.selectFrom('sunaba_counterpart_snapshot').select('generation').executeTakeFirst()).generation,
      'completed')
    await db.deleteFrom('sunaba_counterpart_snapshot').execute()
    await db.insertInto('sunaba_counterpart_snapshot').values({ did, generation: 'restored' }).execute()
    assert.equal(await apply(), undefined)
    await db.updateTable('sunaba_tracking').set({ role: 'member' }).execute()
    assert.equal(await applySnapshot(db, { did, generation: 'restored' }, () => true), undefined)
  } finally {
    await db.schema.dropSchema(schema).ifExists().cascade().execute()
    await database.close()
  }
})

test('snapshot batch retries temporary failures and skips bad individual records', async () => {
  const schema = 'sunaba_snapshot_batch_test'
  const database = new Database({ url: process.env.DATABASE_URL, schema })
  const db = database.db
  try {
    await db.schema.createSchema(schema).execute()
    await createIngestTables(db)
    await db.schema.createTable('actor').addColumn('did', 'text', c => c.primaryKey())
      .addColumn('upstreamStatus', 'text').addColumn('takedownRef', 'text').execute()
    await db.schema.createTable('record').addColumn('uri', 'text', c => c.primaryKey())
      .addColumn('priority', 'integer').addColumn('cid', 'text').execute()
    await db.insertInto('actor').values({ did }).execute()
    await db.insertInto('sunaba_tracking').values({ did, role: 'counterpart' }).execute()
    const jobs = db.selectFrom('sunaba_counterpart_snapshot').selectAll().where('did', '=', did)
    const due = async (values = {}) => db.updateTable('sunaba_counterpart_snapshot')
      .where('did', '=', did).set({ retry_at: 0, ...values }).execute()
    const post = async rkey => {
      const value = { $type: 'app.bsky.feed.post', text: rkey }
      return { uri: `at://${did}/app.bsky.feed.post/${rkey}`, cid: (await cidForLex(value)).toString(), value }
    }
    const posts = await Promise.all(['first', 'bad-type', 'bad-db', 'last'].map(post))
    posts[1].cid = row.cid
    const warnings = []
    const stats = {}
    let didMissing = true
    let pdsStatus = 503
    const resolver = { did: { resolveAtprotoData: async () => {
      if (didMissing) throw new DidNotFoundError(did)
      return { pds: origin }
    } } }
    const batch = () => snapshotBatch({
      db, resolver, stats,
      logger: { warn: (...args) => warnings.push(args) },
      fetchRecord: url => {
        if (pdsStatus === 'repo-missing') return Response.json({ error: 'InvalidRequest', message: 'Could not find repo: ' + did }, { status: 400 })
        if (pdsStatus === 'timeout') throw new DOMException('test timeout', 'TimeoutError')
        if (pdsStatus) return Response.json({}, { status: pdsStatus })
        return Response.json(url.includes('getRecord') ? row : { records: posts })
      },
      index: { indexRecord: async (uri, cid, _value, _action, _time, options) => {
        assert.equal(options.disableNotifs, true)
        if (uri.collection === collection) throw new LexValidationError([])
        await db.insertInto('record').values({
          uri: String(uri), cid: String(cid), priority: uri.rkey === 'bad-db' ? 'invalid' : 1,
        }).execute()
      } },
    })

    const start = Date.now()
    await batch()
    const missing = await jobs.executeTakeFirstOrThrow()
    assert.equal(missing.attempts, 0)
    assert.equal(missing.retry_at, null)
    assert.equal(stats.snapshotRetrying, 0)
    assert.equal(stats.snapshotAbsent, 1)

    didMissing = false
    pdsStatus = 'repo-missing'
    await due({ attempts: 12 })
    await batch()
    const classified = await jobs.executeTakeFirstOrThrow()
    assert.equal(classified.retry_at, null)
    assert.equal(classified.attempts, 0)

    pdsStatus = 503
    await due({ attempts: 5, retry_at: null })
    await batch()
    const failed = await jobs.executeTakeFirstOrThrow()
    assert.equal(failed.attempts, 6)
    assert(Number(failed.retry_at) >= start + 320000)
    assert.equal(stats.snapshotRetrying, 1)

    await due()
    pdsStatus = 'timeout'
    await batch()
    assert.equal((await jobs.executeTakeFirstOrThrow()).attempts, 7)

    await due({ attempts: 20 })
    pdsStatus = 429
    const later = Date.now()
    await batch()
    const capped = Number((await jobs.executeTakeFirstOrThrow()).retry_at)
    assert(capped >= later + 6 * 60 * 60 * 1000)
    assert(capped <= Date.now() + 6 * 60 * 60 * 1000)

    await due()
    pdsStatus = 0
    await batch()
    const finished = await jobs.executeTakeFirstOrThrow()
    assert.equal(finished.retry_at, null)
    assert.equal(finished.attempts, 0)
    assert.equal(finished.profile_done, true)
    assert.equal(finished.posts_done, true)
    assert.equal(stats.snapshotRetrying, 0)
    assert.deepEqual(await db.selectFrom('record').select('uri').orderBy('uri').execute(),
      [posts[0], posts[3]].map(({ uri }) => ({ uri })))
    assert.equal(warnings.filter(([message]) => message === 'Counterpart record verification rejected').length, 1)
    assert.deepEqual(warnings.filter(([message]) => message === 'Counterpart record indexing rejected')
      .map(([, details]) => details.sqlState ?? details.kind), ['LexValidationError', '22P02'])
  } finally {
    await db.schema.dropSchema(schema).ifExists().cascade().execute()
    await database.close()
  }
})
