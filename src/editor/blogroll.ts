import { mentionEndpoint } from '../checks'
import { findFeed } from '../discover'
import type { Env, Settings } from '../env'
import { modifyText, readText } from '../files'
import { field, methodNotAllowed, readForm, seeOther } from '../http'
import { addEntry, blogroll as entriesOf, moveEntry, newOpml, OpmlError, parseOpml, removeEntry, serializeOpml } from '../opml'
import { escapeHtml as h, actionButton, alert, extLink, page, status } from '../pages'
import type { XmlDocument } from '../xml'
import { brokenFile, doneMessage, signedIn, type Ctx } from './common'

/**
 * /blogroll: following.opml (FollowSpec), the sites the organization recommends. Entries are added by the address of a
 * feed or a website; Masthead finds the feed and its title. Outlines and attributes Masthead doesn't know stay as they are.
 */

export const FOLLOWING = 'following.opml'

async function listPage(c: Ctx, o: { message?: string; error?: string; url?: string; title?: string } = {}): Promise<Response> {
  const stored = await readText(c.env, FOLLOWING)
  let doc: XmlDocument | undefined
  try {
    doc = stored && parseOpml(stored.text)
  } catch (e) {
    if (e instanceof OpmlError) return brokenFile(c.s, c.member, `${e.message} Fix or restore it first.`)
    throw e
  }
  const entries = doc ? entriesOf(doc) : []
  const folders = new Set(entries.map(e => e.folder ?? ''))
  const rows = entries.map((e, i) => {
    const url = e.feedUrl ?? e.siteUrl!
    const sameFolder = (j: number) => entries[j] && (entries[j]!.folder ?? '') == (e.folder ?? '')
    return `<li>
<p><strong>${h(e.title)}</strong>${folders.size > 1 && e.folder ? ` <small>in ${h(e.folder)}</small>` : ''}<br>
${e.siteUrl ? extLink(e.siteUrl) : ''}${e.feedUrl ? ` <small>feed: ${extLink(e.feedUrl)}</small>` : ''}</p>
<div>
${actionButton('/blogroll', 'up', 'Up', { id: e.id, url }, sameFolder(i - 1) ? ` aria-label="Move ${h(e.title)} up"` : ' disabled')}
${actionButton('/blogroll', 'down', 'Down', { id: e.id, url }, sameFolder(i + 1) ? ` aria-label="Move ${h(e.title)} down"` : ' disabled')}
${actionButton('/blogroll', 'remove', 'Remove', { id: e.id, url })}
</div>
</li>`
  })
  return page(c.s, 'Blog roll', `<h1>Blog roll</h1>
<p>The sites the organization recommends: <a href="${h(c.s.siteOrigin)}/.well-known/following.opml">following.opml</a>. Readers offer to follow them.</p>
${status(o.message)}
${alert(o.error)}
${entries.length ? `<ol>\n${rows.join('\n')}\n</ol>` : '<p>The blog roll is empty.</p>'}
<form method="post" action="/blogroll">
<h2>Add a site</h2>
<input type="hidden" name="action" value="add">
<p><label>Feed or website address <input type="url" name="url" value="${h(o.url ?? '')}" required placeholder="https://"></label></p>
<p><label>Title <input name="title" value="${h(o.title ?? '')}" maxlength="200"></label><br><small>Empty: the feed's title.</small></p>
<p><button>Add</button></p>
</form>`, { member: c.member, current: '/blogroll', status: o.error ? 400 : 200 })
}

export const blogroll = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'blogroll', async c => {
  if (req.method == 'GET' || req.method == 'HEAD') return listPage(c, { message: doneMessage(c.url, { added: 'Added.', removed: 'Removed.', moved: 'Moved.' }) })
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  const form = await readForm(req)
  const action = field(form, 'action')
  const change = async (fn: (doc: XmlDocument) => void, done: string) => {
    try {
      await modifyText(env, FOLLOWING, text => {
        const doc = text == undefined ? newOpml(s.siteHost) : parseOpml(text)
        fn(doc)
        return serializeOpml(doc)
      }, c.member.id)
    } catch (e) {
      if (!(e instanceof OpmlError)) throw e
      return listPage(c, { error: e.message, url: field(form, 'url'), title: field(form, 'title') })
    }
    return seeOther(`/blogroll?done=${done}`)
  }

  const id = field(form, 'id'), url = field(form, 'url')
  switch (action) {
    case 'add': {
      const title = field(form, 'title')
      if (title.length > 200) return listPage(c, { error: 'The title may have at most 200 characters.', url, title })
      const r = await findFeed(url, s.mastheadOrigin, mentionEndpoint(s))
      if (!r.ok) return listPage(c, { error: r.reason, url, title })
      const siteUrl = r.site?.url ?? r.info?.homePage
      return change(doc => addEntry(doc, {
        title: title || r.info?.title || r.site?.title || new URL(siteUrl ?? r.url).host, feedUrl: r.url, siteUrl,
      }), 'added')
    }
    case 'remove': return change(doc => removeEntry(doc, id, url), 'removed')
    case 'up':
    case 'down': return change(doc => moveEntry(doc, id, url, action == 'up' ? -1 : 1), 'moved')
  }
  return listPage(c, { error: 'Unknown action.' })
})
