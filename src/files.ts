import { isSingleLine } from 'pups-ui'
import { dataHeaders, fileType, HttpError, randomToken, readLimited, servedType } from 'pups-core'
import { type Env, type Settings, site } from './env'
import { methodNotAllowed, preflight, withCors } from './http'

/**
 * The files Masthead keeps in R2: the four files on the website's domain, the profile images, and the history of
 * every version. Reads come from R2 every time, so a change shows at once. Writes are conditional on the version that
 * was read, so concurrent changes never overwrite each other.
 */

/** The files on the website's domain, by path, with their R2 keys. */
export const SITE_FILES: Record<string, string> = {
  '/.well-known/host-meta.json': 'host-meta.json',
  '/.well-known/about.md': 'about.md',
  '/.well-known/contact.vcf': 'contact.vcf',
  '/.well-known/following.opml': 'following.opml',
}
export const SITE_KEYS = Object.values(SITE_FILES)
export const pathOf = (key: string) => Object.entries(SITE_FILES).find(([, k]) => k == key)?.[0] ?? key

/** How many earlier versions of each file are kept. */
export const HISTORY_KEEP = 50
/** The largest file Masthead takes from the origin or stores, except images. */
export const MAX_TEXT_BYTES = 1024 * 1024
const ORIGIN_TIMEOUT_MS = 10_000

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

/** A stored file as text, with its ETag, or undefined if there is none. */
export async function readText(env: Env, key: string): Promise<{ text: string; etag: string } | undefined> {
  const obj = await env.FILES.get(key)
  return obj ? { text: await obj.text(), etag: obj.httpEtag } : undefined
}

export class Conflict extends HttpError {
  constructor() {
    super(412, 'precondition_failed', 'The file was changed in the meantime')
  }
}

export interface WriteOptions {
  /** The ETag of the version this write replaces; null: the file must not exist yet. */
  etag: string | null
  /** The member who writes. Kept with the file and its history. */
  by: string
  /** For the audit log, e.g. `restored`; default `changed`. */
  action?: string
}

/**
 * Writes a file if it is still at `etag`, and keeps the version it replaces in the history. Returns the new ETag.
 * Throws Conflict if the file changed.
 */
export async function writeFile(env: Env, key: string, body: string | Uint8Array, { etag, by, action = 'changed' }: WriteOptions): Promise<string> {
  const type = fileType(`/${key}`)
  if (!type) throw new HttpError(415, 'unsupported_type', `Masthead doesn't store files like ${key}`)
  const old = await env.FILES.get(key)
  if ((old?.httpEtag ?? null) !== etag) throw new Conflict()
  const onlyIf = new Headers(old ? { 'if-match': old.httpEtag } : { 'if-none-match': '*' })
  const obj = await env.FILES.put(key, body, { onlyIf, httpMetadata: { contentType: servedType(type) }, customMetadata: { by } })
  if (!obj) throw new Conflict()
  if (old) await keepHistory(env, key, await old.arrayBuffer(), old.customMetadata?.by ?? '', old.uploaded)
  await site(env).audit(by, action, pathOf(key))
  return obj.httpEtag
}

/** History keys sort by time: `history/<key>/<ms, 15 digits>-<random>`. */
const historyPrefix = (key: string) => `history/${key}/`

async function keepHistory(env: Env, key: string, body: ArrayBuffer, by: string, uploaded: Date) {
  const prefix = historyPrefix(key)
  await env.FILES.put(`${prefix}${String(Date.now()).padStart(15, '0')}-${randomToken(6)}`, body, {
    customMetadata: { by, uploaded: uploaded.toISOString() },
  })
  const listed = await env.FILES.list({ prefix, limit: 1000 })
  const excess = listed.objects.length - HISTORY_KEEP
  if (excess > 0) await env.FILES.delete(listed.objects.slice(0, excess).map(o => o.key))
}

export interface Version {
  key: string
  /** When this version was written, and by whom. */
  uploaded: string
  by: string
}

