import assert from 'node:assert/strict'
import { test } from 'node:test'

const { ImageUriBuilder } = await import(new URL('./image/uri.js', import.meta.resolve('@atproto/bsky')))
const did = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const cid = 'example'

test('avatar thumbnail supports the Web client JPEG suffix and small square sizing', () => {
  assert.deepEqual(ImageUriBuilder.getOptions(`/avatar_thumbnail/plain/${did}/${cid}@jpeg`), {
    preset: 'avatar_thumbnail', did, cid, format: 'jpeg',
    fit: 'cover', width: 128, height: 128, min: true,
  })
  assert.equal(ImageUriBuilder.getOptions(`/avatar_thumbnail/plain/${did}/${cid}`).format, 'webp')
})

test('download preserves aspect ratio and does not upsize', () => {
  const builder = new ImageUriBuilder('https://api.sunaba.network/img')
  const url = builder.getPresetUri('download', did, cid)
  const opts = ImageUriBuilder.getOptions(new URL(url).pathname.slice('/img'.length))
  assert.equal(opts.fit, 'inside')
  assert.equal(opts.width, 8192)
  assert.equal(opts.height, 8192)
  assert(!opts.min)
  assert.throws(() => ImageUriBuilder.getOptions(`/bad/plain/${did}/${cid}`), /bad preset/)
  assert.throws(() => ImageUriBuilder.getOptions(`/download/plain/${did}/${cid}@gif`), /bad format/)
})
