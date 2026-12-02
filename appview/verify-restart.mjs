import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { Database } from '@atproto/bsky'
import { basic, bearer, localOrigin, xrpc } from './local-xrpc.mjs'

const pds = localOrigin('PDS_URL', 'pds')
const ozone = localOrigin('OZONE_URL', 'mod')
const db = new Database({ url: process.env.DATABASE_URL })
const issuer = process.env.OZONE_DID
assert.match(issuer, /^did:plc:[a-z2-7]{24}$/)
const apiEvidence = JSON.parse(await new Response(process.stdin).text())
const cursor = async () => (await db.db.selectFrom('sunaba_label_cursor')
  .select('seq').where('issuer', '=', issuer).executeTakeFirstOrThrow()).seq
const indexed = uri => db.db.selectFrom('record').select('cid').where('uri', '=', uri).executeTakeFirst()

try {
  if (process.argv[2] === 'write') {
    const prior = apiEvidence.thread.thread.post
    const previousSeq = await cursor()
    const session = await xrpc(pds, 'com.atproto.server.createSession', null, { body: {
      identifier: 'moderator.pds.sunaba.test', password: process.env.OZONE_ACCOUNT_PASSWORD,
    } })
    assert.equal(session.did, issuer)
    const collection = 'app.bsky.feed.post'
    const post = await xrpc(pds, 'com.atproto.repo.createRecord', null, {
      auth: bearer(session.accessJwt),
      body: { repo: issuer, collection, record: { $type: collection, text: 'Written with Tap ingest stopped', createdAt: new Date().toISOString() } },
    })
    assert.equal(await indexed(post.uri), undefined)
    await xrpc(ozone, 'tools.ozone.moderation.emitEvent', null, {
      auth: basic(process.env.OZONE_ADMIN_PASSWORD),
      body: { event: { $type: 'tools.ozone.moderation.defs#modEventLabel', createLabelVals: ['sunaba-warning'], negateLabelVals: [] },
        subject: { $type: 'com.atproto.repo.strongRef', uri: prior.uri, cid: prior.cid }, createdBy: issuer },
    })
    assert.equal(await cursor(), previousSeq)
    console.log(JSON.stringify({ post, previousSeq, labelSubject: prior.uri }))
  } else {
    assert.equal(process.argv[2], 'check')
    const { post, previousSeq, labelSubject } = apiEvidence
    for (let attempt = 0; attempt < 60; attempt++) {
      const record = await indexed(post.uri)
      const seq = await cursor()
      const labels = await db.db.selectFrom('label').select(['val', 'neg']).where('src', '=', issuer)
        .where('uri', '=', labelSubject).where('val', '=', 'sunaba-warning').execute()
      if (record && seq > previousSeq && labels.length === 1 && !labels[0].neg) {
        assert.equal(record.cid, post.cid)
        console.log(JSON.stringify({ post, previousSeq, resumedSeq: seq, labels }))
        break
      }
      if (attempt === 59) throw new Error('Tap record or Ozone label did not resume')
      await delay(1000)
    }
  }
} finally {
  await db.close()
}
