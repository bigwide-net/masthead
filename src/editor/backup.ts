import { addBackup, BACKUP_REL, backupFile, backupUrl, backupUrls, domainOf, feedAddresses, feedLabel, formerProfiles, MAX_BACKUPS, MOVE_ACTIONS, moveChange, redirectProfile, removeBackup } from 'pups-ui'
import type { Env, Settings } from '../env'
import { type HostMeta, readHostMeta, updateHostMeta } from '../hostmeta'
import { field, methodNotAllowed, readForm, seeOther } from '../http'
import { LinkError } from '../links'
import { escapeHtml as h, alert, confirmForm, confirmNote, page, status } from '../pages'
import { confirmed, doneMessage, signedIn, type Ctx } from './common'

/**
 * /backup: the backup files of the site's domain (Site Profiles "Moving to another domain"), which are on other hosts
 * and lead readers to a new domain if this one is lost, and a generator for their content (masthead.js). Also the redirect
 * to a new domain, the former domains, and the former addresses of the feeds, for a move. Whoever controls these can lead the
 * site's followers away, so changes need the settings permission and a passkey.
 */

const PATH = '/backup'
const DONE = {
  redirected: 'This profile redirects now. Readers follow once the new domain names this one as a former domain.',
  stopped: 'This profile no longer redirects. Readers that have already followed it stay at the new domain.',
  former: 'Added. Readers that follow the former domain can move here now.', unformed: 'The former domain was removed.',
  replaced: 'Added. Readers that move here from the former domain replace the old feed with the new one.', unreplaced: 'The former address was removed.',
  added: 'Added. Readers remember the file once they have seen it here.', removed: 'Removed. Readers that know the file keep checking it for a year or longer.',
}
const MOVED = { add_former: 'former', remove_former: 'unformed', set_redirect: 'redirected', remove_redirect: 'stopped', add_replaced: 'replaced', remove_replaced: 'unreplaced' }

const generator = (host: string) => `<section aria-labelledby="generator" data-backup-generator>
<h2 id="generator">Make a backup file</h2>
<p>Save this as a file, for example <code>backup.json</code>, and upload it to the other service.</p>
<p><label>The domain the file is about <input name="subject" value="${h(host)}" spellcheck="false" autocapitalize="off"></label></p>
<p><label>Where the profile is now <input name="primary" value="${h(host)}" spellcheck="false" autocapitalize="off"></label><br><small>The same domain, as long as you have it. If you lose it, enter the new domain here, and replace the file.</small></p>
<pre data-backup-file>${h(backupFile(host))}</pre>
<p><button type="button" data-backup-copy>Copy</button> <button type="button" data-backup-download>Download</button></p>
<div data-backup-moved hidden>
<p>The new domain must confirm the move, for example under “Former domains” on its Backup page. Its <code>host-meta.json</code> needs this link:</p>
<pre></pre>
</div>
<noscript><p>Without JavaScript, change the domains in the text yourself.</p></noscript>
</section>`

const domainField = (label: string, value: string | undefined, placeholder: string, hint: string) =>
  `<p><label>${label} <input name="domain" value="${h(value ?? '')}" maxlength="300" required placeholder="${placeholder}" spellcheck="false" autocapitalize="off"></label><br><small>${hint}</small></p>\n`

/** What the forms of a move held, if it was refused. */
interface Entered { former?: string; newDomain?: string; feed?: string; oldFeed?: string }

/** The feeds that replace those of a former domain. */
function replacesSection(host: string, doc: HostMeta, o: Entered) {
  const feeds = feedAddresses(doc)
  return `<h2>Former addresses of the feeds</h2>
<p>If the feeds were on a former domain, add their old addresses. When readers move to ${h(host)}, they replace the old feeds with the new ones.</p>
${feeds.some(f => f.replaces.length) ? `<table>
<thead><tr><th>Feed</th><th>Former address</th><th>Actions</th></tr></thead>
<tbody>
${feeds.flatMap(f => f.replaces.map(url => `<tr><td>${h(f.title ?? f.url)}</td><td><code>${h(url)}</code></td><td>${confirmForm(PATH, 'remove_replaced', 'Remove', { feed: f.url, url })}</td></tr>`)).join('\n')}
</tbody>
</table>
` : ''}${feeds.length ? confirmForm(PATH, 'add_replaced', 'Add the address', {}, `<p><label>Feed <select name="feed">${feeds.map(f => `<option value="${h(f.url)}"${f.url == o.feed ? ' selected' : ''}>${h(feedLabel(f))}</option>`).join('')}</select></label></p>
<p><label>Its former address <input type="url" name="url" value="${h(o.oldFeed ?? '')}" maxlength="2048" required placeholder="https://old.example.com/feed.json"></label><br><small>Add its domain to the former domains, too: readers ignore the address otherwise.</small></p>\n`)
    : '<p>The site has no feeds yet. Add them on the Feeds page first.</p>'}`
}

