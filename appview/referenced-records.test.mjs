import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Database } from '@atproto/bsky'
import { cidForLex } from '@atproto/lex-cbor'
import { createIngestTables, memberEdges } from './membership.mjs'
import { cacheAbsence, enqueueReferences, observePostReferences, referencedPosts } from './reference-queue.mjs'
import { referenceBatch } from './referenced-records.mjs'
import { orderedIngest } from './ingest-order.mjs'

const member = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const author = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const post = (did, rkey) => `at://${did}/app.bsky.feed.post/${rkey}`
const profile = `at://${author}/app.bsky.actor.profile/self`
const quoted = post(author, 'quote')
const nested = post('did:plc:cccccccccccccccccccccccc', 'nested')
const replyRoot = post(author, 'root')
const replyParent = post(author, 'parent')
const quote = uri => ({ $type: 'app.bsky.embed.record', record: { uri } })
const source = post(member, 'source')

test('extracts direct quote, media quote, parent and root without adding membership edges', () => {
  const value = { embed: { $type: 'app.bsky.embed.recordWithMedia', record: quote(quoted) },
    reply: { root: { uri: replyRoot }, parent: { uri: replyParent } } }
  assert.deepEqual(referencedPosts(value), [quoted, replyParent, replyRoot])
  assert.deepEqual(referencedPosts({ embed: quote(quoted), reply: {
    parent: { uri: quoted }, root: { uri: 'at://b.example/app.bsky.feed.post/not-did' },
  } }), [quoted])
  assert.deepEqual(referencedPosts({ embed: quote(quoted + '?wrong=1'), reply: {
    parent: { uri: profile }, root: { uri: quoted + '/invalid' },
  } }), [])
  assert.deepEqual(memberEdges(new Map([[member, 'pds.example']]), [{ uri: source, did: member, json: value }]), [])
})

