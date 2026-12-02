import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'

const ozone = 'https://mod.oauth-local.sunaba.network'
const pds = 'https://pds.sunaba.test'
const handle = 'moderator.pds.sunaba.test'
const issuer = process.env.OZONE_DID
const uri = process.env.SUNABA_POST_URI
const password = process.env.OZONE_ACCOUNT_PASSWORD
const label = '!hide'
assert.match(issuer, /^did:plc:[a-z2-7]{24}$/)
assert.match(uri, /^at:\/\/did:plc:[a-z2-7]{24}\/app\.bsky\.feed\.post\/[a-z0-9]+$/)
assert(password, 'missing local moderator password')

const browser = await chromium.launch()
const context = await browser.newContext({ locale: 'en-US' })
const requests = []
const rpc = []
context.on('request', request => {
  const url = new URL(request.url())
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    requests.push({ host: url.hostname, method: request.method(), path: url.pathname })
  }
})
context.on('response', response => {
  const url = new URL(response.url())
  if (url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/xrpc/tools.ozone.')) {
    rpc.push({ host: url.hostname, path: url.pathname, status: response.status() })
  }
})
const page = await context.newPage()
try {
  await page.goto(ozone, { waitUntil: 'domcontentloaded' })
  const tab = page.getByRole('navigation', { name: 'Tabs' }).getByText('OAuth', { exact: true })
  await tab.click()
  await page.getByLabel('Account handle').fill(handle)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  let authorizationPage
  for (let attempt = 0; attempt < 100 && !authorizationPage; attempt++) {
    authorizationPage = context.pages().find(candidate => candidate.url().startsWith(pds + '/'))
    if (!authorizationPage) await delay(250)
  }
  assert(authorizationPage, 'Ozone did not reach the PDS OAuth page')
  const passwordField = authorizationPage.locator('input[name=password]')
  await passwordField.waitFor({ timeout: 20000 })
  const identifier = authorizationPage.locator('input[name=identifier]')
  if (!(await identifier.inputValue())) await identifier.fill(handle)
  await passwordField.fill(password)
  await authorizationPage.getByRole('button', { name: 'Sign in', exact: true }).click()
  await authorizationPage.getByRole('button', { name: 'Authorize', exact: true }).click()

  const getConfig = '/xrpc/tools.ozone.server.getConfig'
  if (!rpc.some(r => r.path === getConfig && r.status === 200)) {
    await page.waitForResponse(response =>
      new URL(response.url()).pathname === getConfig && response.ok(),
    )
  }
  assert.equal(new URL(page.url()).origin, ozone)
  await page.goto(ozone + '/repositories/' + uri.slice('at://'.length), { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Take Action', exact: true }).click()
  await page.getByText('Show action panel', { exact: true }).click()
  await page.locator('[data-cy=mod-event-selector] button').click()
  await page.getByRole('menuitem', { name: 'Label', exact: true }).click()
  await page.locator('[data-cy=label-selector-buttons]').getByText(label, { exact: true }).click()
  const eventResponse = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/xrpc/tools.ozone.moderation.emitEvent' &&
      response.request().method() === 'POST' && response.ok(),
  )
  await page.locator('#mod-action-panel button[type=submit]').click()
  const emitted = await (await eventResponse).json()
  assert.equal(emitted.createdBy, issuer)
  assert.equal(emitted.subject.uri, uri)
  assert(emitted.event.createLabelVals.includes(label))

  const postUrl = new URL('https://api.sunaba.test/xrpc/app.bsky.feed.getPosts')
  postUrl.searchParams.set('uris', uri)
  let observed
  for (let attempt = 0; attempt < 30 && !observed; attempt++) {
    const result = await fetch(postUrl, { redirect: 'error', headers: { 'atproto-accept-labelers': issuer } })
    if (result.ok) {
      const posts = (await result.json()).posts
      observed = posts[0]?.labels?.find(item => item.src === issuer && item.val === label && !item.neg)
    }
    if (!observed) await delay(500)
  }
  assert(observed, 'AppView did not return the label applied from Ozone UI')
  await page.screenshot({ path: '/artifacts/ozone-ui-labeled.png' })
  console.log(JSON.stringify({ issuer, label, post: uri, eventId: emitted.id, appviewLabel: observed }))
  assert(requests.every(({ host }) => host === 'mod.oauth-local.sunaba.network' || host === 'sunaba.test' || host.endsWith('.sunaba.test')),
    'unexpected browser destination')
} catch (error) {
  console.error(error.message.replaceAll(password, '[redacted]'))
  process.exitCode = 1
} finally {
  console.log(JSON.stringify({ requests, rpc }, null, 2))
  await browser.close()
}
