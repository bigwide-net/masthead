import { isHostName } from 'pups-ui'
import type { HostMeta, Link } from './hostmeta'

/**
 * The feed, page and site links of host-meta.json (Site Profiles "Feeds", "Pages", "Links"). Each URL is linked once
 * per kind. The site links are of two relations, web links and profile links, which form one list. Changing
 * the order moves only the links of one relation, within the positions they occupy; all other links stay where they
 * are.
 */

const NS = 'https://bigwide.net/ns/'
export const FEED_REL = `${NS}feed`
export const PAGES_REL = `${NS}pages`
/** The former name of PAGES_REL (Site Profiles "Former name"): read as pages, and renamed when Masthead changes the pages. */
export const LEGACY_PAGES_REL = `${NS}webpup-pages`
/** A web page for visitors, e.g. a shop (Site Profiles "Links"). */
export const WEB_LINK_REL = `${NS}web-link`
/** The profile of another domain, as `https://<domain>/`. */
export const PROFILE_LINK_REL = `${NS}profile-link`

export const PROP = {
  access: `${NS}access`,
  posting: `${NS}posting`,
  postingVia: `${NS}posting-via`,
  layout: `${NS}layout`,
  orientation: `${NS}orientation`,
  hidden: `${NS}webpup-hidden`,
  homepage: `${NS}webpup-homepage`,
}

export type LinkKind = 'feeds' | 'pages' | 'links'

const RELS: Record<LinkKind, string[]> = {
  feeds: [FEED_REL], pages: [PAGES_REL, LEGACY_PAGES_REL], links: [WEB_LINK_REL, PROFILE_LINK_REL],
}
/** The relation of a new link of a kind; site links name theirs. */
export const relOf = (kind: LinkKind) => RELS[kind][0]!
const isKind = (kind: LinkKind) => (l: Link) => RELS[kind].includes(l.rel)

/** The links of a kind, in their order. */
export const linksOf = (doc: HostMeta, kind: LinkKind): Link[] => (doc.links ?? []).filter(l => isKind(kind)(l) && typeof l.href == 'string')

export const findLink = (doc: HostMeta, kind: LinkKind, href: string) => linksOf(doc, kind).find(l => l.href == href)

export class LinkError extends Error {}

/** Renames former page links (Site Profiles "Former name"), so that every change leaves only the current relation. */
function renameLegacy(doc: HostMeta) {
  for (const l of doc.links ?? []) if (l.rel == LEGACY_PAGES_REL) l.rel = PAGES_REL
}

export interface LinkFields {
  /** Only for site links: web or profile link. */
  rel?: string
  type?: string
  titles?: Record<string, string>
  properties?: Record<string, string>
}

/** Drops empty values, so that a link carries only what is set. */
function apply(link: Link, f: LinkFields) {
  for (const [key, value] of [['type', f.type], ['titles', f.titles], ['properties', f.properties]] as const) {
    const empty = value == undefined || typeof value == 'object' && !Object.keys(value).length
    if (empty) delete link[key]
    else (link as any)[key] = value
  }
}

/** Adds a link at the end of its kind. Throws LinkError if the URL is linked already. */
export function addLink(doc: HostMeta, kind: LinkKind, href: string, fields: LinkFields) {
  if (findLink(doc, kind, href)) throw new LinkError(`${href} is listed already.`)
  renameLegacy(doc)
  const link: Link = { rel: kind == 'links' && fields.rel && RELS.links.includes(fields.rel) ? fields.rel : relOf(kind), href }
  apply(link, fields)
  const links = doc.links ??= []
  const last = links.findLastIndex(isKind(kind))
  links.splice(last < 0 ? links.length : last + 1, 0, link)
  if (kind == 'pages' && fields.properties?.[PROP.homepage]) onlyHomepage(doc, href)
}

/** Replaces a link's type, titles and properties. Throws LinkError if there is no such link. */
export function updateLink(doc: HostMeta, kind: LinkKind, href: string, fields: LinkFields) {
  const link = findLink(doc, kind, href)
  if (!link) throw new LinkError(`${href} isn't listed (anymore).`)
  renameLegacy(doc)
  if (kind == 'links' && fields.rel && RELS.links.includes(fields.rel)) link.rel = fields.rel
  apply(link, fields)
  if (kind == 'pages' && fields.properties?.[PROP.homepage]) onlyHomepage(doc, href)
}

/** A site has one home page (Site Profiles: the first one counts); Masthead keeps only the newest. */
function onlyHomepage(doc: HostMeta, href: string) {
  for (const l of linksOf(doc, 'pages')) {
    if (l.href == href || !l.properties?.[PROP.homepage]) continue
    delete l.properties[PROP.homepage]
    if (!Object.keys(l.properties).length) delete l.properties
  }
}

export function removeLink(doc: HostMeta, kind: LinkKind, href: string) {
  const i = (doc.links ?? []).findIndex(l => isKind(kind)(l) && l.href == href)
  if (i < 0) throw new LinkError(`${href} isn't listed (anymore).`)
  doc.links!.splice(i, 1)
  renameLegacy(doc)
}

/**
 * Puts the links of a kind into the order of `hrefs`, which must name each of them once. They keep the positions their
 * kind occupies in `links`. Throws LinkError if `hrefs` doesn't match the links, e.g. because someone else changed them.
 */
export function orderLinks(doc: HostMeta, kind: LinkKind, hrefs: string[]) {
  const links = doc.links ?? []
  const positions = links.flatMap((l, i) => isKind(kind)(l) && typeof l.href == 'string' ? [i] : [])
  const byHref = new Map(positions.map(i => [links[i]!.href as string, links[i]!]))
  if (hrefs.length != positions.length || new Set(hrefs).size != hrefs.length || hrefs.some(h => !byHref.has(h)))
    throw new LinkError('The list has changed in the meantime. Reload the page and try again.')
  positions.forEach((pos, i) => links[pos] = byHref.get(hrefs[i]!)!)
  renameLegacy(doc)
}

/** Moves a link one place up (-1) or down (+1) within its kind. */
export function moveLink(doc: HostMeta, kind: LinkKind, href: string, delta: -1 | 1) {
  const hrefs = linksOf(doc, kind).map(l => l.href as string)
  const i = hrefs.indexOf(href)
  if (i < 0) throw new LinkError(`${href} isn't listed (anymore).`)
  const j = i + delta
  if (j < 0 || j >= hrefs.length) return
  ;[hrefs[i], hrefs[j]] = [hrefs[j]!, hrefs[i]!]
  orderLinks(doc, kind, hrefs)
}

/**
 * A profile link's domain as Site Profiles wants it: `https://<domain>/`, lowercase, IDNs in ASCII form. Accepts a
 * domain or a URL; undefined if it isn't one.
 */
export function profileOrigin(input: string): string | undefined {
  const raw = input.trim()
  if (!raw || /\s/.test(raw)) return
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
    const host = u.hostname.replace(/\.$/, '')
    // A strict host name: the URL parser also accepts characters like ' " ; $ in host names.
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || !host.includes('.') || !isHostName(host)) return
    return `https://${host}/`
  } catch {
    return
  }
}

/** A link's title for the editor: `default`, else the first one. */
export const linkTitle = (l: Link) => l.titles?.default ?? Object.values(l.titles ?? {})[0]
