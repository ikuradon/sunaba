import assert from 'node:assert/strict'

export function localOrigin(variable, service) {
  const expected = 'https://' + service + '.sunaba.test'
  assert.equal(process.env[variable], expected, variable + ' must use the isolated local hostname')
  return expected
}

export const basic = password => 'Basic ' + Buffer.from('admin:' + password).toString('base64')
export const bearer = token => 'Bearer ' + token

export async function request(origin, path, { body, auth, headers, allow404 } = {}) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(7000),
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (allow404 && response.status === 404) return null
  if (!response.ok) {
    let errorName
    try { errorName = JSON.parse(text).error } catch {}
    const error = new Error(path.split('?')[0] + ' returned HTTP ' + response.status + (errorName ? ' (' + errorName + ')' : ''))
    error.code = errorName
    throw error
  }
  return text && response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null
}

export function xrpc(origin, method, params, options) {
  const query = params ? '?' + new URLSearchParams(params) : ''
  return request(origin, '/xrpc/' + method + query, options)
}
