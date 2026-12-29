import { type Mention, plainText, splitRef } from 'pups-inbox'
import { checkUrl } from './fetching'
import { isCleanUrlString, sanitizeText } from 'pups-ui'

/**
 * Mentions of the site (Mentions) and who gets them (CONCEPT.md "Mentions and forwarding"). This module has the parts
 * without storage: recipients, rules and their matching, and what an email or webhook says. The Durable Object keeps
 * them, and the queue (mentionstore.ts).
 */

export const MENTION_PATH = '/mention'

/** Big Wide accounts get the webmention relayed with `via`, and verify it themselves; email and webhooks get verified mentions. */
export type RecipientKind = 'email' | 'webhook' | 'account'
/** How a webhook's body looks: Masthead's JSON, or the message formats of Slack and Discord incoming webhooks. */
export const WEBHOOK_FORMATS = { json: 'JSON (Masthead)', slack: 'Slack', discord: 'Discord' } as const
export type WebhookFormat = keyof typeof WEBHOOK_FORMATS

export interface Recipient {
  id: string
  kind: RecipientKind
  /** The email address, the webhook's URL (a secret: Slack's and Discord's URLs are their only key), or the account's host. */
  address: string
  format?: WebhookFormat
  /**
   * An email address confirms with a link first; webhooks are confirmed when added; an account once a probe shows that
   * it accepts mentions forwarded by the site.
   */
  confirmed: boolean
  createdAt: number
  /** The last delivery failed for good: when and why. */
  failing?: { at: number; reason: string }
}

/** Which mentions a rule takes. All need only the target: no fetch. */
export type Condition = 'all' | 'name' | 'posts' | 'feed'

export interface Rule {
  id: string
  condition: Condition
  /** For `feed`: responses to the posts of this feed. */
  feed?: string
  recipients: string[]
}

/** A mention by name targets the site's root; a response to a post targets a feed item (`feed URL#id`). */
export const isByName = (target: string, siteOrigin: string) => target == `${siteOrigin}/`

export function matches(rule: Rule, target: string, siteOrigin: string): boolean {
  switch (rule.condition) {
    case 'all': return true
    case 'name': return isByName(target, siteOrigin)
    case 'posts': return target.includes('#')
    case 'feed': return target.includes('#') && splitRef(target)[0] == rule.feed
  }
}

/** The recipients of all matching rules, each once, in the order of the rules. */
export function recipientsFor(rules: Rule[], target: string, siteOrigin: string): string[] {
  return [...new Set(rules.filter(r => matches(r, target, siteOrigin)).flatMap(r => r.recipients))]
}

/** Recipients that get verified mentions: confirmed email addresses, and webhooks. */
export const verifiedPath = (r: Pick<Recipient, 'kind' | 'confirmed'>) => r.kind == 'webhook' || (r.kind == 'email' && r.confirmed)

/** Recipients that get webmentions relayed unchecked: confirmed Big Wide accounts. */
export const relayPath = (r: Pick<Recipient, 'kind' | 'confirmed'>) => r.kind == 'account' && r.confirmed

export const describeCondition = (r: Pick<Rule, 'condition' | 'feed'>, feedTitle = (href: string) => href) => ({
  all: 'All mentions', name: 'Mentions by name', posts: 'Responses to posts', feed: `Responses to posts of ${feedTitle(r.feed ?? '')}`,
})[r.condition]

/** How a recipient is shown: a webhook's URL only by its host, since the URL is its key. */
export const recipientLabel = (r: Pick<Recipient, 'kind' | 'address' | 'format'>) =>
  r.kind == 'email' ? r.address : r.kind == 'account' ? `@${r.address}` : `${WEBHOOK_FORMATS[r.format ?? 'json']} webhook at ${new URL(r.address).host}`

/**
 * A Big Wide account's host from what a member typed: `alice.example.net`, `@alice.example.net` or a URL. IDNs become
 * their ASCII form, as PUPS normalizes hosts.
 */
