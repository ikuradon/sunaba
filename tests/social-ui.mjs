import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'

const root = '/artifacts'
const { a, b, tag, foreign, negative, saved } = JSON.parse(await readFile(root + '/fixture.json'))
const ozoneDid = process.env.OZONE_DID
assert.match(ozoneDid, /^did:plc:[a-z2-7]{24}$/)
const pds = 'https://pds.sunaba.test'
const api = 'https://api.sunaba.test'
const app = 'https://app.sunaba.test'
const mod = 'https://mod.sunaba.test'
const notice = 'これは sunaba.network です。Bluesky 公式のアプリではありません。'
const warning = 'sunaba-warning'
const requests = []
const contexts = []
const evidence = { accounts: [a, b].map(({ did, handle, tap }) => ({ did, handle, tap })),
  savedForeignPreference: saved.preferences.some(pref => pref.labelers?.some(item => item.did === foreign)) }
const browser = await chromium.launch()
const failures = []
let phase = 'health'

async function rpc(origin, nsid, { params, auth, headers, body } = {}) {
  const url = new URL(nsid.startsWith('/') ? nsid : '/xrpc/' + nsid, origin)
  if (params) url.search = new URLSearchParams(params)
  const response = await fetch(url, {
    redirect: 'error', method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(7000),
    headers: { ...headers, ...(auth ? { authorization: auth } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  })
  if (!response.ok) throw new Error(nsid + ' HTTP ' + response.status + ' ' + await response.text())
  return response.json()
}

async function until(message, check) {
  let cause
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const result = await check()
      if (result) return result
    } catch (error) { cause = error }
    await delay(500)
  }
  throw new Error(message, { cause })
}

async function pageFor(name, colorScheme = 'light', storageState) {
  const context = await browser.newContext({
    locale: 'en-US', colorScheme, storageState, viewport: { width: 1360, height: 960 },
    recordHar: { path: root + '/' + name + '.har', content: 'omit' },
  })
  await context.tracing.start({ screenshots: true, snapshots: true })
  contexts.push({ context, name })
  const byRequest = new WeakMap()
  context.on('request', request => {
    const url = new URL(request.url())
    if (!['http:', 'https:'].includes(url.protocol)) return
    const headers = request.headers()
    const item = { name, phase, method: request.method(), origin: url.origin, path: url.pathname,
      labelers: headers['atproto-accept-labelers'], proxy: headers['atproto-proxy'] }
    byRequest.set(request, item)
    requests.push(item)
  })
  context.on('response', response => {
    const item = byRequest.get(response.request())
    if (item) item.status = response.status()
  })
  context.on('requestfailed', request => {
    const item = byRequest.get(request)
    if (item) item.failure = request.failure()?.errorText
  })
  const page = await context.newPage()
  page.on('websocket', socket => {
    const url = new URL(socket.url())
    requests.push({ name, phase, method: 'WEBSOCKET', origin: url.origin, path: url.pathname })
  })
  page.setDefaultTimeout(22000)
  return page
}

const mark = async (page, name) => page.screenshot({ path: root + '/' + name + '.png' })
const profilePath = user => '/profile/' + user.handle
const postPath = (user, uri) => profilePath(user) + '/post/' + uri.split('/').at(-1)
const goto = (page, path) => page.goto(app + path, { waitUntil: 'domcontentloaded' })
const bearer = user => 'Bearer ' + user.accessJwt
const welcome = page => page.getByRole('dialog').filter({
  has: page.getByRole('button', { name: 'Close welcome modal' }),
})