/** The entries of a move to or from another domain. */
function moveSections(host: string, doc: HostMeta, o: Entered) {
  const redirect = redirectProfile(doc), formers = formerProfiles(doc)
  return `<h2>Move to another domain</h2>
${redirect ? `<p>This profile redirects to <strong>${h(domainOf(redirect))}</strong>. Keep ${h(host)} for at least a year, so that everybody's reader notices.</p>
${confirmForm(PATH, 'remove_redirect', 'Stop the redirect')}` : `<p>If the organization leaves ${h(host)} for another domain, its followers can come along. Set up the new domain first, and add ${h(host)} to its former domains: without that, nobody is moved.</p>`}
${confirmForm(PATH, 'set_redirect', 'Redirect to this domain', {}, domainField('New domain', o.newDomain, 'new.example.com', 'If there are backup files, change them to the new domain, too. Readers warn the followers if the files and the redirect disagree.'))}
<h2>Former domains</h2>
${formers.length ? `<table>
<thead><tr><th>Domain</th><th>Actions</th></tr></thead>
<tbody>
${formers.map(f => `<tr><td><code>${h(domainOf(f))}</code></td><td>${confirmForm(PATH, 'remove_former', 'Remove', { domain: f })}</td></tr>`).join('\n')}
</tbody>
</table>` : `<p>Was this profile at another domain before? Add it here to confirm the move to ${h(host)}.</p>`}
${confirmForm(PATH, 'add_former', 'Add the domain', {}, domainField('Former domain', o.former, 'old.example.com', `The old domain must redirect here, or its backup file must name ${h(host)}.`))}
${replacesSection(host, doc, o)}`
}

async function backupPage(c: Ctx, o: Entered & { message?: string; error?: string; url?: string } = {}): Promise<Response> {
  const doc = (await readHostMeta(c.env))?.doc ?? {}
  const urls = backupUrls(doc)
  return page(c.s, 'Backup', `<h1>Backup</h1>
<p>If the organization ever loses <strong>${h(c.s.siteHost)}</strong>, a backup file tells its followers where to find it. It is a small file on another website. Readers remember its address, so set it up while the domain works: it can't help anyone who hasn't seen it before.</p>
${status(o.message)}
${alert(o.error)}
${confirmNote}
<h2>Backup files</h2>
${urls.length ? `<table>
<thead><tr><th>Address</th><th>Actions</th></tr></thead>
<tbody>
${urls.map(url => `<tr><td><code>${h(url)}</code></td><td>${confirmForm(PATH, 'remove', 'Remove', { url })}</td></tr>`).join('\n')}
</tbody>
</table>
<p><small>To change a file's address, add the new one first, and keep the old file and its entry here for a few months.</small></p>` : '<p>No backup file yet.</p>'}
${confirmForm(PATH, 'add', 'Add the file', {}, `<p><label>Address of the file <input type="url" name="url" value="${h(o.url ?? '')}" maxlength="2048" required placeholder="https://example.github.io/backup.json"></label><br><small>Put the file online first, on a service that doesn't depend on the domain, such as GitHub Pages. Only the organization should be able to change it.</small></p>\n`)}
${moveSections(c.s.siteHost, doc, o)}
${generator(c.s.siteHost)}`, { member: c.member, current: PATH, status: o.error ? 400 : 200 })
}

export const backup = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'settings', async c => {
  if (req.method == 'GET' || req.method == 'HEAD') return backupPage(c, { message: doneMessage(c.url, DONE) })
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  const form = await readForm(req)
  const action = field(form, 'action'), url = field(form, 'url'), domain = field(form, 'domain'), feed = field(form, 'feed')
  const fail = (error: string) => backupPage(c, { error, ...action == 'add' ? { url } : action == 'add_former' ? { former: domain } : action == 'set_redirect' ? { newDomain: domain } : action == 'add_replaced' ? { feed, oldFeed: url } : {} })
  const error = await confirmed(c, form)
  if (error) return fail(error)
  try {
    if (action == 'add') {
      const checked = backupUrl(url, s.siteHost)
      if ('error' in checked) return fail(checked.error)
      await updateHostMeta(env, doc => {
        if ((doc.links ?? []).filter(l => l.rel == BACKUP_REL).length >= MAX_BACKUPS) throw new LinkError(`At most ${MAX_BACKUPS} backup files are possible.`)
        if (!addBackup(doc, checked.url)) throw new LinkError(`${checked.url} is listed already.`)
      }, c.member.id)
      return seeOther(`${PATH}?done=added`)
    }
    if (action == 'remove') {
      await updateHostMeta(env, doc => {
        if (!removeBackup(doc, url)) throw new LinkError(`${url} isn't listed (anymore).`)
      }, c.member.id)
      return seeOther(`${PATH}?done=removed`)
    }
    const move = MOVE_ACTIONS.find(a => a == action)
    if (move) {
      const change = moveChange(move, move == 'add_replaced' || move == 'remove_replaced' ? `${feed} ${url}` : domain, s.siteHost)
      if ('error' in change) return fail(change.error)
      await updateHostMeta(env, doc => {
        const refused = change.refuse?.(doc)
        if (refused) throw new LinkError(refused)
        change.apply(doc)
      }, c.member.id)
      return seeOther(`${PATH}?done=${MOVED[move]}`)
    }
  } catch (e) {
    if (!(e instanceof LinkError)) throw e
    return fail(e.message)
  }
  return fail('Unknown action.')
})