export function checkAccount(raw: string, siteHost: string): string | { error: string } {
  const s = raw.trim().replace(/^@/, '')
  let host: string
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`)
    if (u.username || u.password || u.port) return { error: 'Enter just the domain of the account, e.g. alice.example.net.' }
    host = u.hostname.toLowerCase()
  } catch {
    return { error: "This isn't a domain. Enter the account's domain, e.g. alice.example.net." }
  }
  if (!/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/.test(host)) return { error: 'The account must be a public domain, e.g. alice.example.net.' }
  if (host == siteHost) return { error: `${siteHost} is the site itself.` }
  return host
}

const EMAIL = /^[^\s@<>()[\]\\,;:"]{1,64}@([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/i

/** A valid email address, lowercased domain, or an error. */
export function checkEmail(raw: string): string | { error: string } {
  const s = raw.trim()
  if (s.length > 254 || !EMAIL.test(s)) return { error: "This isn't an email address." }
  const at = s.lastIndexOf('@')
  return s.slice(0, at) + s.slice(at).toLowerCase()
}

/** A webhook URL: https on a public host. */
export function checkWebhook(raw: string): string | { error: string } {
  const u = checkUrl(raw.trim())
  if (typeof u == 'string') return { error: u }
  if (u.protocol != 'https:') return { error: 'Webhooks must use https://.' }
  return u.href
}

// --- What recipients get -------------------------------------------------------------------------

/** What Masthead keeps of a verified mention until it is sent: no more than the message needs. */
export interface MentionSummary {
  id: string
  type: Mention['type']
  source: string
  target: string
  /** The post's own address, else the source. */
  url: string
  author?: string
  account?: string
  title?: string
  excerpt: string
}

const EXCERPT_CHARS = 280

export function summarize(m: Mention): MentionSummary {
  // Everything from the source post is cut and cleaned (single lines without control or invisible characters): it goes
  // into email subjects, chat messages and stored deliveries.
  const excerpt = sanitizeText(plainText(m.post), EXCERPT_CHARS) ?? ''
  const url = isCleanUrlString(m.post.url) && /^https?:\/\//i.test(m.post.url) ? m.post.url : m.source
  return {
    id: m.id, type: m.type, source: m.source, target: m.target, url, author: sanitizeText(m.author, 100), account: sanitizeText(m.account, 260),
    title: sanitizeText(m.post.title, 300), excerpt,
  }
}

const VERBS: Record<Mention['type'], string> = {
  mention: 'mentioned', reply: 'replied to a post of', share: 'shared a post of', quote: 'quoted a post of', link: 'linked to a post of',
}

/** "Bob (@bob.example) replied to a post of acme.example.org" */
const headline = (m: MentionSummary, siteHost: string) =>
  `${m.author ?? new URL(m.url).host}${m.account && m.account != `@${m.author}` ? ` (${m.account})` : ''} ${VERBS[m.type]} ${siteHost}`

/** What a delivery sends: a verified mention or its withdrawal (email, webhooks), or a relayed webmention (accounts). */
export type DeliveryEvent = 'mention' | 'withdrawn' | 'relay'

/** A webhook's JSON body. */
export function webhookBody(format: WebhookFormat, event: DeliveryEvent, m: MentionSummary, siteHost: string): unknown {
  if (format == 'json') return event == 'mention'
    ? { event, kind: m.type, id: m.id, site: siteHost, source: m.source, target: m.target, url: m.url, author: m.author ?? null, account: m.account ?? null,
        title: m.title ?? null, excerpt: m.excerpt }
    : { event, kind: m.type, id: m.id, site: siteHost, source: m.source, target: m.target }
  // Slack reads <…> as links and mentions (<!channel>, <https://x|label>): the values from the source must not make any.
  const e = format == 'slack' ? (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : (v: string) => v
  const text = event == 'mention'
    ? `${e(headline(m, siteHost))}:\n${m.excerpt ? `> ${e(m.excerpt)}\n` : ''}${e(m.url)}`
    : `Withdrawn: the post at ${e(m.url)} no longer ${m.type == 'mention' ? 'mentions' : 'responds to'} ${siteHost}.`
  return format == 'slack' ? { text } : { content: text.slice(0, 2000), allowed_mentions: { parse: [] } }
}

/** An email about a mention. Plain text only: no markup from the source reaches the mail. */
export function mentionEmail(m: MentionSummary, siteHost: string, mastheadOrigin: string) {
  const head = headline(m, siteHost)
  return {
    subject: head.length > 120 ? head.slice(0, 119) + '…' : head,
    text: `${head}:\n\n${m.title ? `${m.title}\n\n` : ''}${m.excerpt}\n\n${m.url}\n\n--\nMasthead for ${siteHost}. You get this because a member added this address `
      + `on the Mentions page: ${mastheadOrigin}/mentions`,
  }
}

export function confirmationEmail(siteHost: string, link: string) {
  return {
    subject: `Confirm mentions of ${siteHost}`,
    text: `A member of ${siteHost} wants this address to get the mentions of ${siteHost}: when someone mentions the site or replies to its posts.\n\n`
      + `To confirm, open this link within 7 days and press the button there:\n\n${link}\n\nIf you don't want them, ignore this email. You get nothing until you confirm.`
      + `\n\n--\nMasthead for ${siteHost}`,
  }
}