async function photographLoading(signedInPage, theme) {
  // Reuse the session in a clean browser context, without the IndexedDB query cache.
  const page = await pageFor('loading-' + theme, theme, await signedInPage.context().storageState())
  // Hold one real request while the home loading indicator is visible.
  const expectedColor = theme === 'dark' ? 'rgb(240, 160, 75)' : 'rgb(217, 130, 43)'
  let preferenceRequests = 0
  let capture
  await page.route(pds + '/xrpc/app.bsky.actor.getPreferences', async route => {
    // The first read restores age-assurance state before Home can render.
    if (++preferenceRequests === 1) return route.continue()
    capture ??= (async () => {
      try {
        await page.waitForFunction(color =>
          [...document.querySelectorAll('[role="progressbar"] svg circle')]
            .some(circle => getComputedStyle(circle).stroke === color &&
              circle.getBoundingClientRect().height > 0), expectedColor, { timeout: 5000 })
        await mark(page, 'loading-' + theme)
        evidence.loadingColors ??= {}
        evidence.loadingColors[theme] = expectedColor
      } catch (error) {
        failures.push({ phase, check: 'Home loading color (' + theme + ')', error: error.message })
      }
    })()
    // Keep concurrent preference reads pending until the single screenshot is saved.
    await capture
    await route.continue()
  })
  await goto(page, '/')
  await page.getByTestId('HomeScreen').waitFor()
  assert(capture, 'No home preferences request to observe (' + theme + ')')
}

async function login(page, user) {
  await goto(page, '/')
  await welcome(page).getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByTestId('loginUsernameInput').fill(user.handle)
  await page.getByTestId('loginPasswordInput').fill(user.password)
  const session = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname.endsWith('/com.atproto.server.createSession'))
  await page.getByTestId('loginNextButton').click()
  const response = await session
  assert(response.ok(), 'Login HTTP ' + response.status())
  await page.getByText('New post', { exact: true }).first().waitFor()
}

async function brand(page, theme) {
  await goto(page, '/')
  const modal = welcome(page)
  const close = modal.getByRole('button', { name: 'Close welcome modal' })
  await modal.getByText(notice, { exact: true }).waitFor()
  await mark(page, 'welcome-' + theme)
  await close.click()
  await close.waitFor({ state: 'hidden' })
  const home = page.getByTestId('guestHome')
  await home.getByText(notice, { exact: true }).waitFor()
  await mark(page, 'brand-' + theme)
}

async function signup(page, prefix) {
  await goto(page, '/')
  await welcome(page).getByRole('button', { name: 'Create account', exact: true }).click()
  const name = prefix + '-' + tag
  const password = a.password
  await page.getByTestId('emailInput').fill(name + '@example.test')
  await page.getByTestId('passwordInput').fill(password)
  await page.getByTestId('date').fill('1990-01-01')
  await page.getByTestId('nextBtn').click()
  const confirmEmail = page.getByText("It's correct", { exact: true })
  const handle = page.getByTestId('handleInput')
  await confirmEmail.or(handle).first().waitFor()
  if (await confirmEmail.isVisible()) await confirmEmail.click()
  await handle.fill(name)
  const [response] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname.endsWith('/com.atproto.server.createAccount')),
    page.getByTestId('nextBtn').click(),
  ])
  assert(response.ok(), 'CreateAccount HTTP ' + response.status())
  const account = await response.json()
  await page.getByText('Give your profile a face', { exact: true }).waitFor()
  return { ...account, password }
}

async function onlyFollowing(account) {
  return until('Expected only Following in saved feeds', async () => {
    const { preferences } = await rpc(pds, 'app.bsky.actor.getPreferences', { auth: bearer(account) })
    const feeds = preferences.find(pref => pref.$type === 'app.bsky.actor.defs#savedFeedsPrefV2')?.items
    assert.deepEqual(feeds?.map(({ type, value, pinned }) => ({ type, value, pinned })), [
      { type: 'timeline', value: 'following', pinned: true },
    ])
    return feeds
  })
}

async function completeOnboarding(page) {
  await page.getByTestId('onboardingContinue').click()
  await page.getByTestId('onboardingInterests').getByRole('checkbox').first().click()
  await page.getByTestId('onboardingContinue').click()
  const suggestions = page.getByText('Suggested for you', { exact: true })
  await suggestions.waitFor()
  const next = page.getByRole('button', { name: /^(Skip|Continue) to next step$/ })
  await next.first().click()
  await suggestions.waitFor({ state: 'hidden' })
  const starterPacks = page.getByText('Find people to follow', { exact: true })
  const finish = page.getByTestId('onboardingFinish')
  await starterPacks.or(finish).first().waitFor()
  if (await starterPacks.isVisible()) {
    await next.first().click()
    await starterPacks.waitFor({ state: 'hidden' })
  }
  await finish.click()
  await finish.click()
  await page.getByRole('button', { name: 'Complete onboarding and start using your account' }).click()
  await finish.waitFor({ state: 'hidden' })
}

