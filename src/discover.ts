import { isCleanUrlString, sanitizeText } from 'pups-ui'
import { checkUrl, corsAllowed, fetchDoc, type FetchedDoc, mediaType } from './fetching'
import { codePoint } from './xml'

/**
 * What Masthead learns about a feed or a page before it links it: whether it is one, its type and title, the hints it
 * carries itself (Feed Submissions `_submissions`, Card Feeds `_cards`, Mentions `_mentions`), and what readers will
 * have trouble with.
 */

export const FEED_ACCEPT = 'application/feed+json, application/rss+xml, application/atom+xml, application/json;q=0.9, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.1'
export const PAGE_ACCEPT = 'text/markdown, text/plain;q=0.9'
const HTML_ACCEPT = 'text/html, application/xhtml+xml;q=0.9, */*;q=0.8'

export type FeedType = 'application/feed+json' | 'application/rss+xml' | 'application/atom+xml'

/** The hints a feed carries itself, with the values of Site Profiles' link properties. */
export interface FeedHints {
  layout?: 'cards' | 'list'
  orientation?: 'portrait' | 'landscape'
  posting?: 'open' | 'restricted'
  postingVia?: string
  /** Mentions `_mentions.url`: where replies to its items go. */
  mentions?: string
}

export interface FeedInfo {
  type: FeedType
  title?: string
  /** The site the feed belongs to (JSON Feed `home_page_url`, RSS `<link>`, Atom `<link rel="alternate">`). */
  homePage?: string
  hints: FeedHints
}

const decodeEntities = (s: string) => s
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#x([0-9a-f]{1,8});/gi, (_, h) => codePoint(parseInt(h, 16)) ?? '\ufffd')
  .replace(/&#(\d{1,10});/g, (_, d) => codePoint(Number(d)) ?? '\ufffd')
  .replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e as string]!)

// A single line of at most 200 characters, without control or invisible characters (sanitizeText).
const cleanText = (s: string | undefined) => s ? sanitizeText(decodeEntities(s.replace(/<(?!!\[CDATA)[^>]*>/g, '')), 200) : undefined

/** A feed's home page as it goes into the blog roll: a clean http(s) URL, resolved against the feed's address, or undefined. */
function homePageOf(raw: string | undefined, feedUrl: string): string | undefined {
  if (!raw || raw.length > 2048) return
  let resolved: string
  try {
    resolved = new URL(raw.trim(), feedUrl).href
  } catch {
    return
  }
  const u = checkUrl(resolved)
  return typeof u != 'string' && isCleanUrlString(u.href, 2048) ? u.href : undefined
}

/** The attributes of a start tag, by lowercase name, with entities decoded. */
export function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const m of tag.matchAll(/([^\s=<>"'\/]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g))
    out[m[1]!.toLowerCase()] = decodeEntities(m[3] ?? m[4] ?? m[5] ?? '')
  return out
}

const oneOf = <T extends string>(v: unknown, values: readonly T[]) => typeof v == 'string' && (values as readonly string[]).includes(v) ? v as T : undefined

function jsonFeed(text: string): FeedInfo | undefined {
  let f: any
  try {
    f = JSON.parse(text)
  } catch {
    return
  }
  if (!f || typeof f != 'object' || typeof f.version != 'string' || !f.version.startsWith('https://jsonfeed.org/version/')) return
  const hints: FeedHints = {}
  hints.layout = oneOf(f._cards?.layout, ['cards', 'list'])
  if (hints.layout == 'cards') hints.orientation = oneOf(f._cards?.orientation, ['portrait', 'landscape'])
  const posts = f._submissions?.policies?.posts
  if (posts && typeof posts == 'object') {
    hints.posting = posts.restricted === true ? 'restricted' : 'open'
    hints.postingVia = 'feed-submissions'
  }
  if (typeof f._mentions?.url == 'string') hints.mentions = f._mentions.url
  return {
    type: 'application/feed+json', title: cleanText(typeof f.title == 'string' ? f.title : undefined),
    homePage: typeof f.home_page_url == 'string' ? f.home_page_url : undefined, hints: prune(hints),
  }
}

const prune = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v != undefined)) as T

/** The part of an XML feed before its first item or entry, where the channel's own elements are. */
const channelPart = (text: string, item: string) => {
  const i = text.search(new RegExp(`<${item}[\\s>]`, 'i'))
  return i < 0 ? text : text.slice(0, i)
}

function xmlFeed(text: string): FeedInfo | undefined {
  const start = text.replace(/^﻿/, '').replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/gi, '').trimStart()
  const root = /^<([\w:.-]+)/.exec(start)?.[1]?.toLowerCase()
  if (root == 'rss' || root == 'rdf:rdf') {
    const head = channelPart(text, 'item')
    const hints: FeedHints = {}
    hints.layout = oneOf(/<cards:layout>\s*([^<]*?)\s*<\/cards:layout>/i.exec(head)?.[1], ['cards', 'list'])
    if (hints.layout == 'cards') hints.orientation = oneOf(/<cards:orientation>\s*([^<]*?)\s*<\/cards:orientation>/i.exec(head)?.[1], ['portrait', 'landscape'])
    const posts = [...head.matchAll(/<rm:policies\b[^>]*>/gi)].map(m => attributes(m[0])).find(a => a.type == 'posts')
    if (posts) {
      hints.posting = posts.restricted == 'true' ? 'restricted' : 'open'
      hints.postingVia = 'feed-submissions'
    }
    hints.mentions = [...head.matchAll(/<atom:link\b[^>]*>/gi)].map(m => attributes(m[0])).find(a => a.rel == 'https://bigwide.net/ns/mention')?.href
    return {
      type: 'application/rss+xml', title: cleanText(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1]),
      homePage: cleanText(/<link>([\s\S]*?)<\/link>/i.exec(head)?.[1]), hints: prune(hints),
    }
  }
  if (root == 'feed' && /xmlns\s*=\s*["']http:\/\/www\.w3\.org\/2005\/Atom["']/.test(start.slice(0, 2000))) {
    const head = channelPart(text, 'entry')
    const alternate = [...head.matchAll(/<link\b[^>]*>/gi)].map(m => attributes(m[0])).find(a => (a.rel ?? 'alternate') == 'alternate')
    return { type: 'application/atom+xml', title: cleanText(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1]), homePage: alternate?.href, hints: {} }
  }
}

