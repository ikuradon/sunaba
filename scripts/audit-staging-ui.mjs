import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const [app, did, ...roots] = process.argv.slice(2)
assert(['social-app', 'ozone-ui'].includes(app) && roots.length, 'Usage: audit-staging-ui.mjs APP STAGING_OZONE_DID BUNDLE_DIR...')
const productionDid = 'did:plc:hjhlwomi2kwyrss5w5i5l7xq'
assert.match(did, /^did:plc:[a-z2-7]{24}$/)
assert.notEqual(did, productionDid)
const domain = 'staging.sunaba.network'
const required = new Set(['https://' + domain, ...(app === 'social-app' ? [
  ...['pds', 'api', 'plc', 'embed', 'cdn', 'chat.disabled'].map(host => 'https://' + host + '.' + domain),
  'did:web:api.' + domain,
  'did:web:chat.disabled.' + domain,
  did,
] : [...['pds', 'plc', 'mod'].map(host => 'https://' + host + '.' + domain), did])])

const forbidden = /(?:[a-z0-9-]+\.)*(?:sunaba\.io|sunaba\.network|plc\.directory|bsky\.(?:app|social|network|chat|dev|team|link))\b|did:plc:(?:ar7c4by46qjdydhdevvrndac|hjhlwomi2kwyrss5w5i5l7xq)/gi
const problems = new Set()
let scripts = 0

function scan(directory, root) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      scan(path, root)
      continue
    }
    if (!entry.isFile() || !/\.(?:[cm]?js|html?|json|css|txt|xml|svg)$/.test(entry.name)) continue
    const file = relative(root, path)
    if (/\.[cm]?js$/.test(entry.name)) scripts++
    const content = readFileSync(path, 'utf8').replaceAll('\\/', '/')
    for (const value of required) {
      if (content.includes(value)) required.delete(value)
    }
    // These pinned literals are package metadata, translated alt text and a
    // lexicon description. Mask the complete literal before checking hosts.
    let executable = content
    if (app === 'social-app' && /^_expo\/static\/js\/web\/index-.*\.js$/.test(file)) {
      executable = content
        .replace(/(?<=\bname:)["']bsky\.app["']/g, '""')
        .replace(/["']@bsky\.app\/[a-z0-9-]+["'](?=:)/g, '""')
    } else if (app === 'social-app' && /^_expo\/static\/js\/web\/messages-.*\.js$/.test(file)) {
      executable = content.replace(/@jcsalterego\.bsky\.social\b/g, '@example')
    } else if (app === 'ozone-ui') {
      executable = content
        .replace(/(?<=specific to the )bsky\.app(?= program)/g, 'example')
        .replace(/(?<=protocol explained in )https:\/\/docs\.bsky\.app\/blog\/contact-import-rfc(?=\. Requires)/g, 'documentation')
    }
    for (const match of executable.matchAll(forbidden)) {
      const host = match[0].toLowerCase()
      if (host === domain || host.endsWith('.' + domain)) continue
      // The bare apex is also the product name in the social app copy.
      const prefix = executable.slice(Math.max(0, match.index - 8), match.index)
      if (host === 'sunaba.network' && !/(?:https?:\/\/|did:web:|\/\/)$/i.test(prefix)) continue
      problems.add(file + ': ' + host)
    }
  }
}
for (const root of roots) scan(root, root)
assert(scripts, app + ': no bundled JavaScript files found')
assert(!required.size && !problems.size, [
  ...Array.from(required, value => 'Missing: ' + value),
  ...Array.from(problems, value => 'Forbidden: ' + value),
].join('\n'))
console.log(app + ': verified ' + scripts + ' bundled JavaScript files')
