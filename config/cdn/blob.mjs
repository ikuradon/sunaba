import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

const maxBytes = 8 * 1024 * 1024
const hosts = [process.env.CDN_BLOB_HOST, process.env.CDN_BLOB_FALLBACK_HOST].filter(Boolean)
if (!hosts.length || hosts.some(host => !/^[a-z][a-z0-9-]*$/.test(host))) {
  throw new Error('Set CDN_BLOB_HOST to an internal Compose service name')
}
const pathPattern = /^\/blob\/did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*(?::[A-Za-z0-9._-]+)*)\/(bafkrei[a-h][a-z2-7]{50}[aeimquy4])$/

function rawCid(bytes) {
  const encoded = 'abcdefghijklmnopqrstuvwxyz234567'
  const digest = createHash('sha256').update(bytes).digest()
  const cid = Buffer.concat([Buffer.from([1, 0x55, 0x12, 0x20]), digest])
  let result = 'b'
  let bits = 0
  let value = 0
  for (const byte of cid) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      result += encoded[(value >>> bits) & 31]
    }
  }
  return result + encoded[(value << (5 - bits)) & 31]
}

function isImage(bytes) {
  const ascii = (start, end) => bytes.toString('ascii', start, end)
  const avifBrands = ['avif', 'avis']
  return bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
    || bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    || (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP')
    || (ascii(4, 8) === 'ftyp' && avifBrands.includes(ascii(8, 12)))
    || ['GIF87a', 'GIF89a'].includes(ascii(0, 6))
}

async function fetchBlob(path, signal) {
  for (const host of hosts) {
    try {
      return await fetch(`http://${host}:3000${path}`, {
        redirect: 'manual',
        headers: { 'accept-encoding': 'identity' },
        signal,
      })
    } catch (error) {
      if (signal.aborted || host === hosts.at(-1)) throw error
    }
  }
}

createServer(async (request, response) => {
  const match = pathPattern.exec(request.url)
  const end = status => response.writeHead(status, { 'Content-Length': '0' }).end()
  if (!match || request.method !== 'GET') return end(400)

  const abort = new AbortController()
  response.once('close', () => abort.abort())
  const signal = AbortSignal.any([AbortSignal.timeout(4500), abort.signal])
  try {
    const source = await fetchBlob(request.url, signal)
    if (source.status !== 200 || !source.body) {
      await source.body?.cancel()
      return end(source.status === 404 ? 404 : 400)
    }
    if (Number(source.headers.get('content-length')) > maxBytes) {
      await source.body.cancel()
      return end(400)
    }

    const chunks = []
    let total = 0
    for await (const chunk of source.body) {
      total += chunk.length
      if (total > maxBytes) return end(400)
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks, total)
    if (!isImage(bytes) || rawCid(bytes) !== match[1]) return end(400)
    response.writeHead(200, { 'Content-Length': total }).end(bytes)
  } catch {
    if (!response.destroyed) end(400)
  }
}).listen(8081, '0.0.0.0')