/** Recognizes JSON Feed, RSS (also RSS 1.0) and Atom by their content, whatever the server says they are. */
export const detectFeed = (text: string): FeedInfo | undefined => text.trimStart().startsWith('{') ? jsonFeed(text) : xmlFeed(text)

const FEED_LINK_TYPES = new Set(['application/rss+xml', 'application/atom+xml', 'application/feed+json', 'application/json'])

/** The first feed an HTML page links to (`<link rel="alternate">` with a feed type), absolute; undefined if none. */
export function firstFeedLink(html: string, base: string): string | undefined {
  const body = html.search(/<body[\s>]/i)
  const head = body < 0 ? html : html.slice(0, body)
  for (const m of head.matchAll(/<link\b[^>]*>/gi)) {
    const a = attributes(m[0])
    if (!a.href || !(a.rel ?? '').toLowerCase().split(/\s+/).includes('alternate') || !FEED_LINK_TYPES.has((a.type ?? '').toLowerCase().trim())) continue
    try {
      return new URL(a.href, base).href
    } catch {}
  }
}

/** The title of an HTML page. */
export const htmlTitle = (html: string) => cleanText(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1])

/** Restricted Feeds: a feed that needs an identity answers 401 with `WWW-Authenticate: Bearer identity="…"`. */
const identityLevel = (doc: FetchedDoc) =>
  doc.status == 401 ? oneOf(/identity="?(restricted|personal|optional)"?/i.exec(doc.headers.get('www-authenticate') ?? '')?.[1]?.toLowerCase(),
    ['restricted', 'personal', 'optional']) : undefined

export interface FeedCheck {
  ok: true
  /** The feed's URL, after redirects. */
  url: string
  /** Undefined for a feed that needs an identity: Masthead can't read it. */
  info?: FeedInfo
  /** The Restricted Feeds access level the feed asked for, if it did. */
  access?: 'restricted' | 'personal' | 'optional'
  /** What readers will have trouble with. */
  warnings: string[]
}

export type CheckResult<T> = T | { ok: false; reason: string }

/** Fetches a feed and checks it. `origin`: Masthead's, sent as Origin to see whether browsers may read the feed. */
export async function checkFeed(url: string, origin: string, mentionEndpoint?: string): Promise<CheckResult<FeedCheck>> {
  const u = checkUrl(url)
  if (typeof u == 'string') return { ok: false, reason: u }
  const r = await fetchDoc(u.href, FEED_ACCEPT, origin)
  if (!r.ok) return r
  return feedCheckOf(r.doc, origin, mentionEndpoint, u.href)
}