/** The earlier versions of a file, the newest first. */
export async function history(env: Env, key: string): Promise<Version[]> {
  const listed = await env.FILES.list({ prefix: historyPrefix(key), limit: 1000, include: ['customMetadata'] })
  return listed.objects.reverse().map(o => ({ key: o.key, uploaded: o.customMetadata?.uploaded ?? '', by: o.customMetadata?.by ?? '' }))
}

/**
 * Changes a text file: `change` gets the current text (undefined if there is none) and returns the new one. If the
 * file changed concurrently, it waits a random, growing time and tries again on the new version, so that writers
 * that collided don't collide again. Returns the new ETag; throws Conflict after `tries` attempts.
 */
export async function modifyText(env: Env, key: string, change: (text: string | undefined) => string, by: string, tries = 10): Promise<string> {
  for (let i = 0; ; i++) {
    const current = await readText(env, key)
    try {
      return await writeFile(env, key, change(current?.text), { etag: current?.etag ?? null, by })
    } catch (e) {
      if (!(e instanceof Conflict) || i + 1 >= tries) throw e
      await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(500, 10 * 2 ** i)))
    }
  }
}

// --- Serving ----------------------------------------------------------------------------------

/** A stored file with the headers that keep it data, or undefined if R2 has no copy. */
async function serveStored(req: Request, key: string, env: Env, cacheControl = 'no-cache'): Promise<Response | undefined> {
  const type = fileType(`/${key}`)
  if (!type) return
  const headers = new Headers({ ...dataHeaders(servedType(type)), 'Cache-Control': cacheControl })
  if (req.method == 'HEAD') {
    const obj = await env.FILES.head(key)
    if (!obj) return
    headers.set('ETag', obj.httpEtag)
    headers.set('Last-Modified', obj.uploaded.toUTCString())
    headers.set('Content-Length', String(obj.size))
    return new Response(null, { headers })
  }
  const obj = await env.FILES.get(key, { onlyIf: req.headers, range: req.headers })
  if (!obj) return
  headers.set('ETag', obj.httpEtag)
  headers.set('Last-Modified', obj.uploaded.toUTCString())
  if (!('body' in obj)) {
    const notModified = req.headers.has('if-none-match') || req.headers.has('if-modified-since')
    return new Response(null, { status: notModified ? 304 : 412, headers })
  }
  const range = obj.range as { offset?: number; length?: number; suffix?: number } | undefined
  if (req.headers.has('range') && range) {
    const offset = range.suffix != undefined ? Math.max(0, obj.size - range.suffix) : range.offset ?? 0
    const length = Math.min(range.suffix != undefined ? obj.size - offset : range.length ?? obj.size - offset, obj.size - offset)
    if (offset || length < obj.size) {
      headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${obj.size}`)
      return new Response(obj.body, { status: 206, headers })
    }
  }
  return new Response(obj.body, { headers })
}

/**
 * One of the four files on the website's domain. While R2 has no copy, the request goes on to the origin unchanged:
 * taking over the routes doesn't break a file the website served before.
 */
export async function siteFile(req: Request, key: string, env: Env): Promise<Response> {
  if (!await env.FILES.head(key)) return fetch(req)
  if (req.method == 'OPTIONS') return preflight()
  if (req.method != 'GET' && req.method != 'HEAD') return withCors(methodNotAllowed('GET, HEAD, OPTIONS').response())
  if (req.headers.get('service-worker')?.toLowerCase() == 'script') return withCors(new HttpError(403, 'forbidden', 'Not a service worker').response())
  return withCors(await serveStored(req, key, env) ?? new HttpError(404, 'not_found', 'Not found').response())
}

/** Images never change: a new one gets a new name. */
const IMMUTABLE = 'public, max-age=31536000, immutable'

/** A profile image at /images/<name> on the Masthead host. */
export async function image(req: Request, name: string, env: Env): Promise<Response> {
  if (req.method == 'OPTIONS') return preflight()
  if (req.method != 'GET' && req.method != 'HEAD') return withCors(methodNotAllowed('GET, HEAD, OPTIONS').response())
  const type = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) && !name.includes('..') ? fileType(`/${name}`) : undefined
  const res = type && IMAGE_TYPES.has(type.served) ? await serveStored(req, `images/${name}`, env, IMMUTABLE) : undefined
  return withCors(res ?? new HttpError(404, 'not_found', 'Not found').response())
}

// --- The origin's files -------------------------------------------------------------------------

/** What the website served at a file's path before Masthead took over, or why it can't be imported. */
export type OriginFile = { ok: true; text: string } | { ok: false; reason: string }

/**
 * Fetches one of the four files from the website. In front of the Masthead routes, a subrequest to the same zone goes
 * to the origin; if it reached Masthead instead, Masthead would pass it on to the origin itself, as long as R2 has no
 * copy, which is the only case in which this is called.
 */
export async function fetchFromOrigin(s: Settings, key: string): Promise<OriginFile> {
  let res: Response
  try {
    res = await fetch(s.siteOrigin + pathOf(key), {
      headers: { accept: key.endsWith('.json') ? 'application/json' : '*/*' }, redirect: 'manual',
      signal: AbortSignal.timeout(ORIGIN_TIMEOUT_MS),
    })
  } catch {
    return { ok: false, reason: "your website didn't answer" }
  }
  if (res.status == 404 || res.status == 410) return { ok: false, reason: "your website doesn't have this file" }
  if (res.status >= 300 && res.status < 400) return { ok: false, reason: 'your website redirects it elsewhere' }
  if (res.status != 200) return { ok: false, reason: `your website answered with an error (${res.status})` }
  // Many websites answer a missing file with their HTML error page and status 200.
  if (/^text\/html\b/i.test(res.headers.get('content-type') ?? '')) return { ok: false, reason: 'your website answers with a web page, not the file' }
  const body = await readLimited(res.body, MAX_TEXT_BYTES)
  if (!body) return { ok: false, reason: 'the file is larger than 1 MB' }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body)
  } catch {
    return { ok: false, reason: "the file isn't UTF-8 text" }
  }
  // Served as it is, and read by the editor: no control characters but tabs and line breaks (bidi marks stay, for
  // right-to-left text).
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/.test(text)) return { ok: false, reason: 'the file contains control characters' }
  if (key == 'host-meta.json') {
    let doc: unknown, proto = false
    try {
      doc = JSON.parse(text, (k, v) => (proto ||= k == '__proto__', v))
    } catch {
      return { ok: false, reason: "the file isn't valid JSON" }
    }
    if (proto || !doc || typeof doc != 'object' || Array.isArray(doc) || ('links' in doc && !Array.isArray((doc as any).links)))
      return { ok: false, reason: "the file isn't a host-meta document" }
    // Its properties and titles are single lines: they go into vCards, pages and the profile form.
    const values = [doc, ...((doc as any).links ?? [])].flatMap((o: any) => [...Object.values(o?.properties ?? {}), ...Object.values(o?.titles ?? {})])
    if (values.some(v => typeof v == 'string' && !isSingleLine(v, 4096)))
      return { ok: false, reason: 'a property or title of the file is not a single line of text' }
  }
  return { ok: true, text }
}

/** Imports a file from the origin, if R2 has no copy yet, for the member `by`. Returns why it wasn't imported, or undefined. */
export async function importFromOrigin(s: Settings, env: Env, key: string, by: string): Promise<string | undefined> {
  if (await env.FILES.head(key)) return 'Masthead has this file already'
  const f = await fetchFromOrigin(s, key)
  if (!f.ok) return f.reason
  try {
    await writeFile(env, key, f.text, { etag: null, by, action: 'imported' })
  } catch (e) {
    if (e instanceof Conflict) return 'Masthead has this file already'
    throw e
  }
}
