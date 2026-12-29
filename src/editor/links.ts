import { checkAll, checkLink, type LinkCheck, mentionEndpoint } from '../checks'
import { checkPage, findFeed, type FeedType } from '../discover'
import { type Env, type Settings, site } from '../env'
import { type HostMeta, type Link, readHostMeta, updateHostMeta } from '../hostmeta'
import { field, methodNotAllowed, readForm, seeOther } from '../http'
import { checkUrl } from '../fetching'
import { addLink, findLink, LinkError, type LinkKind, linksOf, linkTitle, moveLink, orderLinks, PROP, removeLink, updateLink } from '../links'
import { escapeHtml as h, actionButton, alert, extLink, page, select, status, warnings, when } from '../pages'
import { CONTROL, LANGUAGE } from '../profile'
import { doneMessage, signedIn, type Ctx } from './common'

/**
 * /feeds and /pages: the links of host-meta.json to the organization's feeds and Markdown pages. Masthead never writes
 * the feeds or pages themselves; it checks each before linking it, and once a day afterwards.
 */

const FEED_TYPES: [FeedType, string][] = [['application/rss+xml', 'RSS'], ['application/atom+xml', 'Atom'], ['application/feed+json', 'JSON Feed']]

type Kind = Exclude<LinkKind, 'links'>

/** The link properties the form edits, with their values; '' is the default, which isn't stored. */
const FEED_PROPS = [
  { name: 'access', uri: PROP.access, label: 'Access', options: [['', 'Public'], ['restricted', 'Restricted: only some domains'], ['personal', 'Personal: each domain its own version'], ['optional', 'Optional: a token changes it']] },
  { name: 'posting', uri: PROP.posting, label: 'Submissions', options: [['', 'No external submissions'], ['open', 'Open: everybody may submit posts'], ['restricted', 'Restricted: some domains may submit posts']],
    help: 'Whether other sites may submit posts to the feed (Feed Submissions).' },
  { name: 'layout', uri: PROP.layout, label: 'Layout', options: [['', 'List'], ['cards', 'Cards']],
    help: 'List: readers show the feed as regular posts. Cards: one photo or video per item, full-screen, with a grid of thumbnails (Card Feeds).' },
  { name: 'orientation', uri: PROP.orientation, label: 'Card orientation', options: [['', 'Not set'], ['portrait', 'Portrait'], ['landscape', 'Landscape']],
    help: 'What the media are made for: a phone held upright, or a wide screen. Without it, readers decide from the items.', cardsOnly: true },
] as const

/** The only posting mechanism Masthead knows: Feed Submissions. */
const POSTING_VIA = 'feed-submissions'

interface KindText {
  path: string
  title: string
  one: string
  intro: string
  addLabel: string
  permission: 'feeds' | 'pages'
}

const TEXT: Record<Kind, KindText> = {
  feeds: {
    path: '/feeds', title: 'Feeds', one: 'feed', permission: 'feeds', addLabel: 'Feed or website address',
    intro: 'The feeds of the organization, in the order readers show them. Add a feed by its address, or by the address of a website: Masthead takes the first feed the page links to. Add further feeds of a site by their own address.',
  },
  pages: {
    path: '/pages', title: 'Pages', one: 'page', permission: 'pages', addLabel: 'Address of the Markdown file',
    intro: 'Pages are Markdown files that your CMS publishes, e.g. an imprint or a “Join us” page. Masthead only links them; readers show each page with its own address.',
  },
}

const TITLE_LINE = /^\s*([\w-]+)\s*:\s*(.+?)\s*$/

/** Checks a default title and `lang: title` lines. Returns an error message, if there is one. */
export function checkTitles(title: string, other: string, max: number, what = 'title'): string | undefined {
  if (title.length > max || CONTROL.test(title)) return `The ${what} must be one line of at most ${max} characters.`
  for (const line of other.split(/\r?\n/).filter(l => l.trim())) {
    const m = TITLE_LINE.exec(line)
    if (!m || !LANGUAGE.test(m[1]!) || m[2]!.length > max) return `“${line.trim()}” isn't a ${what} in another language. Write one per line, like “de: Über uns”.`
  }
}

/** The `titles` of a link (RFC 7033): `default`, and one per language. */
export function titlesOf(title: string, other: string): Record<string, string> {
  const titles: Record<string, string> = {}
  if (title) titles.default = title
  for (const line of other.split(/\r?\n/)) {
    const m = TITLE_LINE.exec(line)
    if (m) titles[m[1]!] = m[2]!
  }
  return titles
}