test('reference queue only indexes direct records, honors live tombstones, and retries profile independently', async () => {
  const schema = 'sunaba_referenced_test'
  const database = new Database({ url: process.env.DATABASE_URL, schema })
  const db = database.db
  try {
    await db.schema.createSchema(schema).execute()
    await createIngestTables(db)
    await db.schema.createTable('actor').addColumn('did', 'text', c => c.primaryKey())
      .addColumn('upstreamStatus', 'text').addColumn('takedownRef', 'text')
      .addColumn('handle', 'text').addColumn('indexedAt', 'text').execute()
    await db.schema.createTable('record').addColumn('uri', 'text', c => c.primaryKey())
      .addColumn('cid', 'text').execute()
    await db.insertInto('sunaba_tracking').values({ did: member, role: 'member' }).execute()
    const records = new Map()
    for (const [uri, value] of [
      [quoted, { $type: 'app.bsky.feed.post', createdAt: new Date().toISOString(), embed: quote(nested) }],
      [replyRoot, { $type: 'app.bsky.feed.post', text: 'live delete' }],
      [profile, { $type: 'app.bsky.actor.profile', displayName: 'External' }],
    ]) records.set(uri, { uri, value, cid: String(await cidForLex(value)) })
    const value = { embed: quote(quoted), reply: { root: { uri: replyRoot } } }
    const write = orderedIngest(db, async () => {
      await db.insertInto('record').values({ uri: source, cid: 'source-cid' }).execute()
    }, 'tap', 'member', undefined, observePostReferences)
    await write({ did: member, collection: 'app.bsky.feed.post', type: 'record',
      rkey: 'source', cid: 'source-cid', record: value }, { ack: async () => {} })
    await enqueueReferences(db, { uri: source, cid: 'source-cid', value })
    assert.equal((await db.selectFrom('sunaba_reference_job').select('uri').execute()).length, 2)

    const calls = []
    let profileFailure = true
    let postMissing = false
    const options = {
      db, stats: {}, logger: { warn() {} },
      resolver: {
        did: { resolveAtprotoData: async () => ({ pds: 'https://pds.example', handle: 'a.example' }) },
        handle: { resolve: async () => author },
      },
      fetchRecord: async request => {
        const { pathname, searchParams } = new URL(request)
        assert.equal(pathname, '/xrpc/com.atproto.repo.getRecord')
        const target = `at://${searchParams.get('repo')}/${searchParams.get('collection')}/${searchParams.get('rkey')}`
        calls.push(target)
        if (target === replyRoot) {
          // A live delete arrives after the HTTP request started.
          await db.insertInto('sunaba_event_version').values({ key: target.slice(5), time_us: 1 }).execute()
        }
        if (target === profile && profileFailure) return Response.json({}, { status: 503 })
        if (postMissing && target === quoted) return Response.json({ error: 'RecordNotFound' }, { status: 400 })
        return Response.json(records.get(target))
      },
      index: { indexRecord: async (uri, cid, _value, action, _time, options) => {
        assert.equal(options.disableNotifs, true)
        await db.insertInto('record').values({ uri: String(uri), cid: String(cid) })
          .onConflict(c => c.column('uri').doUpdateSet({ cid: String(cid) })).execute()
        if (action === 'update') assert.equal(String(uri), quoted)
      }, deleteRecord: async uri => db.deleteFrom('record').where('uri', '=', String(uri)).execute() },
    }
    await referenceBatch(options)
    assert.deepEqual((await db.selectFrom('record').select('uri').orderBy('uri').execute()).map(row => row.uri),
      [source, quoted])
    assert.deepEqual(await db.selectFrom('sunaba_reference_only').selectAll().execute(), [{ uri: quoted }])
    const waiting = await db.selectFrom('sunaba_reference_job').selectAll().execute()
    assert.equal(waiting.length, 1)
    assert.equal(waiting[0].uri, quoted)
    assert.equal(waiting[0].attempts, 1)
    assert(Number(waiting[0].retry_at) > Date.now())
    profileFailure = false
    await db.updateTable('sunaba_reference_job').set({ retry_at: 0 }).execute()
    await referenceBatch(options)
    assert.equal(calls.filter(uri => uri === quoted).length, 1)
    assert(!calls.includes(nested))
    assert.deepEqual(await db.selectFrom('sunaba_reference_job').selectAll().execute(), [])
    assert(await db.selectFrom('record').select('uri').where('uri', '=', profile).executeTakeFirst())
    assert.deepEqual(await db.selectFrom('sunaba_tracking').select('did').execute(), [{ did: member }])

    const scheduled = await db.selectFrom('sunaba_reference_check').selectAll().executeTakeFirstOrThrow()
    assert.equal(Number(scheduled.final_due) - Number(scheduled.due), 6 * 86400000)
    const edited = { ...records.get(quoted).value, text: 'edited' }
    const editedCid = String(await cidForLex(edited))
    records.set(quoted, { uri: quoted, cid: editedCid, value: edited })
    await db.updateTable('sunaba_reference_check').set({ due: 0 }).execute()
    await referenceBatch(options)
    assert.equal((await db.selectFrom('record').select('cid').where('uri', '=', quoted).executeTakeFirst()).cid, editedCid)
    postMissing = true
    await db.updateTable('sunaba_reference_check').set({ due: 0 }).execute()
    await referenceBatch(options)
    assert.equal(await db.selectFrom('record').select('cid').where('uri', '=', quoted).executeTakeFirst(), undefined)
    await db.transaction().execute(trx => enqueueReferences(trx, { uri: source, cid: 'source-cid', value: { embed: quote(quoted) } }))
    await referenceBatch(options)
    assert.equal(calls.filter(uri => uri === quoted).length, 3)

    const missing = post(author, 'unavailable')
    await cacheAbsence(db, author)
    await db.transaction().execute(trx => enqueueReferences(trx, { uri: source, cid: 'source-cid', value: { embed: quote(missing) } }))
    assert(!await db.selectFrom('sunaba_reference_job').select('uri').where('uri', '=', missing).executeTakeFirst())
    await db.deleteFrom('sunaba_reference_negative').execute()
    const exhaustedDid = 'did:plc:dddddddddddddddddddddddd'
    const expiredDid = 'did:plc:eeeeeeeeeeeeeeeeeeeeeeee'
    const exhausted = post(exhaustedDid, 'budget')
    const expired = post(expiredDid, 'deadline')
    await db.transaction().execute(trx => enqueueReferences(trx, {
      uri: source, cid: 'source-cid', value: { embed: quote(exhausted), reply: { root: { uri: expired } } },
    }))
    await db.updateTable('sunaba_reference_job').set({ attempts: 9, first_failure_at: Date.now() })
      .where('uri', '=', exhausted).execute()
    await db.updateTable('sunaba_reference_job').set({ attempts: 1, first_failure_at: Date.now() - 86400000 })
      .where('uri', '=', expired).execute()
    const requested = []
    await referenceBatch({ ...options, fetchRecord: async request => {
      requested.push(new URL(request).searchParams.get('repo'))
      return new Response('Forbidden', { status: 403 })
    } })
    assert.deepEqual(requested, [exhaustedDid])
    assert.deepEqual(await db.selectFrom('sunaba_reference_job').selectAll().execute(), [])
    assert.deepEqual(await db.selectFrom('sunaba_reference_source').selectAll().execute(), [])
    const denied = await db.selectFrom('sunaba_reference_negative').selectAll().orderBy('key').execute()
    assert.deepEqual(denied.map(row => row.key), [exhaustedDid, expiredDid])
    assert(denied.every(row => Number(row.expires) > Date.now() + 6 * 86400000))
    await db.insertInto('sunaba_reference_job').values(Array.from({ length: 40 }, (_, i) => ({
      uri: post(author, 'quota-' + i),
    }))).execute()
    await db.transaction().execute(trx => enqueueReferences(trx, { uri: source, cid: 'source-cid', value: { embed: quote(missing) } }))
    assert(!await db.selectFrom('sunaba_reference_job').select('uri').where('uri', '=', missing).executeTakeFirst())
    await db.insertInto('sunaba_reference_job').values(Array.from({ length: 1960 }, (_, i) => ({
      uri: post(member, 'quota-' + i),
    }))).execute()
    const overload = await db.transaction().execute(trx => enqueueReferences(trx, {
      uri: source, cid: 'source-cid', value: { embed: quote(nested) },
    }))
    assert.deepEqual(overload, { queued: 0, full: true })

  } finally {
    await db.schema.dropSchema(schema).ifExists().cascade().execute()
    await database.close()
  }
})
