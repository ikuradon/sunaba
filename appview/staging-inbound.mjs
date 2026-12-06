import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Database } from '@atproto/bsky'
import { inboundPoisonLimit } from './jetstream-inbound.mjs'
import { basic, bearer, request, xrpc } from './local-xrpc.mjs'

const { sql } = createRequire(import.meta.resolve('@atproto/bsky'))('kysely')
assert.equal(process.env.BSKY_DID_PLC_URL, 'https://plc.staging.sunaba.network')
const reviewOnly = process.argv.includes('--review')
const primary = 'http://pds:3000'
const outside = 'http://a5-pds:3000'
const api = 'https://api.staging.sunaba.network'
const hostname = 'a5-pds.pds.staging.sunaba.network'
const tag = randomBytes(3).toString('hex')
const database = new Database({ url: process.env.DATABASE_URL })
const db = database.db
const fixtureRecords = new Map()
const post = 'app.bsky.feed.post'

async function until(check, ready) {
  let error
  for (let i = 0; i < 90; i++) {
    try {
      const result = await ready()
      if (result) {
        console.log(JSON.stringify({ check, result }))
        return result
      }
    } catch (cause) { error = cause }
    await delay(1000)
  }
  throw new Error(check + ' timed out', { cause: error })
}

async function account(origin, prefix, password) {
  const { code } = await xrpc(origin, 'com.atproto.server.createInviteCode', null, {
    auth: basic(password), body: { useCount: 1 },
  })
  const session = await xrpc(origin, 'com.atproto.server.createAccount', null, { body: {
    handle: `${prefix}-${tag}.pds.staging.sunaba.network`, email: `${prefix}-${tag}@example.org`,
    password: randomBytes(24).toString('hex'), inviteCode: code,
  } })
  return { origin, did: session.did, auth: bearer(session.accessJwt) }
}

async function add(actor, collection, fields) {
  const result = await xrpc(actor.origin, 'com.atproto.repo.createRecord', null, {
    auth: actor.auth, body: { repo: actor.did, collection,
      record: { $type: collection, createdAt: new Date().toISOString(), ...fields } },
  })
  fixtureRecords.set(result.uri, actor)
  return { uri: result.uri, cid: result.cid }
}

async function remove(uri, actor = fixtureRecords.get(uri)) {
  const [, , , collection, rkey] = uri.split('/')
  await xrpc(actor.origin, 'com.atproto.repo.deleteRecord', null, {
    auth: actor.auth, body: { repo: actor.did, collection, rkey, rkey },
  })
  fixtureRecords.delete(uri)
}

