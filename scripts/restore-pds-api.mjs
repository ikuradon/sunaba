import { readFileSync } from 'node:fs'

const base = new URL(`http://127.0.0.1:${process.argv[2]}/xrpc/`)
const accounts = JSON.parse(readFileSync('/accounts.json', 'utf8'))

async function get(method, params) {
  const url = new URL(method, base)
  url.search = new URLSearchParams(params)
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`)
  return response
}

const evidence = []
for (const did of accounts) {
  const description = await (await get('com.atproto.repo.describeRepo', { repo: did })).json()
  if (description.did !== did || !Array.isArray(description.collections)) {
    throw new Error('describeRepo returned an unexpected repository')
  }
  const repo = await get('com.atproto.sync.getRepo', { did })
  let bytes = 0
  for await (const chunk of repo.body) bytes += chunk.byteLength
  if (!bytes || !repo.headers.get('content-type')?.includes('application/vnd.ipld.car')) {
    throw new Error('getRepo did not return a CAR')
  }
  const cids = []
  let cursor
  do {
    const blobs = await (await get('com.atproto.sync.listBlobs', cursor ? { did, cursor } : { did })).json()
    if (!Array.isArray(blobs.cids) || (cursor && blobs.cursor === cursor)) {
      throw new Error('listBlobs returned an unexpected response')
    }
    cids.push(...blobs.cids)
    cursor = blobs.cursor
  } while (cursor)
  evidence.push({ did, collections: description.collections.length, bytes, cids: cids.sort() })
}
console.log(JSON.stringify(evidence))