/** The titles other than `default`, as `lang: title` lines for the form. */
export const otherTitles = (l: Link) => Object.entries(l.titles ?? {}).filter(([k]) => k != 'default').map(([k, v]) => `${k}: ${v}`).join('\n')

/** What the form says about a link. */
interface LinkInput {
  href: string
  title: string
  /** `lang: title` lines. */
  otherTitles: string
  type: string
  props: Record<string, string>
}

const emptyInput = (href: string, kind: Kind): LinkInput => ({ href, title: '', otherTitles: '', type: kind == 'pages' ? 'text/markdown' : '', props: {} })

const inputOf = (kind: Kind, l: Link): LinkInput => ({
  href: l.href as string,
  title: l.titles?.default ?? '',
  otherTitles: otherTitles(l),
  type: l.type ?? (kind == 'pages' ? 'text/markdown' : ''),
  props: Object.fromEntries(Object.entries(l.properties ?? {}).filter((e): e is [string, string] => typeof e[1] == 'string' && !(e[0] == PROP.layout && e[1] == 'list'))),
})

const PROP_NAMES: Record<Kind, [string, string][]> = {
  feeds: [...FEED_PROPS.map(p => [p.name, p.uri] as [string, string]), ['posting_via', PROP.postingVia]],
  pages: [['hidden', PROP.hidden], ['homepage', PROP.homepage]],
}

/** Reads the form. Returns the input, or an error message. */
function readInput(kind: Kind, form: FormData): { input: LinkInput; error?: string } {
  const input: LinkInput = { href: field(form, 'href'), title: field(form, 'title'), otherTitles: String(form.get('titles_other') ?? ''), type: field(form, 'type'), props: {} }
  const fail = (error: string) => ({ input, error })
  const titleError = checkTitles(input.title, input.otherTitles, 200)
  if (titleError) return fail(titleError)
  if (kind == 'feeds') {
    if (input.type && !FEED_TYPES.some(([t]) => t == input.type)) return fail('Choose the type of the feed.')
    for (const p of FEED_PROPS) {
      const v = field(form, p.name)
      // 'list' is the default: older forms and links may still say so.
      if (p.name == 'layout' && v == 'list') continue
      if (!p.options.some(([o]) => o == v)) return fail(`Choose one of the values of ${p.label}.`)
      if (v) input.props[p.uri] = v
    }
    if (input.props[PROP.layout] != 'cards') delete input.props[PROP.orientation]
    if (input.props[PROP.posting]) input.props[PROP.postingVia] = POSTING_VIA
  } else {
    input.type = 'text/markdown'
    if (field(form, 'hidden')) input.props[PROP.hidden] = 'true'
    if (field(form, 'homepage')) input.props[PROP.homepage] = 'true'
  }
  return { input }
}

/** The link's new type, titles and properties: those of the form, and the properties Masthead doesn't edit as they were. */
function fieldsOf(kind: Kind, input: LinkInput, old?: Link) {
  const titles = titlesOf(input.title, input.otherTitles)
  const edited = new Set(PROP_NAMES[kind].map(([, uri]) => uri))
  const properties: Record<string, string> = {}
  for (const [k, v] of Object.entries(old?.properties ?? {})) if (!edited.has(k) && typeof v == 'string') properties[k] = v
  Object.assign(properties, input.props)
  return { type: input.type || undefined, titles, properties }
}

function linkForm(c: Ctx, kind: Kind, input: LinkInput, o: { adding: boolean; error?: string; warnings?: string[]; note?: string }): Response {
  const t = TEXT[kind]
  const action = o.adding ? 'add' : 'save'
  const props = kind == 'feeds' ? `<fieldset>
<legend>Link properties</legend>
<p><label>Type ${select('type', input.type, [['', 'Not set'], ...FEED_TYPES])}</label></p>
${FEED_PROPS.map(p => `<p${'cardsOnly' in p ? ' class="cards-only"' : ''}><label>${p.label} ${select(p.name, input.props[p.uri] ?? '', p.options.map(([v, l]) => [v, l] as [string, string]))}</label>${'help' in p ? `<br><small>${p.help}</small>` : ''}</p>`).join('\n')}
<p><small>These repeat what the feed says itself (Restricted Feeds, Feed Submissions, Card Feeds), so readers know before they load it.</small></p>
</fieldset>` : `<fieldset>
<legend>Options</legend>
<p><label><input type="checkbox" name="hidden" value="true"${input.props[PROP.hidden] ? ' checked' : ''}> Hidden: the page has its address, but isn't listed (e.g. an imprint the footer links to)</label></p>
<p><label><input type="checkbox" name="homepage" value="true"${input.props[PROP.homepage] ? ' checked' : ''}> Home page: readers show it at the site's root instead of the main feed</label></p>
</fieldset>`
  return page(c.s, o.adding ? `Add a ${t.one}` : `Edit a ${t.one}`, `<h1>${o.adding ? `Add a ${t.one}` : `Edit a ${t.one}`}</h1>
<p>${extLink(input.href)}</p>
${status(o.note)}
${alert(o.error)}
${warnings(o.warnings)}
<form method="post" action="${t.path}">
<input type="hidden" name="action" value="${action}">
<input type="hidden" name="href" value="${h(input.href)}">
<p><label>Title <input name="title" value="${h(input.title)}" maxlength="200"></label></p>
<p><label>Titles in other languages <textarea name="titles_other" rows="3" placeholder="de: Über uns">${h(input.otherTitles)}</textarea></label><br><small>One per line: a language tag, a colon, the title.</small></p>
${props}
<p><button>${o.adding ? `Add the ${t.one}` : 'Save'}</button> <a href="${t.path}">Cancel</a></p>
</form>`, { member: c.member, current: t.path, status: o.error ? 400 : 200 })
}

