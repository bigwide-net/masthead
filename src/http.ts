import { HttpError, readLimited } from 'pups-core'
import { hasUnsafeChars, isFreeText } from 'pups-ui'

export { HttpError, json, methodNotAllowed } from 'pups-core'

export const EXPOSE_HEADERS = 'ETag, Last-Modified'

/** Every response of the public files carries these: readers in the browser read them (Site Profiles "CORS", SocialSpec). */
export function withCors(res: Response): Response {
  const r = new Response(res.body, res)
  r.headers.set('Access-Control-Allow-Origin', '*')
  r.headers.set('Access-Control-Expose-Headers', EXPOSE_HEADERS)
  return r
}

export const preflight = (methods = 'GET, HEAD, OPTIONS') => new Response(null, {
  status: 204,
  headers: {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'If-None-Match, If-Modified-Since, Range',
    'Access-Control-Max-Age': '86400',
  },
})

/** Size limits for the values read from forms. Longer values are rejected, never cut. */
export const LIMITS = {
  formBytes: 256 * 1024,
  fields: 500,
  short: 256,
  /** Signed fields and passkey responses (JSON). */
  signed: 16384,
  name: 100,
  url: 2048,
  /** about.md */
  text: 100_000,
}

const FIELD_LIMITS: Record<string, number> = {
  setup: LIMITS.signed, join: LIMITS.signed, add: LIMITS.signed, confirm: LIMITS.signed, passkey: LIMITS.signed, passkey_registration: LIMITS.signed, secret: 1024, name: 200,
  url: LIMITS.url, href: LIMITS.url, id: LIMITS.url, summary: 1000, about: LIMITS.text, titles_other: 4000,
}

/**
 * The textareas: line breaks and tabs are allowed there. Every other field is a single line. No field may contain other
 * control characters, invisible characters (bidi overrides, zero-width spaces), the specials block or lone surrogates.
 */
const MULTI_LINE = new Set(['about', 'titles_other', 'summary'])

/** Reads a form of at most LIMITS.formBytes, with every field a string within its limit and character set. Throws 400 or 413. */
export async function readForm(req: Request): Promise<FormData> {
  const tooLarge = new HttpError(413, 'too_large', `Forms may have at most ${LIMITS.formBytes} bytes`)
  if (Number(req.headers.get('content-length')) > LIMITS.formBytes) throw tooLarge
  const body = await readLimited(req.body, LIMITS.formBytes)
  if (!body) throw tooLarge
  const form = await new Request(req.url, { method: 'POST', headers: { 'content-type': req.headers.get('content-type') ?? '' }, body })
    .formData().catch(() => { throw new HttpError(400, 'invalid_request', 'The form could not be read') })
  let n = 0
  for (const [name, value] of form) {
    if (++n > LIMITS.fields) throw new HttpError(400, 'invalid_request', `More than ${LIMITS.fields} fields`)
    if (typeof value != 'string') throw new HttpError(400, 'invalid_request', 'Files are not accepted here')
    const max = FIELD_LIMITS[name] ?? LIMITS.short
    if (name.length > LIMITS.short || value.length > max) throw new HttpError(400, 'invalid_request', `${name.slice(0, 50)} is too long`)
    if (!/^[A-Za-z0-9_.:\[\]-]+$/.test(name)) throw new HttpError(400, 'invalid_request', 'A field name has characters that are not allowed')
    if (MULTI_LINE.has(name) ? !isFreeText(value, max) : hasUnsafeChars(value))
      throw new HttpError(400, 'invalid_request', `${name} has characters that are not allowed`)
  }
  return form
}

/** A form field as a string, trimmed; empty if missing. */
export const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim()

/**
 * Forms are sent only by the editor's own pages. The session cookie is SameSite=Lax, so other sites can't send it with
 * a POST anyway; checking Origin as well costs nothing.
 */
export function checkOrigin(req: Request, origin: string) {
  const o = req.headers.get('origin')
  if (o && o != origin) throw new HttpError(403, 'forbidden', 'This form can only be sent from the Masthead editor')
}

export const seeOther = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store', ...headers } })
