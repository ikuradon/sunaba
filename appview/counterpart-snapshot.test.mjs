import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Database } from '@atproto/bsky'
import { cidForLex } from '@atproto/lex-cbor'
import { fetchProfile, fetchPosts, insertMissingRecord, pdsOrigin } from './counterpart-records.mjs'
import { applySnapshot } from './counterpart-snapshot.mjs'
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
  await assert.rejects(fetchProfile(origin, did, () => Response.json({
    ...row, value: { ...value, displayName: 'CID mismatch' },
  })), /type or CID/)
  await assert.rejects(fetchPosts(origin, did, url => {
    assert.equal(new URL(url).searchParams.get('limit'), '20')
    assert.equal(new URL(url).searchParams.get('reverse'), 'false')
    return Response.json({ records: Array(21).fill(row) })
  }), /Invalid PDS post page/)
  assert.throws(() => pdsOrigin('https://user:pass@pds.example/'))
  assert.throws(() => pdsOrigin('http://pds.example/'))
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
    await db.insertInto('sunaba_counterpart_snapshot').values({ did, generation: 'restored' }).execute()
    assert.equal(await apply(), undefined)
    await db.updateTable('sunaba_tracking').set({ role: 'member' }).execute()
    assert.equal(await applySnapshot(db, { did, generation: 'restored' }, () => true), undefined)
  } finally {
    await db.schema.dropSchema(schema).ifExists().cascade().execute()
    await database.close()
  }
})