async function verifyNewHome(page, contextName, screenshot) {
  await page.getByText('New post', { exact: true }).first().waitFor()
  await page.getByText('Following', { exact: true }).first().waitFor()
  await until('New account timeline not loaded', () => requests.some(item =>
    item.name === contextName && item.path.endsWith('/app.bsky.feed.getTimeline') && item.status === 200))
  await mark(page, screenshot)
}

async function publish(page, text) {
  const editor = page.locator('.tiptap[contenteditable="true"]')
  await editor.fill(text)
  await page.getByTestId('composerPublishBtn').click()
  await editor.waitFor({ state: 'hidden' })
}

async function record(user, text) {
  return until('Post not saved: ' + text, async () => {
    const { records } = await rpc(pds, 'com.atproto.repo.listRecords', {
      params: { repo: user.did, collection: 'app.bsky.feed.post' },
    })
    return records.find(item => item.value.text === text)
  })
}

async function label(post, createLabelVals, negateLabelVals) {
  await rpc(mod, 'tools.ozone.moderation.emitEvent', {
    auth: 'Basic ' + Buffer.from('admin:' + process.env.OZONE_ADMIN_PASSWORD).toString('base64'),
    body: { event: { $type: 'tools.ozone.moderation.defs#modEventLabel', createLabelVals, negateLabelVals },
      subject: { $type: 'com.atproto.repo.strongRef', uri: post.uri, cid: post.cid }, createdBy: ozoneDid },
  })
}

async function indexed(post) {
  const { posts } = await rpc(api, 'app.bsky.feed.getPosts', {
    params: { uris: post.uri }, headers: { 'atproto-accept-labelers': ozoneDid },
  })
  return posts.find(item => item.uri === post.uri)
}

async function labelState(post, value, active) {
  return until('Label did not reach AppView: ' + value, async () => {
    const item = await indexed(post)
    return item && Boolean(item.labels?.some(l => l.src === ozoneDid && l.val === value && !l.neg)) === active &&
      { uri: item.uri, cid: item.cid, labels: item.labels ?? [] }
  })
}

