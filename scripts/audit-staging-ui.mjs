import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const [app, did, ...roots] = process.argv.slice(2)
assert(['social-app', 'ozone-ui'].includes(app) && roots.length, 'Usage: audit-staging-ui.mjs APP STAGING_OZONE_DID BUNDLE_DIR...')
const productionDid = 'did:plc:hjhlwomi2kwyrss5w5i5l7xq'
assert.match(did, /^did:plc:[a-z2-7]{24}$/)
const production = did === productionDid
const domain = production ? "sunaba.network" : "staging.sunaba.network"
const required = new Set(production ? [
  "https://sunaba.network", "https://sunaba.io", "https://plc.directory", did,
  ...(app === "social-app" ? ["https://api.sunaba.network", "https://embed.sunaba.network",
    "https://cdn.sunaba.network", "did:web:api.bsky.chat", "https://api.bsky.chat"] : ["https://mod.sunaba.network"]),
] : ['https://' + domain, ...(app === 'social-app' ? [
  ...['pds', 'api', 'plc', 'embed', 'cdn', 'chat.disabled'].map(host => 'https://' + host + '.' + domain),
  'did:web:api.' + domain,
  'did:web:chat.disabled.' + domain,
  did,
] : [...['pds', 'plc', 'mod'].map(host => 'https://' + host + '.' + domain), did])])

const forbidden = /(?:[a-z0-9-]+\.)*(?:sentry\.io|growthbook\.io|bitdrift\.(?:io|dev)|amplitude\.com|segment\.io|datadoghq\.com|google-analytics\.com)\b|(?:[a-z0-9-]+\.)*(?:sunaba\.io|sunaba\.network|plc\.directory|bsky\.(?:app|social|network|chat|dev|team|link))\b|sdk-7gkUkGy9wguUjyFe|did:plc:(?:ar7c4by46qjdydhdevvrndac|ekitcvx7uwnauoqy5oest3hm|r55ow3tocux5kafs5dq445fy|crm2agcxvvlj6hilnjdc4hox|gvkp7euswjjrctjmqwhhfzif|dsynw7isrf2eqlhcjx3ffnmt|cquoj7aozvmkud2gifeinkda|vhgppeyjwgrr37vm4v6ggd5a|zlbbuj5nov4ixhvgl3bj47em|zrp6a3tvprrsgawsbswbxu7m|srr4rdvgzkbx6t7fxqtt6j5t|z57lz5dhgz2dkjogoysm3vut|hjhlwomi2kwyrss5w5i5l7xq)/gi
const problems = new Set()
let scripts = 0

// Fixed Ozone revision's BlobListLightbox, in the client and server chunks.
// Match its entire compiled hook body. The configured AppView URLs keep the
// branch inactive. A changed chunk or any other occurrence is still audited.
function omitOzoneBlobCdnBranch(code, file) {
  const client = /^static\/chunks\/6880-[a-f0-9]+\.js$/
  const server = 'server/chunks/2254.js'
  if (client.test(file)) {
    return code.replace(
      /(\{appview:(\w+)\}=\(0,\w+\.LN\)\(\),\w+=)\(null==\2\?void 0:\2\.endsWith\("\.bsky\.app"\)\)\?"https:\/\/cdn\.bsky\.app":\2(?=;return\(0,\w+\.useCallback\)\(\w+=>\{let\{cid:\w+,isAvatar:\w+,size:\w+="fullsize"\}=\w+;return""\.concat\(\w+,"\/img\/feed_"\)\.concat\(\w+,"\/plain\/"\))/,
      '$1$2',
    )
  }
  if (file === server) {
    return code.replace(
      /(\{appview:(\w+)\}=\(0,\w+\.LN\)\(\),\w+=)\2\?\.endsWith\("\.bsky\.app"\)\?"https:\/\/cdn\.bsky\.app":\2(?=;return\(0,\w+\.useCallback\)\(\(\{cid:\w+,isAvatar:\w+,size:\w+="fullsize"\}\)=>\(\w+,`\$\{\w+\}\/img\/feed_\$\{\w+\}\/plain\/)/,
      '$1$2',
    )
  }
  return code
}

function scan(directory, root) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      scan(path, root)
      continue
    }
    if ((production || app === 'social-app') && entry.name.endsWith(".map")) {
      problems.add(relative(root, path) + ": source map")
    }
    if (!entry.isFile() || !/\.(?:[cm]?js|html?|json|css|txt|xml|svg)$/.test(entry.name)) continue
    const file = relative(root, path)
    if (/\.[cm]?js$/.test(entry.name)) scripts++
    const content = readFileSync(path, 'utf8').replaceAll('\\/', '/')
    for (const value of required) {
      if (content.includes(value)) required.delete(value)
    }
    // Match the fork's narrow allow-list for inert package metadata and
    // the GrowthBook SDK default. The Web build configures no GrowthBook key.
    let executable = content
    if (app === 'social-app' && /^_expo\/static\/js\/web\/index-.*\.js$/.test(file)) {
      executable = content
        .replace(/(?<=\bname:)["']bsky\.app["']/g, '""')
        .replace(/["']@bsky\.app\/[a-z0-9-]+["'](?=:)/g, '""')
        .replace(/(?<=apiHost\|\|)"https:\/\/cdn\.growthbook\.io"/g, '""')
    } else if (app === 'social-app' && /^_expo\/static\/js\/web\/messages-.*\.js$/.test(file)) {
      executable = content.replace(/@jcsalterego\.bsky\.social\b/g, '@example')
    } else if (app === 'ozone-ui') {
      executable = omitOzoneBlobCdnBranch(content, file)
        .replace(/(?<=specific to the )bsky\.app(?= program)/g, 'example')
        .replace(/(?<=protocol explained in )https:\/\/docs\.bsky\.app\/blog\/contact-import-rfc(?=\. Requires)/g, 'documentation')
    }
    for (const match of executable.matchAll(forbidden)) {
      const host = match[0].toLowerCase()
      if (production && ([productionDid, 'sunaba.io', 'plc.directory', 'api.bsky.chat'].includes(host) ||
          host.endsWith('.sunaba.io'))) continue
      if (production && (host === "staging.sunaba.network" || host.endsWith(".staging.sunaba.network"))) {
        problems.add(file + ": " + host)
        continue
      }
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
