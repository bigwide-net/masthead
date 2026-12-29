import { MENTION_REL } from 'pups-inbox'
import type { Settings } from './env'
import { fetchDoc } from './fetching'

/**
 * Relaying mentions to Big Wide accounts (Mentions "Forwarded mentions"): Masthead sends the webmention it received on
 * to the account's mention endpoint, with the same `source` and `target` and `via=https://<site host>/`, and fetches
 * nothing of the source: the recipient verifies the mention itself. Before an account is added, a probe shows whether it
 * accepts mentions forwarded by the site.
 */

export const PROBE_PATH = '/probe/'
export const PROBE_TTL = 10 * 60_000
/** How long a discovered mention endpoint is used before it is looked up again. */
export const ENDPOINT_TTL = 24 * 3600_000
const SEND_TIMEOUT = 10_000

/** The account's mention endpoint from its host-meta.json (Mentions "Discovery"), or why there is none. */
export async function discoverEndpoint(s: Settings, host: string): Promise<{ endpoint: string } | { error: string; retry: boolean }> {
  const f = await fetchDoc(`https://${host}/.well-known/host-meta.json`, 'application/json', s.mastheadOrigin)
  if (!f.ok) return { error: `${host} couldn't be reached: ${f.reason}`, retry: true }
  if (f.doc.status >= 500 || f.doc.status == 429) return { error: `${host} answered ${f.doc.status}.`, retry: true }
  let href: unknown
  try {
    const links = f.doc.status == 200 && f.doc.text ? JSON.parse(f.doc.text)?.links : undefined
    href = Array.isArray(links) ? links.find(l => l?.rel == MENTION_REL)?.href : undefined
  } catch {}
  if (typeof href != 'string' || !/^https:\/\/[^/?#]+/i.test(href) || href.length > 2048 || href.toLowerCase().startsWith(s.mastheadOrigin))
    return { error: `${host} has no mention endpoint, so it can't receive mentions.`, retry: false }
  return { endpoint: href }
}

export type RelayOutcome =
  | { ok: true }
  /** `notAllowed`: the account answered 403 sender_not_allowed. */
  | { ok: false; retry: boolean; notAllowed?: boolean; reason: string }

/** Sends one forwarded webmention. Network errors, 429 and 5xx may be retried; 403 sender_not_allowed means the account dropped the site. */
export async function relay(s: Settings, endpoint: string, source: string, target: string): Promise<RelayOutcome> {
  let res: Response
  try {
    res = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': `Masthead (${s.mastheadHost})` },
      body: new URLSearchParams({ source, target, via: `${s.siteOrigin}/` }).toString(), redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT),
    })
  } catch (e) {
    return { ok: false, retry: true, reason: (e as Error)?.name == 'TimeoutError' ? "The mention endpoint didn't answer in time." : "The mention endpoint couldn't be reached." }
  }
  const text = await res.text().catch(() => '')
  if (res.ok) return { ok: true }
  if (res.status == 403) {
    let error: unknown
    try {
      error = JSON.parse(text)?.error
    } catch {}
    if (error == 'sender_not_allowed') return { ok: false, retry: false, notAllowed: true, reason: `The account doesn't accept mentions forwarded by ${s.siteHost} (any more).` }
  }
  return { ok: false, retry: res.status == 429 || res.status >= 500, reason: `The mention endpoint answered ${res.status}.` }
}

export type ProbeResult = { ok: true; endpoint: string } | { ok: false; reason: string; endpoint?: string }

/**
 * Tests an account: discovers its endpoint, and sends a forwarded mention whose source is a probe URL of Masthead's
 * that serves an empty feed, so that it never verifies. `addProbe` stores the probe token for PROBE_TTL.
 */
export async function probe(s: Settings, host: string, token: string, addProbe: (token: string) => Promise<void>): Promise<ProbeResult> {
  const d = await discoverEndpoint(s, host)
  if ('error' in d) return { ok: false, reason: d.error }
  await addProbe(token)
  const r = await relay(s, d.endpoint, `${s.mastheadOrigin}${PROBE_PATH}${token}`, `${s.siteOrigin}/`)
  if (r.ok) return { ok: true, endpoint: d.endpoint }
  return {
    ok: false, endpoint: d.endpoint,
    reason: r.notAllowed
      ? `${host} doesn't accept mentions forwarded by ${s.siteHost} yet. Ask its owner to add ${s.siteHost} to the allowed senders: on a PUPS server, under Mentions → Allowed senders.`
      : r.retry ? `${host}'s mention endpoint couldn't be reached or failed: ${r.reason}` : `${host}'s server doesn't support forwarded mentions. ${r.reason}`,
  }
}

/** The empty JSON Feed a probe URL serves while it is valid. */
export const probeFeed = (s: Settings) => new Response(JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1', title: `Masthead probe for ${s.siteHost}`, items: [],
}), { headers: { 'content-type': 'application/feed+json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' } })
