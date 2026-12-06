import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { chromium } from 'playwright'

const { did, uri, cid } = JSON.parse(await readFile('/fixture.json', 'utf8'))
const app = 'https://staging.sunaba.network'
const cdn = 'https://cdn.staging.sunaba.network'
const staging = /(^|\.)staging\.sunaba\.network$/
const profilePath = '/profile/' + did
const postPath = profilePath + '/post/' + uri.split('/').at(-1)
const screens = '/screens'
const browser = await chromium.launch()
try {
  const context = await browser.newContext({ viewport: { width: 1360, height: 960 },
    acceptDownloads: true, serviceWorkers: 'block' })
  const denied = new Set()
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.protocol === 'https:' && staging.test(url.hostname)) return route.continue()
    denied.add(url.hostname)
    return route.abort()
  })
  const page = await context.newPage()
  page.setDefaultTimeout(15000)
  const loaded = () => page.waitForFunction(({ cdn, cid }) =>
    [...document.images].some(img => img.currentSrc.startsWith(cdn + '/img/') &&
      img.currentSrc.includes(cid) && img.complete && img.naturalWidth > 0), { cdn, cid })
  for (const [name, path] of [['profile', profilePath], ['post', postPath]]) {
    await page.goto(app + path, { waitUntil: 'domcontentloaded' })
    await loaded()
    const picture = await page.locator('img').evaluateAll((images, { cdn, cid }) =>
      images.filter(img => img.currentSrc.startsWith(cdn + '/img/') && img.currentSrc.includes(cid))
        .map(img => ({ src: img.currentSrc, width: img.naturalWidth, height: img.naturalHeight })), { cdn, cid })
    console.log(name, JSON.stringify(picture))
    await page.screenshot({ path: screens + '/' + name + '.png', animations: 'disabled' })
  }
  const metadata = await page.locator('meta[property="og:image"]').first().getAttribute('content')
  console.log('og:image', metadata)
  const icon = await page.locator('link[rel~="icon"]').first().getAttribute('href')
  const iconUrl = new URL(icon, page.url())
  assert(staging.test(iconUrl.hostname))
  const iconResponse = await context.request.get(iconUrl.href, { maxRedirects: 0 })
  assert(iconResponse.ok(), 'favicon ' + iconResponse.status())
  console.log('favicon', iconUrl.href, iconResponse.status(), iconResponse.headers()['content-type'])
  assert(metadata)
  const og = new URL(metadata, page.url())
  assert(staging.test(og.hostname))
  const ogResponse = await context.request.get(og.href, { maxRedirects: 0 })
  assert(ogResponse.ok(), 'OG ' + ogResponse.status())
  console.log('og response', ogResponse.status(), ogResponse.headers()['content-type'])
  const downloadUrl = cdn + '/img/download/plain/' + did + '/' + cid
  await page.locator('img[src*="/feed_thumbnail/"]').first().click()
  await page.getByRole('button', { name: 'Image options' }).click()
  await page.screenshot({ path: screens + '/download.png', animations: 'disabled' })
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByText('Download image', { exact: true }).click(),
  ])
  assert.equal(download.url(), downloadUrl)
  assert.equal(download.suggestedFilename(), cid + '.jpg')
  assert((await stat(await download.path())).size > 0)
  console.log('download', download.suggestedFilename())
  console.log('blocked remote hosts', JSON.stringify([...denied]))
} finally {
  await browser.close()
}