try {
  await until('outside PDS is selected by the staging hostname', async () =>
    (await xrpc('https://' + hostname, 'com.atproto.server.describeServer')).did === 'did:web:' + hostname)
  const localRelay = await request('http://relay:2470', '/admin/pds/list', {
    auth: basic(process.env.RELAY_ADMIN_PASSWORD),
  })
  assert(!localRelay.some(row => row.Host === hostname && row.Registered))
  await until('collection-only subscription is ready', async () => {
    const state = await request('http://a5-jetstream:3000', '/state')
    return state.inbound === 1 && state
  })
  const local = await account(primary, 't26-local', process.env.PDS_ADMIN_PASSWORD)
  const external = await account(outside, 'a5-ext-t26', process.env.A5_PDS_ADMIN_PASSWORD)
  await xrpc(outside, 'com.atproto.repo.putRecord', null, { auth: external.auth, body: {
    repo: external.did, collection: 'app.bsky.actor.profile', rkey: 'self',
    record: { $type: 'app.bsky.actor.profile', displayName: 'T26 outside ' + tag },
  } })
  await until('local account entered membership', () => db.selectFrom('sunaba_member').select('did')
    .where('did', '=', local.did).executeTakeFirst())
  await delay(5000) // Let inbound refresh the membership cache and reconnect.
  const root = await add(local, post, { text: 'T26 local ' + tag })
  await until('local root indexed', () => db.selectFrom('post').select('uri').where('uri', '=', root.uri).executeTakeFirst())
  const unrelated = await add(external, post, { text: 'T26 unrelated ' + tag })
  const expectations = new Map([
    [(await add(external, 'app.bsky.feed.like', { subject: root })).uri, 'like'],
    [(await add(external, 'app.bsky.graph.follow', { subject: local.did })).uri, 'follow'],
    [(await add(external, 'app.bsky.feed.repost', { subject: root })).uri, 'repost'],
    [(await add(external, post, { text: 'T26 reply', reply: { root, parent: root } })).uri, 'reply'],
    [(await add(external, post, { text: 'T26 quote',
      embed: { $type: 'app.bsky.embed.record', record: root } })).uri, 'quote'],
    [(await add(external, post, { text: '@local @outside ',
      facets: [{ index: { byteStart: 0, byteEnd: 6 },
        features: [{ $type: 'app.bsky.richtext.facet#mention', did: local.did }] },
      { index: { byteStart: 7, byteEnd: 15 }, features: [{ $type: 'app.bsky.richtext.facet#mention',
        did: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa' }] }] })).uri, 'mention'],
  ])
  const notifications = async () => (await xrpc(primary, 'app.bsky.notification.listNotifications',
    { limit: 50 }, { auth: local.auth })).notifications
  await until('inbound like follow repost reply quote and mention notifications', async () => {
    const items = (await notifications()).filter(item => item.author.did === external.did && expectations.has(item.uri))
    return items.length === expectations.size && items.every(item => expectations.get(item.uri) === item.reason) &&
      items.map(({ uri, reason }) => ({ uri, reason }))
  })
  const mention = [...expectations].find(([, reason]) => reason === 'mention')[0]
  const recipients = await db.selectFrom('notification').select('did').where('recordUri', '=', mention).execute()
  assert.deepEqual(recipients.map(row => row.did), [local.did])
  console.log(JSON.stringify({ check: 'inbound mention persists only the member notification', mention }))
  await until('outside profile loaded from the second PDS', async () => {
    const profile = await xrpc(api, 'app.bsky.actor.getProfile', { actor: external.did })
    return profile.displayName === 'T26 outside ' + tag && { did: profile.did, displayName: profile.displayName }
  })
  const tracked = await db.selectFrom('sunaba_tracking').select('did').where('did', '=', external.did).executeTakeFirst()
  assert(!tracked)
  assert.equal(await request('http://tap:2480', '/info/' + external.did, {
    auth: basic(process.env.TAP_ADMIN_PASSWORD), allow404: true,
  }), null)
  const state = await request('http://a5-jetstream:3000', '/state')
  assert(!state.wantedDids.includes(external.did))
  assert(!await db.selectFrom('record').select('uri').where('uri', '=', unrelated.uri).executeTakeFirst())
  const feed = (await xrpc(api, 'app.bsky.feed.getAuthorFeed', { actor: external.did })).feed
  assert(feed.some(item => expectations.get(item.post.uri) === 'reply'))
  assert(!feed.some(item => item.post.uri === unrelated.uri))
  console.log(JSON.stringify({ check: 'no tracking or unrelated post', did: external.did, buffered: state.buffered }))
  if (!reviewOnly) {
    const issuer = process.env.OZONE_DID
    assert(issuer && issuer !== 'did:plc:hjhlwomi2kwyrss5w5i5l7xq')
    const replyUri = [...expectations].find(([, reason]) => reason === 'reply')[0]
    const reply = await db.selectFrom('record').select('cid').where('uri', '=', replyUri).executeTakeFirstOrThrow()
    const emit = (subject, createLabelVals, negateLabelVals) => xrpc(process.env.OZONE_URL,
      'tools.ozone.moderation.emitEvent', null, {
        auth: basic(process.env.OZONE_ADMIN_PASSWORD),
        body: { subject, createdBy: issuer,
          event: { $type: 'tools.ozone.moderation.defs#modEventLabel', createLabelVals, negateLabelVals } },
      })
    const accountSubject = { $type: 'com.atproto.admin.defs#repoRef', did: external.did }
    const postSubject = { $type: 'com.atproto.repo.strongRef', uri: replyUri, cid: reply.cid }
    const values = ['!hide', '!takedown']
    async function withLabels(subject, target, hidden) {
      try {
        await emit(subject, values, [])
        await until('staging Ozone label observed for ' + target, async () => {
          const result = await xrpc(api, 'com.atproto.label.queryLabels', { sources: issuer, uriPatterns: target })
          return values.every(value => result.labels.some(label => label.val === value && label.src === issuer &&
            label.uri === target && !label.neg)) && values
        })
        await until('staging moderation hid ' + target, hidden)
      } finally {
        await emit(subject, [], values)
        await until('staging Ozone labels negated for ' + target, async () => {
          const result = await xrpc(api, 'com.atproto.label.queryLabels', { sources: issuer, uriPatterns: target })
          return values.every(value => !result.labels.some(label => label.val === value && label.src === issuer &&
            label.uri === target && !label.neg))
        })
      }
    }
    const posts = async () => (await xrpc(api, 'app.bsky.feed.getPosts', { uris: replyUri })).posts
    await withLabels(postSubject, replyUri, async () =>
      !(await posts()).length && !(await notifications()).some(item => item.uri === replyUri))
    await withLabels(accountSubject, external.did, async () => {
      const profile = await fetch(api + '/xrpc/app.bsky.actor.getProfile?' + new URLSearchParams({ actor: external.did }))
      return profile.status >= 400 && profile.status < 500 && !(await posts()).length &&
        !(await notifications()).some(item => item.author.did === external.did)
    })
    await until('visibility restored after moderation cleanup', async () =>
      (await posts()).length && (await notifications()).some(item => item.uri === replyUri))

  }

  const poisonTarget = await add(local, post, { text: 'T26 intentionally poisoned target' })
  await sql.raw('CREATE TABLE sunaba_t26_test_poison_target (uri text PRIMARY KEY)').execute(db)
  try {
    await db.insertInto('sunaba_t26_test_poison_target').values({ uri: poisonTarget.uri }).execute()
    await sql.raw("CREATE FUNCTION sunaba_t26_test_poison() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN " +
      "IF EXISTS (SELECT 1 FROM sunaba_t26_test_poison_target WHERE uri = NEW.subject) " +
      "THEN RAISE EXCEPTION 'staging fixture' USING ERRCODE = '54000'; END IF; RETURN NEW; END; $$").execute(db)
    await sql.raw('CREATE TRIGGER sunaba_t26_test_poison BEFORE INSERT ON "like" ' +
      'FOR EACH ROW EXECUTE FUNCTION sunaba_t26_test_poison()').execute(db)
    const poison = await add(external, 'app.bsky.feed.like', { subject: poisonTarget })
    await until('poison frame was delivered by fixture', async () =>
      (await request('http://a5-jetstream:3000', '/state')).lastUri === poison.uri)
    const afterPoison = await add(local, post, { text: 'T26 post-poison target' })
    await until('post-poison target indexed', () => db.selectFrom('post').select('uri')
      .where('uri', '=', afterPoison.uri).executeTakeFirst())
    const good = await add(external, 'app.bsky.feed.like', { subject: afterPoison })
    await until('valid like after poison was indexed', async () =>
      (await notifications()).some(item => item.uri === good.uri && item.reason === 'like'))
    assert(!await db.selectFrom('record').select('uri').where('uri', '=', poison.uri).executeTakeFirst())
    await remove(poison.uri)
    await remove(good.uri)
    if (reviewOnly) {
      let blocked
      for (let i = 0; i < inboundPoisonLimit; i++) {
        const target = await add(local, post, { text: 'T26 circuit target ' + (i + 1) })
        await db.insertInto('sunaba_t26_test_poison_target').values({ uri: target.uri }).execute()
        blocked = await add(external, 'app.bsky.feed.like', { subject: target })
      }
      const state = await until('fixture delivered the circuit breaker frame', async () => {
        const latest = await request('http://a5-jetstream:3000', '/state')
        return latest.lastUri === blocked.uri && latest
      })
      const afterCircuit = await add(local, post, { text: 'T26 post-circuit target' })
      await until('post-circuit target indexed', () => db.selectFrom('post').select('uri')
        .where('uri', '=', afterCircuit.uri).executeTakeFirst())
      const following = await add(external, 'app.bsky.feed.like', { subject: afterCircuit })
      const readCursor = async () => Number((await db.selectFrom('sunaba_jetstream_cursor')
        .select('time_us').where('stream', '=', 'inbound').executeTakeFirst()).time_us)
      // Allow every injected frame to be retried and expose the degraded
      // state long enough for an independent health probe.
      await delay(9000)
      assert(await readCursor() < state.lastTimeUs)
      assert(!await db.selectFrom('record').select('uri').where('uri', '=', following.uri).executeTakeFirst())
      console.log(JSON.stringify({ check: 'cursor held before circuit breaker frame', cursor: await readCursor(),
        blockedAt: state.lastTimeUs }))
      await sql.raw('DROP TRIGGER sunaba_t26_test_poison ON "like"').execute(db)
      await until('blocked frame and following like indexed after recovery', async () => {
        const current = await notifications()
        return [blocked, following].every(record => current.some(item => item.uri === record.uri && item.reason === 'like'))
      })
    }

  } finally {
    await sql.raw('DROP TRIGGER IF EXISTS sunaba_t26_test_poison ON "like"').execute(db)
    await sql.raw('DROP FUNCTION IF EXISTS sunaba_t26_test_poison()').execute(db)
    await sql.raw('DROP TABLE IF EXISTS sunaba_t26_test_poison_target').execute(db)
  }

  if (!reviewOnly) {
    // Create a member-to-author edge only after proving inbound had no tracking side effect.
    await add(local, 'app.bsky.graph.follow', { subject: external.did })
    await until('the existing counterpart subscription follows the member edge', async () =>
      (await request('http://a5-jetstream:3000', '/state')).wantedDids.includes(external.did))
    const localSecond = await account(primary, 't26-second', process.env.PDS_ADMIN_PASSWORD)
    await until('second local account entered membership', () => db.selectFrom('sunaba_member').select('did')
      .where('did', '=', localSecond.did).executeTakeFirst())
    await delay(5000)
    const secondRoot = await add(local, post, { text: 'T26 second target' })
    await until('second target indexed', () => db.selectFrom('post').select('uri').where('uri', '=', secondRoot.uri).executeTakeFirst())
    expectations.set((await add(external, 'app.bsky.feed.like', { subject: secondRoot })).uri, 'like')
    const secondFollow = await add(external, 'app.bsky.graph.follow', { subject: localSecond.did })
    await until('counterpart like and follow are indexed by inbound', async () => {
      const list = (await xrpc(primary, 'app.bsky.notification.listNotifications', { limit: 50 },
        { auth: localSecond.auth })).notifications
      return list.some(item => item.uri === secondFollow.uri && item.reason === 'follow') &&
        (await notifications()).filter(item => expectations.has(item.uri) && item.reason === 'like').length === 2 &&
        { follow: secondFollow.uri, likes: 2 }
    })
    await remove(secondFollow.uri)
  }
  for (const [uri] of expectations) await remove(uri)
  await remove(unrelated.uri)
  await until('deleted inbound records and their notifications are removed', async () => {
    const uris = [...expectations.keys()]
    if ((await notifications()).some(item => expectations.has(item.uri))) return
    if (await db.selectFrom('record').select('uri').where('uri', 'in', uris).executeTakeFirst()) return
    if (await db.selectFrom('sunaba_inbound_record').select('uri').where('uri', 'in', uris).executeTakeFirst()) return
    return { removed: uris.length }
  })
} finally {
  try {
    for (const [uri, actor] of fixtureRecords) await remove(uri, actor)
  } finally {
    await database.close()
  }
}
