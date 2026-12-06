import { createServer } from 'node:http'

export function healthServer(healthy, stats) {
  const server = createServer(async (req, res) => {
    if (req.url !== '/health') return res.writeHead(404).end()
    const data = typeof stats === 'function' ? await stats() : stats
    const status = healthy() ? 200 : 503
    if (!data) return res.writeHead(status).end()
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
  })
  server.listen(3000, '127.0.0.1')
  return server
}
