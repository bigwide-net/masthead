import { HttpError } from 'pups-core'
import type { Env } from './env'
import { modifyText, readText } from './files'

/**
 * host-meta.json (RFC 6415, JSON form; RFC-15 "Site Profiles"). Masthead changes it with read-modify-write: it reads
 * the file, changes what the editor asked for, and writes it if it is unchanged, else tries again. Everything else in
 * the file stays as it is: links and properties Masthead doesn't know, `subject`, `aliases`.
 */

export const HOST_META = 'host-meta.json'

export interface Link {
  rel: string
  href?: string
  type?: string
  titles?: Record<string, string>
  properties?: Record<string, string | null>
  [other: string]: unknown
}

export interface HostMeta {
  subject?: string
  aliases?: string[]
  properties?: Record<string, string | null>
  links?: Link[]
  [other: string]: unknown
}

export class InvalidHostMeta extends HttpError {
  constructor(reason: string) {
    super(409, 'invalid_host_meta', `host-meta.json can't be changed: ${reason}. Fix or restore it first.`)
  }
}

/** Parses host-meta.json. Throws InvalidHostMeta if it isn't a JRD object, or if `links` or `properties` have the wrong type. */
export function parseHostMeta(text: string): HostMeta {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    throw new InvalidHostMeta("it isn't valid JSON")
  }
  if (!doc || typeof doc != 'object' || Array.isArray(doc)) throw new InvalidHostMeta("it isn't a JSON object")
  const d = doc as HostMeta
  if (d.links != undefined && (!Array.isArray(d.links) || d.links.some(l => !l || typeof l != 'object' || typeof l.rel != 'string')))
    throw new InvalidHostMeta('its links are not a list of links with a rel')
  if (d.properties != undefined && (typeof d.properties != 'object' || Array.isArray(d.properties)))
    throw new InvalidHostMeta('its properties are not an object')
  return d
}

export const serializeHostMeta = (doc: HostMeta) => JSON.stringify(doc, null, 2) + '\n'

/** The stored host-meta.json, parsed, with its ETag; undefined if Masthead has none. Throws InvalidHostMeta. */
export async function readHostMeta(env: Env): Promise<{ doc: HostMeta; etag: string } | undefined> {
  const f = await readText(env, HOST_META)
  return f && { doc: parseHostMeta(f.text), etag: f.etag }
}

/**
 * Changes host-meta.json: `change` gets the parsed file (an empty one, `{"links": []}`, if there is none) and changes
 * it in place. A change that is retried because the file changed concurrently runs again on the new version, so it
 * must not depend on anything but the document. Returns the new ETag.
 */
export function updateHostMeta(env: Env, change: (doc: HostMeta) => void, by: string): Promise<string> {
  return modifyText(env, HOST_META, text => {
    const doc = text == undefined ? { links: [] } : parseHostMeta(text)
    change(doc)
    return serializeHostMeta(doc)
  }, by)
}