function feedCheckOf(doc: FetchedDoc, origin: string, mentionEndpoint: string | undefined, asked: string): CheckResult<FeedCheck> {
  const access = identityLevel(doc)
  if (access) return { ok: true, url: doc.url, access, warnings: ['The feed needs an identity (Restricted Feeds), so Masthead could only check that it exists.'] }
  if (doc.status == 404 || doc.status == 410) return { ok: false, reason: "There's no feed at this address (it answers “not found”)." }
  if (doc.status != 200) return { ok: false, reason: `The server answered with an error (HTTP ${doc.status}).` }
  if (doc.text == undefined) return { ok: false, reason: doc.bodyError ?? "The feed couldn't be read." }
  const info = detectFeed(doc.text)
  if (!info) return { ok: false, reason: "This isn't a feed (RSS, Atom or JSON Feed)." }
  info.homePage = homePageOf(info.homePage, doc.url)
  const warnings: string[] = []
  if (doc.url != asked) warnings.push(`The address redirects to ${doc.url}; Masthead links that one.`)
  if (!doc.url.startsWith('https:')) warnings.push('The feed is served over plain HTTP. Readers on secure pages can\'t load it; use https:// if the server offers it.')
  if (!corsAllowed(doc, origin)) warnings.push("The feed doesn't allow other websites to read it (no Access-Control-Allow-Origin header), so readers that run in the browser can't show it.")
  if (info.hints.mentions && mentionEndpoint && info.hints.mentions != mentionEndpoint)
    warnings.push(`The feed sends replies to its posts to ${info.hints.mentions}, not to Masthead, so Masthead never sees them.`)
  return { ok: true, url: doc.url, info, warnings }
}

/**
 * The feed of a URL: the URL itself if it is a feed, else the first feed the page there links to, whatever its format.
 * Further feeds of a site are added by their own URL.
 */
export async function findFeed(url: string, origin: string, mentionEndpoint?: string): Promise<CheckResult<FeedCheck & { site?: { url: string; title?: string } }>> {
  const u = checkUrl(url)
  if (typeof u == 'string') return { ok: false, reason: u }
  const r = await fetchDoc(u.href, HTML_ACCEPT, origin)
  if (!r.ok) return r
  const doc = r.doc
  const html = doc.status == 200 && doc.text != undefined && !detectFeed(doc.text) && /<(html|head|link)\b/i.test(doc.text)
  if (html) {
    const feed = firstFeedLink(doc.text!, doc.url)
    if (!feed) return { ok: false, reason: "This page doesn't link to a feed. Add the feed by its own address." }
    const checked = await checkFeed(feed, origin, mentionEndpoint)
    return checked.ok ? { ...checked, site: { url: doc.url, title: htmlTitle(doc.text!) } } : checked
  }
  return feedCheckOf(doc, origin, mentionEndpoint, u.href)
}

export interface PageCheck {
  ok: true
  url: string
  /** The first heading of the Markdown, as a suggestion for the title. */
  heading?: string
  warnings: string[]
}

/**
 * Fetches a page and checks that it is Markdown (Site Profiles "Pages"): asked for with `Accept: text/markdown`, the
 * answer must be `text/markdown`, or `text/plain` at an address ending in `.md`. HTML is never a page.
 */
export async function checkPage(url: string, origin: string): Promise<CheckResult<PageCheck>> {
  const u = checkUrl(url)
  if (typeof u == 'string') return { ok: false, reason: u }
  const r = await fetchDoc(u.href, PAGE_ACCEPT, origin)
  if (!r.ok) return r
  const doc = r.doc
  if (doc.status == 404 || doc.status == 410) return { ok: false, reason: "There's no page at this address (it answers “not found”)." }
  if (doc.status == 406) return { ok: false, reason: "The server can't send this page as Markdown (it answers “not acceptable”)." }
  if (doc.status != 200) return { ok: false, reason: `The server answered with an error (HTTP ${doc.status}).` }
  const type = mediaType(doc)
  const markdown = type == 'text/markdown' || type == 'text/x-markdown' || type == 'text/plain' && /\.(md|markdown)$/i.test(new URL(doc.url).pathname)
  if (!markdown) return {
    ok: false, reason: type == 'text/html' || type == 'application/xhtml+xml'
      ? 'The server sends a web page (HTML), not Markdown. Pages must be Markdown files: publish the page as Markdown with your CMS, or make the server send Markdown when asked for text/markdown.'
      : `The server sends ${type || 'something without a type'}, not Markdown (text/markdown).`,
  }
  if (doc.text == undefined) return { ok: false, reason: doc.bodyError ?? "The page couldn't be read." }
  const warnings: string[] = []
  if (doc.url != u.href) warnings.push(`The address redirects to ${doc.url}; Masthead links that one.`)
  if (!doc.url.startsWith('https:')) warnings.push("The page is served over plain HTTP. Readers on secure pages can't load it.")
  if (!corsAllowed(doc, origin)) warnings.push("The page doesn't allow other websites to read it (no Access-Control-Allow-Origin header), so readers that run in the browser can't show it.")
  const heading = /^#{1,6}[ \t]+(.+?)[ \t#]*$/m.exec(doc.text)?.[1]?.trim()
  return { ok: true, url: doc.url, heading: heading ? sanitizeText(heading, 200) : undefined, warnings }
}
