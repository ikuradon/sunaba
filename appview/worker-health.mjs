import { createServer } from 'node:http'

export function healthServer(healthy) {
  const server = createServer((req, res) => {
    res.writeHead(req.url !== '/health' ? 404 : healthy() ? 200 : 503).end()
  })
  server.listen(3000, '127.0.0.1')
  return server
}