// Checks stored before list became implicit contain plain text, not structured hints.
// Drop only the obsolete messages until the next check replaces them.
const defaultLayoutWarnings = new Set([
  "The link says layout “list”, but the feed doesn't say so itself.",
  "The feed says layout “list”, but its link doesn't. Set layout to “list”.",
])

async function savedChecks(env: Env, kind: Kind) {
  const checks = (await site(env).linkChecks()).filter(check => check.kind == kind)
  if (kind == 'feeds') {
    for (const check of checks) check.warnings = check.warnings.filter(w => !defaultLayoutWarnings.has(w))
  }
  return new Map(checks.map(check => [check.href, check]))
}

function checkSummary(check: LinkCheck | undefined): string {
  if (!check) return '<small>Not checked yet.</small>'
  const head = check.ok ? (check.warnings.length ? `⚠ ${check.warnings.length} warning${check.warnings.length == 1 ? '' : 's'}` : '✓ OK') : `✗ ${h(check.reason ?? 'Failed')}`
  return `<small>${head}, checked ${when(check.checkedAt)}</small>${warnings(check.warnings)}`
}

const propSummary = (kind: Kind, l: Link) => {
  const p = l.properties ?? {}
  const parts = kind == 'feeds'
    ? [FEED_TYPES.find(([t]) => t == l.type)?.[1], p[PROP.access] && `access: ${p[PROP.access]}`, p[PROP.posting] && `submissions: ${p[PROP.posting]}`,
      p[PROP.layout] == 'cards' && `cards${p[PROP.orientation] ? `, ${p[PROP.orientation]}` : ''}`]
    : [p[PROP.homepage] && 'home page', p[PROP.hidden] && 'hidden']
  return parts.filter(Boolean).join(' · ')
}

async function listPage(c: Ctx, kind: Kind, o: { message?: string; error?: string; url?: string } = {}): Promise<Response> {
  const t = TEXT[kind]
  const hm = await readHostMeta(c.env)
  const links = hm ? linksOf(hm.doc, kind) : []
  const checks = await savedChecks(c.env, kind)
  const rows = links.map((l, i) => {
    const href = l.href as string
    return `<li data-href="${h(href)}" draggable="true">
<p><strong>${h(linkTitle(l) ?? href)}</strong> ${extLink(href)}<br><small>${h(propSummary(kind, l))}</small></p>
${checkSummary(checks.get(href))}
<div>
${actionButton(t.path, 'edit', 'Edit', { href })}
${actionButton(t.path, 'up', 'Up', { href }, i ? ` aria-label="Move ${h(linkTitle(l) ?? href)} up"` : ' disabled')}
${actionButton(t.path, 'down', 'Down', { href }, i < links.length - 1 ? ` aria-label="Move ${h(linkTitle(l) ?? href)} down"` : ' disabled')}
${actionButton(t.path, 'remove', 'Remove', { href })}
</div>
</li>`
  })
  return page(c.s, t.title, `<h1>${t.title}</h1>
<p>${t.intro}</p>
${status(o.message)}
${alert(o.error)}
${links.length ? `<ol data-sortable="${t.path}">
${rows.join('\n')}
</ol>
<p><small>Drag the entries to change their order, or use Up and Down.</small></p>
${actionButton(t.path, 'check', 'Check now')}` : `<p>No ${t.one}s yet.</p>`}
<form method="post" action="${t.path}">
<h2>Add a ${t.one}</h2>
<input type="hidden" name="action" value="find">
<p><label>${t.addLabel} <input type="url" name="url" value="${h(o.url ?? '')}" required placeholder="https://"></label></p>
<p><button>Continue</button></p>
</form>`, { member: c.member, current: t.path, status: o.error ? 400 : 200 })
}

