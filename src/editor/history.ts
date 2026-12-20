import { type Env, type Settings, site } from '../env'
import { Conflict, history as versions, pathOf, SITE_KEYS, writeFile } from '../files'
import { field, HttpError, methodNotAllowed, readForm, seeOther } from '../http'
import { escapeHtml as h, actionButton, alert, page, status, when } from '../pages'
import type { Member, Permission } from '../site'
import { can, doneMessage, signedIn, type Ctx } from './common'

/**
 * /history: the earlier versions of the four files. Every write keeps the version it replaces, so restoring is just
 * another write: the version that was current goes into the history too, and nothing is lost.
 */

/** Who may restore a file: who may change it. host-meta.json holds everything, so only admins (settings). */
const PERMISSION: Record<string, Permission> = {
  'host-meta.json': 'settings', 'about.md': 'profile', 'contact.vcf': 'profile', 'following.opml': 'blogroll',
}

const VERSION_KEY = /^history\/([\w.-]+)\/\d{15}-[\w-]+$/

/** The file of a history key, if it is one. */
function fileOf(versionKey: string): string | undefined {
  const key = VERSION_KEY.exec(versionKey)?.[1]
  return key && SITE_KEYS.includes(key) ? key : undefined
}

async function names(env: Env) {
  const members = await site(env).members()
  return (id: string) => members.find(m => m.id == id)?.name ?? (id ? 'a former member' : 'unknown')
}

async function historyPage(c: Ctx, o: { message?: string; error?: string } = {}): Promise<Response> {
  const name = await names(c.env)
  const sections = await Promise.all(SITE_KEYS.map(async key => {
    const cur = await c.env.FILES.head(key)
    const list = await versions(c.env, key)
    const restore = can(c.member, PERMISSION[key]!)
    return `<section>
<h2>${h(pathOf(key))}</h2>
${cur ? `<p>Current version: ${when(cur.uploaded)}, by ${h(name(cur.customMetadata?.by ?? ''))}.</p>` : '<p>Masthead has no copy of this file.</p>'}
${list.length ? `<table>
<thead><tr><th scope="col">Replaced version, written</th><th scope="col">By</th><th scope="col">Actions</th></tr></thead>
<tbody>
${list.map(v => `<tr><td>${v.uploaded ? when(v.uploaded) : 'unknown'}</td><td>${h(name(v.by))}</td><td><a href="/history/version?key=${encodeURIComponent(v.key)}">View</a>${restore ? actionButton('/history', 'restore', 'Restore', { version: v.key }) : ''}</td></tr>`).join('\n')}
</tbody>
</table>` : '<p>No earlier versions.</p>'}
</section>`
  }))
  return page(c.s, 'History', `<h1>History</h1>
<p>Masthead keeps the last 50 versions of each file. Restoring a version makes it the current one; the version it replaces is kept here too.</p>
${status(o.message)}
${alert(o.error)}
${sections.join('\n')}
${await activity(c)}`, { member: c.member, current: '/history', status: o.error ? 400 : 200 })
}

const ACTIVITY_PAGE = 100

/** The audit log: who did what, for a year. `?before=<id>` pages back. */
async function activity(c: Ctx) {
  const before = Number(c.url.searchParams.get('before')) || undefined
  const log = await site(c.env).auditLog(ACTIVITY_PAGE, before)
  return `<section id="activity">
<h2>Activity</h2>
<p>What members did in the last year.</p>
${log.length ? `<table>
<thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th></tr></thead>
<tbody>
${log.map(e => `<tr><td>${when(e.at)}</td><td>${h(e.memberName)}</td><td>${h([e.action, e.object].filter(Boolean).join(' '))}</td></tr>`).join('\n')}
</tbody>
</table>
${log.length == ACTIVITY_PAGE ? `<p><a href="/history?before=${log.at(-1)!.id}#activity">Older</a></p>` : ''}` : '<p>Nothing yet.</p>'}
</section>`
}

export const history = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, undefined, async c => {
  if (req.method == 'GET' || req.method == 'HEAD') return historyPage(c, { message: doneMessage(c.url, { restored: 'Restored.' }) })
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  const form = await readForm(req)
  const version = field(form, 'version')
  const key = fileOf(version)
  if (field(form, 'action') != 'restore' || !key) return historyPage(c, { error: 'There is no such version.' })
  if (!can(c.member, PERMISSION[key]!)) return notAllowed(s, c.member)
  const obj = await env.FILES.get(version)
  if (!obj) return historyPage(c, { error: 'This version is gone: only the last 50 are kept.' })
  const cur = await env.FILES.head(key)
  try {
    await writeFile(env, key, new Uint8Array(await obj.arrayBuffer()), { etag: cur?.httpEtag ?? null, by: c.member.id, action: 'restored' })
  } catch (e) {
    if (!(e instanceof Conflict)) throw e
    return historyPage(c, { error: 'The file changed while it was being restored. Check the history and try again.' })
  }
  return seeOther('/history?done=restored')
})

const notAllowed = (s: Settings, member: Member) =>
  page(s, 'Not allowed', `<h1>Not allowed</h1>\n${alert('Your role in Masthead doesn\'t allow restoring this file. Ask an admin.')}`, { member, status: 403 })

/** /history/version?key=…: one earlier version, as text. */
export const historyVersion = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, undefined, async c => {
  if (req.method != 'GET' && req.method != 'HEAD') return methodNotAllowed('GET').response()
  const version = c.url.searchParams.get('key') ?? ''
  const key = fileOf(version)
  const obj = key && await env.FILES.get(version)
  if (!obj) throw new HttpError(404, 'not_found', 'There is no such version')
  const name = await names(env)
  return page(s, `Version of ${pathOf(key)}`, `<h1>${h(pathOf(key))}</h1>
<p>Written ${obj.customMetadata?.uploaded ? when(obj.customMetadata.uploaded) : 'at an unknown time'}, by ${h(name(obj.customMetadata?.by ?? ''))}.</p>
${can(c.member, PERMISSION[key]!) ? actionButton('/history', 'restore', 'Restore this version', { version }) : ''}
<pre>${h(await obj.text())}</pre>
<p><a href="/history">Back to the history</a></p>`, { member: c.member, current: '/history' })
})
