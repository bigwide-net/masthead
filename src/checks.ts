import { checkFeed, checkPage, type FeedHints } from './discover'
import type { Env, Settings } from './env'
import { type Link, readHostMeta } from './hostmeta'
import { type LinkKind, linksOf, PROP } from './links'

/**
 * The check of every feed and page that host-meta.json links: once a day from the Durable Object's alarm, and on
 * "Check now". It fetches each one as a reader would and records what is wrong, so the Feeds and Pages pages can show it.
 */

export const CHECK_INTERVAL = 24 * 3600_000
const PARALLEL = 4

export interface LinkCheck {
  kind: LinkKind
  href: string
  checkedAt: number
  ok: boolean
  /** Why it failed. */
  reason?: string
  warnings: string[]
}

/** Masthead's mention endpoint: a feed's `_mentions` should point there (phase 5). */
export const mentionEndpoint = (s: Settings) => `${s.mastheadOrigin}/mention`

const HINTS: [keyof FeedHints, string, string][] = [
  ['layout', PROP.layout, 'layout'], ['orientation', PROP.orientation, 'orientation'],
  ['posting', PROP.posting, 'posting'], ['postingVia', PROP.postingVia, 'posting-via'],
]

/** Where the link properties say something else than the feed itself (Site Profiles: they repeat the feed's hints). */
export function disagreements(props: Record<string, string | null> | undefined, hints: FeedHints): string[] {
  const out: string[] = []
  for (const [key, uri, label] of HINTS) {
    // List is the default. Only cards needs an explicit layout declaration.
    const normalize = (value: string | null | undefined) =>
      key == 'layout' && value != 'cards' ? undefined : value ?? undefined
    const link = normalize(props?.[uri]), feed = normalize(hints[key])
    if (link == feed) continue
    if (!link) out.push(`The feed says ${label} “${feed}”, but its link doesn't. Set ${label} to “${feed}”.`)
    else if (!feed) out.push(`The link says ${label} “${link}”, but the feed doesn't say so itself.`)
    else out.push(`The link says ${label} “${link}”, but the feed says “${feed}”.`)
  }
  return out
}

export async function checkLink(s: Settings, kind: LinkKind, link: Link): Promise<LinkCheck> {
  const href = link.href as string
  const base = { kind, href, checkedAt: Date.now() }
  if (kind == 'pages') {
    const r = await checkPage(href, s.mastheadOrigin)
    return r.ok ? { ...base, ok: true, warnings: r.warnings } : { ...base, ok: false, reason: r.reason, warnings: [] }
  }
  const r = await checkFeed(href, s.mastheadOrigin, mentionEndpoint(s))
  if (!r.ok) return { ...base, ok: false, reason: r.reason, warnings: [] }
  const warnings = [...r.warnings, ...r.info ? disagreements(link.properties, r.info.hints) : []]
  const access = link.properties?.[PROP.access]
  if (r.access && !access) warnings.push(`The feed needs an identity, but its link doesn't say so. Set access to “${r.access}”.`)
  return { ...base, ok: true, warnings }
}

/** Checks every feed and page, a few at a time. */
export async function checkAll(s: Settings, env: Env, kinds: LinkKind[] = ['feeds', 'pages']): Promise<LinkCheck[]> {
  const hm = await readHostMeta(env).catch(() => undefined)
  if (!hm) return []
  const todo = kinds.flatMap(kind => linksOf(hm.doc, kind).map(link => ({ kind, link })))
  const out: LinkCheck[] = []
  for (let i = 0; i < todo.length; i += PARALLEL)
    out.push(...await Promise.all(todo.slice(i, i + PARALLEL).map(t => checkLink(s, t.kind, t.link))))
  return out
}