const DONE: Record<string, string> = { added: 'Added.', saved: 'Saved.', removed: 'Removed.', moved: 'Moved.', checked: 'Checked.' }

const linkPage = (kind: Kind) => (req: Request, s: Settings, env: Env) => signedIn(req, s, env, TEXT[kind].permission, async c => {
  const t = TEXT[kind]
  if (req.method == 'GET' || req.method == 'HEAD') return listPage(c, kind, { message: doneMessage(c.url, DONE) })
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  const form = await readForm(req)
  const action = field(form, 'action')
  const href = field(form, 'href')
  const change = async (fn: (doc: HostMeta) => void, done: string) => {
    try {
      await updateHostMeta(env, fn, c.member.id)
    } catch (e) {
      if (!(e instanceof LinkError)) throw e
      return listPage(c, kind, { error: e.message })
    }
    return seeOther(`${t.path}?done=${done}`)
  }

  switch (action) {
    case 'find': {
      const url = field(form, 'url')
      if (kind == 'feeds') {
        const r = await findFeed(url, s.mastheadOrigin, mentionEndpoint(s))
        if (!r.ok) return listPage(c, kind, { error: r.reason, url })
        const hm = await readHostMeta(env)
        if (hm && findLink(hm.doc, kind, r.url)) return listPage(c, kind, { error: `${r.url} is listed already.`, url })
        const input = emptyInput(r.url, kind)
        input.title = r.info?.title ?? ''
        if (r.info) input.type = r.info.type
        const hints = r.info?.hints ?? {}
        if (r.access) input.props[PROP.access] = r.access
        if (hints.posting) input.props[PROP.posting] = hints.posting
        if (hints.layout == 'cards') input.props[PROP.layout] = 'cards'
        if (hints.orientation) input.props[PROP.orientation] = hints.orientation
        const note = r.site ? `${r.site.title ?? r.site.url} links to this feed; it is the first one the page names.` : undefined
        return linkForm(c, kind, input, { adding: true, warnings: r.warnings, note })
      }
      const r = await checkPage(url, s.mastheadOrigin)
      if (!r.ok) return listPage(c, kind, { error: r.reason, url })
      const hm = await readHostMeta(env)
      if (hm && findLink(hm.doc, kind, r.url)) return listPage(c, kind, { error: `${r.url} is listed already.`, url })
      return linkForm(c, kind, { ...emptyInput(r.url, kind), title: r.heading ?? '' }, { adding: true, warnings: r.warnings })
    }
    case 'add':
    case 'save': {
      const { input, error } = readInput(kind, form)
      if (error) return linkForm(c, kind, input, { adding: action == 'add', error })
      // The address comes back from the form of the `find` step: it is checked again, as it is stored and published.
      if (action == 'add') {
        const u = checkUrl(input.href)
        if (typeof u == 'string') return listPage(c, kind, { error: u, url: input.href })
        input.href = u.href
      }
      const res = await change(doc => action == 'add'
        ? addLink(doc, kind, input.href, fieldsOf(kind, input))
        : updateLink(doc, kind, input.href, fieldsOf(kind, input, findLink(doc, kind, input.href))), action == 'add' ? 'added' : 'saved')
      if (res.status == 303) {
        // A fresh check, so the list shows at once what readers will have trouble with.
        const hm = await readHostMeta(env)
        const link = hm && findLink(hm.doc, kind, input.href)
        if (link) await site(env).saveLinkChecks([await checkLink(s, kind, link)], false)
      }
      return res
    }
    case 'edit': {
      const hm = await readHostMeta(env)
      const link = hm && findLink(hm.doc, kind, href)
      if (!link) return listPage(c, kind, { error: `${href} isn't listed (anymore).` })
      const check = (await savedChecks(env, kind)).get(href)
      return linkForm(c, kind, inputOf(kind, link), { adding: false, warnings: check?.warnings })
    }
    case 'remove': return change(doc => removeLink(doc, kind, href), 'removed')
    case 'up':
    case 'down': return change(doc => moveLink(doc, kind, href, action == 'up' ? -1 : 1), 'moved')
    case 'order': return change(doc => orderLinks(doc, kind, form.getAll('href').map(String)), 'moved')
    case 'check':
      await site(env).saveLinkChecks(await checkAll(s, env, [kind]), false)
      return seeOther(`${t.path}?done=checked`)
  }
  return listPage(c, kind, { error: 'Unknown action.' })
})

export const feeds = linkPage('feeds')
export const pages = linkPage('pages')
