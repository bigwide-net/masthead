import { attr, child, elements, escapeAttr, parseXml, serializeXml, type XmlDocument, type XmlElement, XmlError } from './xml'

/**
 * following.opml (FollowSpec), the blog roll: the sites the organization recommends. The Blog roll page lists every
 * outline with a feed or a site, in any folder, and adds, removes and moves them. Everything else in the file stays as
 * it is.
 */

export interface BlogrollEntry {
  /** The position: the indexes of the elements from <body> down, e.g. `2` or `0.3`. */
  id: string
  title: string
  feedUrl?: string
  siteUrl?: string
  /** The folder's title, for outlines inside a folder. */
  folder?: string
}

export class OpmlError extends Error {}

export function parseOpml(text: string): XmlDocument {
  let doc: XmlDocument
  try {
    doc = parseXml(text)
  } catch (e) {
    if (e instanceof XmlError) throw new OpmlError(`following.opml isn't valid XML: ${e.message}.`)
    throw e
  }
  if (doc.root.name.toLowerCase() != 'opml' || !child(doc.root, 'body')) throw new OpmlError("following.opml isn't an OPML file with a <body>.")
  return doc
}

export const newOpml = (siteHost: string) => parseOpml(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>Blog roll of ${escapeAttr(siteHost)}</title>
  </head>
  <body>
  </body>
</opml>
`)

const body = (doc: XmlDocument) => child(doc.root, 'body')!

const outlineUrl = (o: XmlElement) => ({ feedUrl: attr(o, 'xmlUrl')?.trim() || undefined, siteUrl: (attr(o, 'htmlUrl') ?? attr(o, 'url'))?.trim() || undefined })

/** The outlines with a feed or a site, in the order of the file. */
export function blogroll(doc: XmlDocument): BlogrollEntry[] {
  const out: BlogrollEntry[] = []
  const walk = (el: XmlElement, path: number[], folder?: string) => {
    elements(el).forEach((o, i) => {
      if (o.name != 'outline') return
      const { feedUrl, siteUrl } = outlineUrl(o)
      const title = (attr(o, 'title') ?? attr(o, 'text'))?.trim()
      if (feedUrl || siteUrl) out.push({ id: [...path, i].join('.'), title: title || siteUrl || feedUrl!, feedUrl, siteUrl, folder })
      walk(o, [...path, i], feedUrl || siteUrl ? folder : title || folder)
    })
  }
  walk(body(doc), [])
  return out
}

/** The outline at an id, with its parent; undefined if there is none. */
function locate(doc: XmlDocument, id: string): { parent: XmlElement; el: XmlElement } | undefined {
  let parent = body(doc)
  const path = id.split('.').map(Number)
  if (path.some(n => !Number.isInteger(n) || n < 0)) return
  for (const [depth, n] of path.entries()) {
    const el = elements(parent)[n]
    if (!el || el.name != 'outline') return
    if (depth == path.length - 1) return { parent, el }
    parent = el
  }
}

/** Finds the entry, and checks that it is still the one the page showed (by its URLs). Throws OpmlError otherwise. */
function entryAt(doc: XmlDocument, id: string, url: string) {
  const found = locate(doc, id)
  const urls = found && outlineUrl(found.el)
  if (!found || urls!.feedUrl != url && urls!.siteUrl != url) throw new OpmlError('The blog roll has changed in the meantime. Reload the page and try again.')
  return found
}

/** The indentation of a node's line, from the whitespace before it. */
const indentBefore = (parent: XmlElement, index: number) => {
  const prev = parent.children[index - 1]
  return prev?.kind == 'raw' ? /\n([ \t]*)$/.exec(prev.text)?.[1] : undefined
}

export interface NewEntry {
  title: string
  feedUrl?: string
  siteUrl?: string
}

/** Adds a site at the end of the body. Throws OpmlError if its feed or site is listed already. */
export function addEntry(doc: XmlDocument, e: NewEntry) {
  const listed = blogroll(doc).find(x => e.feedUrl && x.feedUrl == e.feedUrl || !e.feedUrl && e.siteUrl && x.siteUrl == e.siteUrl)
  if (listed) throw new OpmlError(`${listed.title} is in the blog roll already.`)
  const b = body(doc)
  const attrs: [string, string][] = [['text', e.title], ['title', e.title]]
  if (e.feedUrl) attrs.push(['type', 'rss'], ['xmlUrl', e.feedUrl])
  if (e.siteUrl) attrs.push(['htmlUrl', e.siteUrl])
  const outline: XmlElement = { kind: 'element', name: 'outline', attrs, children: [], selfClosing: true }
  // Indented like the last outline, or one step deeper than <body>.
  const lastEl = b.children.findLastIndex(c => c.kind == 'element')
  const bodyIndent = indentBefore(doc.root, doc.root.children.indexOf(b)) ?? '  '
  const indent = lastEl >= 0 ? indentBefore(b, lastEl) ?? bodyIndent + '  ' : bodyIndent + '  '
  const tail = b.children.at(-1)
  if (tail?.kind == 'raw' && !tail.text.trim()) b.children.splice(b.children.length - 1, 0, { kind: 'raw', text: '\n' + indent }, outline)
  else b.children.push({ kind: 'raw', text: '\n' + indent }, outline, { kind: 'raw', text: '\n' + bodyIndent })
  touched(doc)
}

/** Removes an entry, with the whitespace before it. */
export function removeEntry(doc: XmlDocument, id: string, url: string) {
  const { parent, el } = entryAt(doc, id, url)
  const i = parent.children.indexOf(el)
  const prev = parent.children[i - 1]
  parent.children.splice(prev?.kind == 'raw' && !prev.text.trim() ? i - 1 : i, prev?.kind == 'raw' && !prev.text.trim() ? 2 : 1)
  touched(doc)
}

/** Moves an entry one place up (-1) or down (+1) among the outlines of its folder. */
export function moveEntry(doc: XmlDocument, id: string, url: string, delta: -1 | 1) {
  const { parent, el } = entryAt(doc, id, url)
  const siblings = elements(parent).filter(o => o.name == 'outline')
  const j = siblings.indexOf(el) + delta
  if (j < 0 || j >= siblings.length) return
  const a = parent.children.indexOf(el), b = parent.children.indexOf(siblings[j]!)
  ;[parent.children[a], parent.children[b]] = [parent.children[b]!, parent.children[a]!]
  touched(doc)
}

/** Updates <dateModified> in the head, if the file has one. */
function touched(doc: XmlDocument) {
  const head = child(doc.root, 'head')
  const date = head && child(head, 'dateModified')
  if (date) date.children = [{ kind: 'raw', text: new Date().toUTCString() }]
}

export { serializeXml as serializeOpml }
