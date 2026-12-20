import { fromB64url } from 'pups-core'
import type { AccessSettings, Settings } from './env'

/**
 * Cloudflare Access in front of the editor: Access signs every request it lets through with a JWT in
 * `Cf-Access-Jwt-Assertion`. Masthead checks it against the team's public keys, its issuer, and the `aud` of the Access
 * application, and maps its email to a member. A request that reaches Masthead without passing Access has no valid JWT,
 * so the header alone proves nothing.
 */

export const ACCESS_HEADER = 'cf-access-jwt-assertion'

/** Keys are cached per isolate for an hour; an unknown key id fetches them again, at most once a minute. */
const KEYS_TTL = 3600_000
const REFETCH_AFTER = 60_000
/** Clock skew allowed for `exp` and `nbf`. */
const LEEWAY = 60

interface Jwk extends JsonWebKey { kid?: string }

const keyCache = new Map<string, { keys: Map<string, CryptoKey>; at: number }>()

async function fetchKeys(a: AccessSettings): Promise<Map<string, CryptoKey>> {
  const res = await fetch(a.certsUrl, { headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error(`The Access keys could not be loaded (HTTP ${res.status})`)
  const body = await res.json() as { keys?: Jwk[] }
  const keys = new Map<string, CryptoKey>()
  for (const jwk of body.keys ?? []) {
    if (jwk.kty != 'RSA' || !jwk.kid) continue
    try {
      keys.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']))
    } catch { /* a key this runtime can't use */ }
  }
  keyCache.set(a.certsUrl, { keys, at: Date.now() })
  return keys
}

async function keyFor(a: AccessSettings, kid: string): Promise<CryptoKey | undefined> {
  const cached = keyCache.get(a.certsUrl)
  const age = cached ? Date.now() - cached.at : Infinity
  const key = age < KEYS_TTL ? cached!.keys.get(kid) : undefined
  if (key || age < REFETCH_AFTER) return key
  return (await fetchKeys(a)).get(kid)
}

/** For tests: forgets the cached keys. */
export const clearAccessKeys = () => keyCache.clear()

const decode = (part: string) => JSON.parse(new TextDecoder().decode(fromB64url(part)))

/** The email an Access JWT was issued for, lower-cased, or undefined if the token isn't valid for this application. */
export async function verifyAccessJwt(token: string, a: AccessSettings, now = Date.now() / 1000): Promise<string | undefined> {
  const parts = token.split('.')
  if (parts.length != 3 || token.length > 16_384) return
  let header: { alg?: string; kid?: string }, payload: Record<string, unknown>
  try {
    header = decode(parts[0]!)
    payload = decode(parts[1]!)
  } catch {
    return
  }
  if (header.alg != 'RS256' || typeof header.kid != 'string') return
  const key = await keyFor(a, header.kid).catch(e => console.error(e))
  if (!key) return
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64url(parts[2]!), new TextEncoder().encode(`${parts[0]}.${parts[1]}`))
  if (!valid) return
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (payload.iss != a.issuer || !aud.includes(a.aud)) return
  if (typeof payload.exp != 'number' || payload.exp + LEEWAY < now) return
  if (typeof payload.nbf == 'number' && payload.nbf - LEEWAY > now) return
  // Service tokens have no email: they are for machines, not members.
  return typeof payload.email == 'string' && isEmail(payload.email) ? payload.email.toLowerCase() : undefined
}

/** The Access email of a request, if Access is configured and the request carries a valid JWT. */
export async function accessEmail(req: Request, s: Settings): Promise<string | undefined> {
  const token = req.headers.get(ACCESS_HEADER)
  return s.access && token ? verifyAccessJwt(token, s.access) : undefined
}

const EMAIL = /^[^\s@<>"]{1,64}@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i

export const isEmail = (s: string) => s.length <= 254 && EMAIL.test(s)
