import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { encode } from '@atproto/lex-cbor'
import { WebSocketServer } from 'ws'

// Runs the real labels worker against a fake Ozone stream and a scratch database.
const { Client } = createRequire(import.meta.resolve('@atproto/bsky'))('pg')
const issuer = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'

async function until(description, timeoutMs, check) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(50)
  }
  assert.fail('timed out waiting for ' + description)
}

const healthStatus = () => fetch('http://127.0.0.1:3000/health')
  .then(async response => { await response.body.cancel(); return response.status }, () => undefined)

// `answer(n)` decides what the n-th upgrade request gets: a 502, silence, or a stream.
async function start(t, answer) {
  const name = `sunaba_labels_test_${process.pid}`
  const admin = new Client({ connectionString: process.env.DATABASE_URL })
  await admin.connect()
  // node:test runs `after` hooks in registration order, so one hook unwinds in reverse.
  const cleanups = [() => admin.end()]
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
  })
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
  await admin.query(`CREATE DATABASE ${name}`)
  cleanups.push(() => admin.query(`DROP DATABASE ${name} WITH (FORCE)`))
  const databaseUrl = new URL(process.env.DATABASE_URL)
  databaseUrl.pathname = '/' + name

  const attempts = []
  const sockets = new Set()
  const stream = new WebSocketServer({ noServer: true })
  const server = createServer()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (request, socket, head) => {
    const attempt = { at: performance.now(), socket }
    attempts.push(attempt)
    socket.on('error', () => {})
    const kind = answer(attempts.length)
    if (kind === 'bad-gateway') {
      socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    } else if (kind === 'stream') {
      stream.handleUpgrade(request, socket, head, ws => {
        ws.send(Buffer.concat([
          encode({ op: 1, t: '#labels' }), encode({ seq: attempts.length, labels: [] }),
        ]))
      })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  let output = ''
  const worker = spawn(process.execPath, [fileURLToPath(new URL('labels.mjs', import.meta.url))], {
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl.href,
      OZONE_DID: issuer,
      OZONE_URL: `http://127.0.0.1:${server.address().port}`,
      SUNABA_OZONE_LABEL_HEALTH_DB_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  for (const pipe of [worker.stdout, worker.stderr]) pipe.on('data', chunk => { output += chunk })
  const exited = once(worker, 'exit')
  cleanups.push(async () => {
    worker.kill('SIGKILL')
    await exited
  })

  const cursor = async () => {
    const client = new Client({ connectionString: databaseUrl.href })
    await client.connect()
    try {
      const { rows } = await client.query('SELECT seq FROM public.sunaba_label_cursor WHERE issuer = $1', [issuer])
      return Number(rows[0]?.seq ?? 0)
    } catch (error) {
      if (error.code === '42P01') return 0 // The worker has not created its table yet.
      throw error
    } finally {
      await client.end()
    }
  }
  const attempt = (count, timeoutMs) => until(`upgrade attempt ${count}\n${output}`, timeoutMs,
    () => attempts.length >= count)
  return { attempts, attempt, cursor, worker, exited }
}

test('backs off while the upgrade gets 502 and starts over after a stable connection', { timeout: 60_000 }, async t => {
  const fake = await start(t, count => count <= 3 ? 'bad-gateway' : 'stream')
  await fake.attempt(1, 10_000)
  assert.equal(await until('health', 5_000, healthStatus), 503)
  await fake.attempt(4, 20_000)
  const [first, second, third] = fake.attempts.slice(1).map((next, i) => next.at - fake.attempts[i].at)
  assert(second > first * 1.5 && third > second * 1.5, `retry delays did not grow: ${[first, second, third]}`)
  await until('the cursor', 5_000, async () => await fake.cursor() === 4)
  assert.equal(await healthStatus(), 200)

  await delay(5_500)
  const dropped = performance.now()
  fake.attempts.at(-1).socket.destroy()
  await fake.attempt(5, 20_000)
  assert(fake.attempts[4].at - dropped < 3_000, 'the delay did not reset after a stable connection')
  await until('the cursor', 5_000, async () => await fake.cursor() === 5)
})

test('abandons an upgrade that is never answered and reconnects', { timeout: 60_000 }, async t => {
  const fake = await start(t, count => count === 1 ? 'silence' : 'stream')
  await fake.attempt(1, 10_000)
  assert.equal(await until('health', 5_000, healthStatus), 503)
  await fake.attempt(2, 20_000)
  await until('the cursor', 5_000, async () => await fake.cursor() === 2)
  assert.equal(await healthStatus(), 200)

  fake.worker.kill('SIGTERM')
  assert.deepEqual(await fake.exited, [0, null])
})
