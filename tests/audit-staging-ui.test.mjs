import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const audit = fileURLToPath(new URL('../scripts/audit-staging-ui.mjs', import.meta.url))
const did = 'did:plc:' + 'a'.repeat(24)
const clientFile = 'static/chunks/6880-0123456789abcdef.js'
const serverFile = 'server/chunks/2254.js'
const client = 'let{appview:r}=(0,s.LN)(),a=(null==r?void 0:r.endsWith(".bsky.app"))?"https://cdn.bsky.app":r;return(0,o.useCallback)(e=>{let{cid:r,isAvatar:s,size:o="fullsize"}=e;return"".concat(a,"/img/feed_").concat(o,"/plain/")'
const server = 'let{appview:b}=(0,e.LN)(),c=b?.endsWith(".bsky.app")?"https://cdn.bsky.app":b;return(0,f.useCallback)(({cid:b,isAvatar:d,size:e="fullsize"})=>(d,`${c}/img/feed_${e}/plain/'
const required = ['https://staging.sunaba.network', 'https://pds.staging.sunaba.network',
  'https://plc.staging.sunaba.network', 'https://mod.staging.sunaba.network', did].join('\n')

test('Ozone bundle audit allows only the BlobListLightbox branch in its known chunks', () => {
  const root = mkdtempSync(join(tmpdir(), 'sunaba-ozone-audit-'))
  try {
    mkdirSync(join(root, 'static/chunks'), { recursive: true })
    mkdirSync(join(root, 'server/chunks'), { recursive: true })
    writeFileSync(join(root, 'required.txt'), required)
    writeFileSync(join(root, clientFile), client)
    writeFileSync(join(root, serverFile), server)
    const run = () => spawnSync(process.execPath, [audit, 'ozone-ui', did, root], { encoding: 'utf8' })
    const clean = run()
    assert.equal(clean.status, 0, clean.stderr)

    writeFileSync(join(root, clientFile), client + ';fetch("https://api.bsky.app")')
    const otherHost = run()
    assert.equal(otherHost.status, 1)
    assert.match(otherHost.stderr, /6880-0123456789abcdef\.js: api\.bsky\.app/)

    writeFileSync(join(root, clientFile), client + ';fetch("https://cdn.bsky.app")')
    const otherUse = run()
    assert.equal(otherUse.status, 1)
    assert.match(otherUse.stderr, /6880-0123456789abcdef\.js: cdn\.bsky\.app/)

    writeFileSync(join(root, clientFile), client)
    writeFileSync(join(root, 'server/chunks/2255.js'), server)
    const otherChunk = run()
    assert.equal(otherChunk.status, 1)
    assert.match(otherChunk.stderr, /2255\.js: cdn\.bsky\.app/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
