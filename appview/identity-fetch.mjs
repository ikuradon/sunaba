import { safeFetchWrap } from '@atproto-labs/fetch-node'

// The isolated .test deployment opts out explicitly. Elsewhere use the
// same restrictive URL and redirect policy as atproto's identity package.
export const identityFetch = process.env.BSKY_DISABLE_SSRF_PROTECTION === 'true'
  ? globalThis.fetch
  : safeFetchWrap({ allowIpHost: false, allowImplicitRedirect: false })
