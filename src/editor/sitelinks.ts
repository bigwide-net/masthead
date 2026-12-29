import type { Env, Settings } from '../env'
import { type HostMeta, type Link, readHostMeta, updateHostMeta } from '../hostmeta'
import { field, methodNotAllowed, readForm, seeOther } from '../http'
import { addLink, findLink, LinkError, linksOf, linkTitle, moveLink, orderLinks, PROFILE_LINK_REL, profileOrigin, removeLink, updateLink, WEB_LINK_REL } from '../links'
import { escapeHtml as h, actionButton, alert, extLink, page, status } from '../pages'
import { checkTitles, otherTitles, titlesOf } from './links'
import { doneMessage, signedIn, type Ctx } from './common'

/**
 * /links: the site's links (Site Profiles "Links"), shown by readers below the summary. Web links lead to web pages,
 * e.g. a shop or a donation page; profile links to the profile of another domain, e.g. the club that runs the site.
 * Both kinds form one list. Masthead doesn't fetch them: a link is the site's word.
 */

const MAX_LABEL = 100
const PATH = '/links'

interface LinkInput {
  rel: string
  href: string
  label: string
  otherLabels: string
}

const isProfile = (rel: string) => rel == PROFILE_LINK_REL
const domainOf = (href: string) => new URL(href).host

/** How readers show it: the label, or for a profile link, the label in front of the domain. */
export function shownLink(l: Link): string {
  const href = l.href as string, label = linkTitle(l)
  if (!isProfile(l.rel)) return extLink(href, label ?? href)
  const domain = /^https?:\/\//.test(href) ? domainOf(href) : href
  return `${label ? `${h(label)}: ` : ''}${extLink(href, domain)}`
}

function linkForm(c: Ctx, input: LinkInput, o: { adding: boolean; error?: string }): Response {
  const kindChoice = (rel: string, label: string, hint: string) =>
    `<p><label><input type="radio" name="rel" value="${rel}"${input.rel == rel ? ' checked' : ''}> ${label}</label><br><small>${hint}</small></p>`
  return page(c.s, o.adding ? 'Add a link' : 'Edit a link', `<h1>${o.adding ? 'Add a link' : 'Edit a link'}</h1>
${alert(o.error)}
<form method="post" action="${PATH}">
<input type="hidden" name="action" value="${o.adding ? 'add' : 'save'}">
${o.adding ? `<fieldset>
<legend>Kind of link</legend>
${kindChoice(WEB_LINK_REL, 'Web page', 'A page for a browser, e.g. a shop, a donation page or the rules of a forum.')}
${kindChoice(PROFILE_LINK_REL, 'Profile of another domain', 'Readers show that domain\'s profile, e.g. the publication someone writes for or the company behind an app.')}
</fieldset>
<p><label>Address or domain <input name="href" value="${h(input.href)}" required placeholder="https://"></label></p>`
    : `<input type="hidden" name="href" value="${h(input.href)}"><input type="hidden" name="rel" value="${h(input.rel)}">
<p>${isProfile(input.rel) ? 'Profile of' : 'Web page'}: ${extLink(input.href)}</p>`}
<p><label>Label <input name="title" value="${h(input.label)}" maxlength="${MAX_LABEL}"></label><br><small>A few words. A web link without a label shows its address; a profile link's label is shown in front of the domain, e.g. “Editor at”.</small></p>
<p><label>Labels in other languages <textarea name="titles_other" rows="3" placeholder="de: Redakteur bei">${h(input.otherLabels)}</textarea></label><br><small>One per line: a language tag, a colon, the label.</small></p>
<p><button>${o.adding ? 'Add the link' : 'Save'}</button> <a href="${PATH}">Cancel</a></p>
</form>`, { member: c.member, current: PATH, status: o.error ? 400 : 200 })
}

async function listPage(c: Ctx, o: { message?: string; error?: string } = {}): Promise<Response> {
  const hm = await readHostMeta(c.env)
  const links = hm ? linksOf(hm.doc, 'links') : []
  const rows = links.map((l, i) => {
    const href = l.href as string, name = linkTitle(l) ?? href
    return `<li data-href="${h(href)}" draggable="true">
<p>${shownLink(l)}<br><small>${isProfile(l.rel) ? 'Profile link' : 'Web link'}</small></p>
<div>
${actionButton(PATH, 'edit', 'Edit', { href })}
${actionButton(PATH, 'up', 'Up', { href }, i ? ` aria-label="Move ${h(name)} up"` : ' disabled')}
${actionButton(PATH, 'down', 'Down', { href }, i < links.length - 1 ? ` aria-label="Move ${h(name)} down"` : ' disabled')}
${actionButton(PATH, 'remove', 'Remove', { href })}
</div>
</li>`
  })
  return page(c.s, 'Links', `<h1>Links</h1>
<p>The places the organization wants its visitors to find: its other web pages, and the profiles of other domains. Readers show them below the summary, in this order. The feeds and pages have pages of their own, and the sites you recommend belong in the blog roll.</p>
${status(o.message)}
${alert(o.error)}
${links.length ? `<ol data-sortable="${PATH}">
${rows.join('\n')}
</ol>
<p><small>Drag the entries to change their order, or use Up and Down.</small></p>` : '<p>No links yet.</p>'}
${actionButton(PATH, 'new', 'Add a link')}`, { member: c.member, current: PATH, status: o.error ? 400 : 200 })
}

