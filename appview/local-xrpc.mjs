import assert from 'node:assert/strict'

export function localOrigin(variable, service) {
  const expected = 'https://' + service + '.sunaba.test'
  assert.equal(process.env[variable], expected, variable + ' must use the isolated local hostname')
  return expected
}

export const stagingRun = process.env.SUNABA_STAGING_OPS === '1'

export function testOrigin(variable, service) {
  if (!stagingRun) return localOrigin(variable, service)
  const expected = 'https://' + service + '.staging.sunaba.network'
  assert.equal(process.env[variable], expected, variable + ' must use the staging hostname')
  return expected
}

export function relayAdminOrigin() {
  const origin = testOrigin('RELAY_URL', 'relay')
  return stagingRun ? 'http://relay:2470' : origin
}

export async function stagingInvite(pds) {
  if (!stagingRun) return {}
  assert.equal(pds, testOrigin('PDS_URL', 'pds'))
  const { code } = await xrpc('http://pds:3000', 'com.atproto.server.createInviteCode', null, {
    auth: basic(process.env.PDS_ADMIN_PASSWORD),
    body: { useCount: 1 },
  })
  return { inviteCode: code }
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
