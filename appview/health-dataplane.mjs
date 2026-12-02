const response = await fetch('http://127.0.0.1:3000/bsky.Service/GetProfileRecords', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'connect-protocol-version': '1' },
  body: '{}',
  signal: AbortSignal.timeout(2500),
})
if (!response.ok) throw new Error('dataplane RPC failed (' + response.status + ')')
await response.json()