try {
  evidence.health = await rpc(app, '/_health')
  evidence.embedHealth = await rpc('https://embed.sunaba.test', '/_health')
  evidence.ozone = await rpc(api, 'app.bsky.labeler.getServices', { params: { dids: ozoneDid, detailed: 'true' } })
  assert(evidence.ozone.views.some(view => view.creator.did === ozoneDid))
  const negativeView = await rpc(api, 'app.bsky.feed.getPosts', {
    params: { uris: negative.uri }, headers: { 'atproto-accept-labelers': foreign },
  })
  const negativePost = negativeView.posts.find(post => post.uri === negative.uri)
  assert(negativePost && !negativePost.labels?.some(label => label.src === foreign))
  evidence.apiForeignIssuerFiltered = true

  phase = 'guest'
  const guest = await pageFor('guest')
  await brand(guest, 'light')
  evidence.brand = await guest.evaluate(() => ({
    canonical: document.querySelector('link[rel="canonical"]')?.href,
    ogImage: document.querySelector('meta[property="og:image"]')?.content,
    favicon: document.querySelector('link[rel="icon"]')?.href,
    manifest: document.querySelector('link[rel="manifest"]')?.href ?? null,
    bundle: [...document.scripts].map(script => script.src)
      .find(src => /\/index-[^/]+\.js$/.test(src)),
  }))
  assert.equal(new URL(evidence.brand.canonical).href, app + '/')
  for (const asset of [evidence.brand.ogImage, evidence.brand.favicon]) {
    assert.equal(new URL(asset).origin, app)
    const response = await guest.request.get(asset, { maxRedirects: 0 })
    assert.equal(response.status(), 200)
    assert.match(response.headers()['content-type'], /^image\//)
  }
  const manifestUrl = new URL(evidence.brand.manifest)
  assert.equal(manifestUrl.origin, app)
  const manifestResponse = await guest.request.get(manifestUrl.href, { maxRedirects: 0 })
  assert.equal(manifestResponse.status(), 200)
  assert.match(manifestResponse.headers()['content-type'], /application\/json/)
  const manifest = await manifestResponse.json()
  assert.equal(manifest.name, 'sunaba')
  assert.equal(manifest.theme_color, '#D9822B')
  for (const icon of manifest.icons) {
    const iconUrl = new URL(icon.src, manifestUrl)
    assert.equal(iconUrl.origin, app)
    const response = await guest.request.get(iconUrl.href, { maxRedirects: 0 })
    assert.equal(response.status(), 200)
    assert.match(response.headers()['content-type'], /^image\//)
  }
  const bundleUrl = new URL(evidence.brand.bundle)
  assert.equal(bundleUrl.origin, app)
  const bundle = await guest.request.get(bundleUrl.href, { maxRedirects: 0 })
  assert.equal(bundle.status(), 200)
  assert.doesNotMatch(await bundle.text(), /^\s*\/\/[#@]\s*sourceMappingURL=/m)
  const map = await guest.request.get(bundleUrl.href + '.map', { maxRedirects: 0 })
  assert.equal(map.status(), 404)
  evidence.brand.manifestData = manifest
  evidence.brand.sourceMapStatus = map.status()
  const dark = await pageFor('guest-dark', 'dark')
  await brand(dark, 'dark')
  phase = 'guest-post'
  await goto(guest, postPath(a, negative.uri))
  await guest.getByText(negative.text, { exact: true }).first().waitFor()

  phase = 'login'
  const alice = await pageFor('A')
  const bob = await pageFor('B', 'dark')
  await login(alice, a)
  await login(bob, b)
  phase = 'signed-in'
  await goto(bob, profilePath(a))
  await bob.getByTestId('followBtn').first().click()
  const followUri = await until('Follow not indexed', async () => {
    const result = await rpc(pds, 'app.bsky.actor.getProfile', { params: { actor: a.did }, auth: bearer(b) })
    return result.viewer?.following
  })

  const text = 'Sunaba browser post ' + tag
  const replyText = 'Sunaba browser reply ' + tag
  await goto(alice, '/')
  await alice.getByText('New post', { exact: true }).first().click()
  await publish(alice, text)
  const post = await record(a, text)
  await until('Parent not indexed', () => indexed(post))
  const threadPath = postPath(a, post.uri)
  await goto(bob, threadPath)
  await bob.getByText(text, { exact: true }).first().waitFor()
  await bob.getByTestId('replyBtn').first().click()
  await publish(bob, replyText)
  const reply = await record(b, replyText)
  await bob.getByTestId('likeBtn').first().click()
  evidence.thread = await until('Reply/like not indexed', async () => {
    const view = await rpc(pds, 'app.bsky.feed.getPostThread', { params: { uri: post.uri }, auth: bearer(b) })
    return view.thread.post.likeCount === 1 && view.thread.replies?.some(item => item.post?.uri === reply.uri) && view
  })
  evidence.notifications = await until('Notifications missing', async () => {
    const result = await rpc(pds, 'app.bsky.notification.listNotifications', { auth: bearer(a) })
    return ['follow', 'reply', 'like'].every(reason => result.notifications.some(n =>
      n.reason === reason && n.author.did === b.did &&
      (reason === 'follow' ? n.uri === followUri : n.reasonSubject === post.uri) &&
      (reason !== 'reply' || n.uri === reply.uri))) && result
  })
  evidence.timeline = await until('Parent missing in timeline', async () => {
    const timeline = await rpc(pds, 'app.bsky.feed.getTimeline', { auth: bearer(b) })
    return timeline.feed.some(item => item.post.uri === post.uri) && timeline
  })
  assert.equal(evidence.timeline.cursor, undefined, 'Expected a one-page timeline')
  evidence.unread = await rpc(pds, 'app.bsky.notification.getUnreadCount', { auth: bearer(a) })

  phase = 'reloaded'
  await goto(bob, profilePath(a))
  const labelerCacheKey = 'bsky_account' + String.fromCharCode(92) + b.did + ':labelers'
  evidence.foreignCacheBeforeReload = await bob.evaluate(({ key, foreign }) => {
    localStorage.setItem(key, JSON.stringify({ data: [foreign] }))
    return JSON.parse(localStorage.getItem(key)).data
  }, { key: labelerCacheKey, foreign })
  await bob.reload()
  await bob.getByTestId('unfollowBtn').first().waitFor()
  const { preferences } = await rpc(pds, 'app.bsky.actor.getPreferences', { auth: bearer(b) })
  evidence.foreignPreferenceAfterReload = preferences.some(pref => pref.labelers?.some(item => item.did === foreign))
  assert(evidence.foreignPreferenceAfterReload, 'Saved foreign subscription disappeared from PDS')
  await mark(bob, 'following-profile')
  await goto(bob, '/')
  await bob.reload()
  try {
    await bob.getByText(text, { exact: true }).first().waitFor()
    await mark(bob, 'following-timeline')
  } catch (error) {
    failures.push({ phase, check: 'Following timeline after reload', error: error.message })
    await mark(bob, 'failed-following-timeline')
  }
  await goto(bob, threadPath)
  await bob.reload()
  await bob.getByText(replyText, { exact: true }).first().waitFor()
  await bob.getByRole('button', { name: /Unlike \(1 like\)/ }).first().waitFor()
  await mark(bob, 'thread-and-like')
  await goto(alice, '/notifications')
  await alice.reload()
  for (const kind of ['follow', 'reply', 'like']) {
    await alice.locator('[data-testid^="notification-' + kind + '-"]').first().waitFor()
  }
  await mark(alice, 'notifications')

  phase = 'negative-control'
  await goto(bob, postPath(a, negative.uri))
  await bob.getByText(negative.text, { exact: true }).first().waitFor()
  await mark(bob, 'foreign-label-ignored')

  phase = 'report'
  await goto(bob, threadPath)
  await bob.getByTestId('postDropdownBtn').first().click()
  await bob.getByTestId('postDropdownReportBtn').click()
  await bob.getByTestId('report:category:Misleading').click()
  await bob.getByTestId('report:option:Spam').click()
  const report = bob.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname.endsWith('/com.atproto.moderation.createReport'))
  await bob.getByTestId('report:submit').click()
  const reportResponse = await report
  assert(reportResponse.ok(), 'Report submission HTTP ' + reportResponse.status())
  evidence.reportStatus = reportResponse.status()

  phase = 'warning'
  await label(post, [warning], [])
  evidence.warningLabel = await labelState(post, warning, true)
  await goto(bob, threadPath)
  await bob.getByText('注意', { exact: true }).first().waitFor()
  await mark(bob, 'warning')
  phase = 'hidden'
  await label(post, ['!hide'], [warning])
  evidence.hideLabel = await labelState(post, '!hide', true)
  await goto(bob, profilePath(a))
  await bob.getByText(negative.text, { exact: true }).first().waitFor()
  assert.equal(await bob.getByText(text, { exact: true }).count(), 0)
  await mark(bob, 'hidden')
  phase = 'revoked'
  await label(post, [], ['!hide'])
  evidence.revokedLabel = await labelState(post, '!hide', false)
  await goto(bob, threadPath)
  await bob.getByText(text, { exact: true }).first().waitFor()
  await mark(bob, 'label-revoked')
  evidence.moderationComplete = true

  phase = 'onboarding'
  const newcomer = await pageFor('onboarding')
  try {
    const account = await signup(newcomer, 'onboard')
    evidence.onboarding = { did: account.did, handle: account.handle, initialFeeds: await onlyFollowing(account) }
    await completeOnboarding(newcomer)
    await verifyNewHome(newcomer, 'onboarding', 'onboarding-home')
    evidence.onboarding.completedFeeds = await onlyFollowing(account)
    const { records } = await rpc(pds, 'com.atproto.repo.listRecords', {
      params: { repo: account.did, collection: 'app.bsky.graph.follow' },
    })
    assert.equal(records.length, 0)
    evidence.onboarding.followCount = records.length
  } catch (error) {
    failures.push({ phase, check: 'New account onboarding', error: error.message })
    await mark(newcomer, 'failed-onboarding')
  }

  phase = 'onboarding-interrupted'
  const interrupted = await pageFor('onboarding-interrupted')
  try {
    const account = await signup(interrupted, 'paused')
    evidence.interruptedOnboarding = {
      did: account.did, handle: account.handle, initialFeeds: await onlyFollowing(account),
    }
    await mark(interrupted, 'onboarding-interrupted')
    await interrupted.close()
    const returning = await pageFor('onboarding-return')
    try {
      await login(returning, account)
      await verifyNewHome(returning, 'onboarding-return', 'onboarding-return-home')
      evidence.interruptedOnboarding.returnedFeeds = await onlyFollowing(account)
    } catch (error) {
      await mark(returning, 'failed-onboarding-return')
      throw error
    }
  } catch (error) {
    failures.push({ phase, check: 'Interrupted onboarding and login', error: error.message })
    if (!interrupted.isClosed()) await mark(interrupted, 'failed-onboarding-interrupted')
  }

  phase = 'loading'
  await photographLoading(alice, 'light')
  await photographLoading(bob, 'dark')

  const discoverRequests = requests.filter(item => item.path.endsWith('/app.bsky.feed.getFeed'))
  evidence.discoverRequests = discoverRequests
  if (discoverRequests.length) failures.push({ phase, check: 'No Discover fallback', error: 'Unexpected getFeed requests' })
  evidence.uiComplete = failures.length === 0
} catch (error) {
  console.error('Failed phase', phase, error.message.replaceAll(a.password, '[redacted]').replaceAll(b.password, '[redacted]'))
  if (error.cause) console.error('cause', String(error.cause))
  process.exitCode = 1
  for (const { context, name } of contexts) {
    const page = context.pages()[0]
    if (page) await mark(page, 'failed-' + name).catch(() => {})
  }
} finally {
  evidence.lastPhase = phase
  evidence.failures = failures
  for (const failure of failures) console.error(failure.check, failure.error)
  if (failures.length) process.exitCode = 1
  const headerStages = ['guest-post', 'signed-in', 'reloaded']
  const headersSeen = headerStages.map(stage => requests.some(item => item.phase === stage && item.labelers))
  const foreignHeaders = requests.filter(item => item.labelers &&
    !item.labelers.split(',').every(did => did.trim().split(';')[0] === ozoneDid))
  const reports = requests.filter(item => item.method === 'POST' &&
    item.path.endsWith('/com.atproto.moderation.createReport'))
  const unknownOrigins = [...new Set(requests.map(item => item.origin))]
    .filter(origin => !new URL(origin).hostname.endsWith('.sunaba.test'))
  evidence.headers = {
    stages: Object.fromEntries(headerStages.map((stage, i) => [stage, headersSeen[i]])),
    foreignHeaders, reports, unknownOrigins,
  }
  if (!headersSeen.every(Boolean) || foreignHeaders.length || unknownOrigins.length ||
      !reports.length || reports.some(item => item.proxy !== ozoneDid + '#atproto_labeler')) {
    console.error('Request audit failed', JSON.stringify(evidence.headers))
    process.exitCode = 1
  }
  await writeFile(root + '/browser-evidence.json', JSON.stringify(evidence, null, 2))
  await writeFile(root + '/requests.json', JSON.stringify(requests, null, 2))
  for (const { context, name } of contexts) {
    await context.storageState({ path: root + '/' + name + '-storage.json' })
    await context.tracing.stop({ path: root + '/' + name + '-trace.zip' })
    await context.close()
  }
  await browser.close()
}
