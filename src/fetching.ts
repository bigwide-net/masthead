import { readLimited } from 'pups-core'

/**
 * Fetches documents of other servers for the editor's checks: feeds, pages, websites. The runtime's
 * `global_fetch_strictly_public` flag refuses private and local addresses after DNS resolution; on top of that, only
 * http(s) URLs without credentials, at most 3 redirects, a size limit and a timeout.
 */

export const MAX_DOC_BYTES = 2 * 1024 * 1024
const TIMEOUT_MS = 10_000
const MAX_REDIRECTS = 3

export interface FetchedDoc {
  /** The URL after redirects. */
  url: string
  status: number
  headers: Headers
  /** The body as text (UTF-8, invalid bytes replaced); undefined if it was larger than the limit. */
  text?: string
  /** Why the body is missing. */
  bodyError?: string
}

export type FetchOutcome = { ok: true; doc: FetchedDoc } | { ok: false; reason: string }

/** A URL Masthead may fetch and link: absolute http(s), no credentials, at most 2,048 characters. */
export function checkUrl(raw: string): URL | string {
  if (raw.length > 2048) return 'The address is longer than 2,048 characters.'
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return "This isn't a web address. It must start with https://"
  }
  if (u.protocol != 'https:' && u.protocol != 'http:') return 'Only web addresses (https://…) can be added.'
  if (u.username || u.password) return "Addresses with a user name or password can't be added."
  if (!u.hostname.includes('.') || u.hostname == 'localhost' || u.hostname.endsWith('.localhost'))
    return 'The address must be on a public domain.'
  u.hash = ''
  return u
}

/**
 * Fetches a URL. `origin` is sent as the Origin header, so that the answer shows whether a browser on that origin may
 * read it (CORS).
 */
export async function fetchDoc(url: string, accept: string, origin: string): Promise<FetchOutcome> {
  let current = url
  for (let hop = 0; ; hop++) {
    let res: Response
    try {
      res = await fetch(current, { headers: { accept, origin }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch (e) {
      return { ok: false, reason: (e as Error)?.name == 'TimeoutError' ? "The server didn't answer in time." : "The server couldn't be reached." }
    }
    if (res.status >= 300 && res.status < 400 && res.headers.has('location')) {
      if (hop >= MAX_REDIRECTS) return { ok: false, reason: 'The address redirects too often.' }
      const next = checkUrl(new URL(res.headers.get('location')!, current).href)
      if (typeof next == 'string') return { ok: false, reason: `The address redirects to a place Masthead doesn't follow: ${next}` }
      current = next.href
      continue
    }
    const body = await readLimited(res.body, MAX_DOC_BYTES)
    const doc: FetchedDoc = { url: current, status: res.status, headers: res.headers }
    if (body) doc.text = new TextDecoder().decode(body)
    else doc.bodyError = 'The document is larger than 2 MB.'
    return { ok: true, doc }
  }
}

/** Whether a browser page on another origin may read the response. */
export const corsAllowed = (doc: FetchedDoc, origin: string) => {
  const allow = doc.headers.get('access-control-allow-origin')?.trim()
  return allow == '*' || allow == origin
}

/** The media type of a response, lowercase, without parameters. */
export const mediaType = (doc: FetchedDoc) => doc.headers.get('content-type')?.split(';')[0]!.trim().toLowerCase() ?? ''