/** Reads and checks the form. The href is normalized: an absolute web address, or a profile's origin. */
function readInput(c: Ctx, form: FormData, doc: HostMeta | undefined, adding: boolean): { input: LinkInput; error?: string } {
  const input: LinkInput = { rel: field(form, 'rel'), href: field(form, 'href'), label: field(form, 'title'), otherLabels: String(form.get('titles_other') ?? '') }
  const fail = (error: string) => ({ input, error })
  if (input.rel != WEB_LINK_REL && input.rel != PROFILE_LINK_REL) return fail('Choose the kind of link.')
  const titleError = checkTitles(input.label, input.otherLabels, MAX_LABEL, 'label')
  if (titleError) return fail(titleError)
  if (!adding) return { input }
  if (isProfile(input.rel)) {
    const origin = profileOrigin(input.href)
    if (!origin) return fail(`“${input.href}” isn't a domain, e.g. club.example.org.`)
    if (domainOf(origin) == c.s.siteHost) return fail('This is the site\'s own domain.')
    input.href = origin
  } else {
    let u: URL
    try {
      u = new URL(input.href)
    } catch {
      return fail(`“${input.href}” isn't a web address. Write it with https://.`)
    }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return fail('A web link needs an address that starts with https:// or http://, without a user name or password.')
    input.href = u.href
  }
  if (doc && (['feeds', 'pages'] as const).some(k => findLink(doc, k, input.href)))
    return fail('This address is one of the site\'s feeds or pages, which readers list already.')
  if (doc && findLink(doc, 'links', input.href)) return fail(`${input.href} is listed already.`)
  return { input }
}

export const siteLinks = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'profile', async c => {
  if (req.method == 'GET' || req.method == 'HEAD') return listPage(c, { message: doneMessage(c.url, { added: 'Added.', saved: 'Saved.', removed: 'Removed.', moved: 'Moved.' }) })
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  const form = await readForm(req)
  const action = field(form, 'action'), href = field(form, 'href')
  const change = async (fn: (doc: HostMeta) => void, done: string) => {
    try {
      await updateHostMeta(env, fn, c.member.id)
    } catch (e) {
      if (!(e instanceof LinkError)) throw e
      return listPage(c, { error: e.message })
    }
    return seeOther(`${PATH}?done=${done}`)
  }

  switch (action) {
    case 'new': return linkForm(c, { rel: WEB_LINK_REL, href: '', label: '', otherLabels: '' }, { adding: true })
    case 'add':
    case 'save': {
      const hm = await readHostMeta(env)
      const { input, error } = readInput(c, form, hm?.doc, action == 'add')
      if (error) return linkForm(c, input, { adding: action == 'add', error })
      const fields = (old?: Link) => ({
        rel: input.rel, type: isProfile(input.rel) ? undefined : old?.type ?? 'text/html',
        titles: titlesOf(input.label, input.otherLabels), properties: old?.properties as Record<string, string> | undefined,
      })
      return change(doc => action == 'add' ? addLink(doc, 'links', input.href, fields())
        : updateLink(doc, 'links', input.href, fields(findLink(doc, 'links', input.href))), action == 'add' ? 'added' : 'saved')
    }
    case 'edit': {
      const hm = await readHostMeta(env)
      const link = hm && findLink(hm.doc, 'links', href)
      if (!link) return listPage(c, { error: `${href} isn't listed (anymore).` })
      return linkForm(c, { rel: link.rel, href, label: link.titles?.default ?? '', otherLabels: otherTitles(link) }, { adding: false })
    }
    case 'remove': return change(doc => removeLink(doc, 'links', href), 'removed')
    case 'up':
    case 'down': return change(doc => moveLink(doc, 'links', href, action == 'up' ? -1 : 1), 'moved')
    case 'order': return change(doc => orderLinks(doc, 'links', form.getAll('href').map(String)), 'moved')
  }
  return listPage(c, { error: 'Unknown action.' })
})
