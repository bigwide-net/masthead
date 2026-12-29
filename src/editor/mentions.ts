import { hashToken, randomToken } from 'pups-core'
import { answer, jsonResponse, MENTION_REL, ReceiverError, splitRef, webmentionParams } from 'pups-inbox'
import { type Env, type Settings, site } from '../env'
import { readHostMeta, updateHostMeta } from '../hostmeta'
import { checkOrigin, field, methodNotAllowed, preflight, readForm, seeOther } from '../http'
import { linksOf, linkTitle } from '../links'
import { mailConfigured, mailer } from '../mail'
import {
  checkAccount, checkEmail, checkWebhook, type Condition, confirmationEmail, describeCondition, MENTION_PATH, type Recipient, recipientLabel, type Rule,
  WEBHOOK_FORMATS, type WebhookFormat,
} from '../mentions'
import type { LogEntry } from '../mentionstore'
import { probe } from '../relay'
import { escapeHtml as h, alert, confirmForm, confirmNote, errorPage, extLink, page, select, status, when } from '../pages'
import { confirmed, doneMessage, signedIn, type Ctx } from './common'

/**
 * /mention: the site's webmention endpoint (Mentions). /mentions: the editor's page for it: the link in host-meta.json,
 * recipients, rules and the log. /confirm-email: where an email address confirms that it wants the mentions.
 */

// --- The endpoint ------------------------------------------------------------------------------------

/**
 * POST /mention: the cheap checks (the Mentions RFC allows them synchronously), then the Durable Object matches the
 * rules, applies the limits and queues a verification if an email or webhook recipient wants the mention. A forwarded
 * mention (`via`) is never forwarded again.
 */
export function mentionEndpoint(req: Request, s: Settings, env: Env): Promise<Response> {
  if (req.method == 'OPTIONS') return Promise.resolve(preflight('POST, OPTIONS'))
  return answer(async () => {
    const [source, target, via] = await webmentionParams(req)
    if (via != undefined) throw new ReceiverError(400, 'invalid_request', "Masthead doesn't take forwarded mentions (via): it would forward them again")
    if (!target.includes('#') && target != `${s.siteOrigin}/`)
      throw new ReceiverError(400, 'invalid_request', `target must be ${s.siteOrigin}/ or a feed item (feed URL + #id)`)
    // A response to a post must be to a post of one of the site's own feeds: Masthead relays only what concerns the site.
    if (target.includes('#')) {
      const hm = await readHostMeta(env)
      if (!hm || !linksOf(hm.doc, 'feeds').some(l => l.href == splitRef(target)[0]))
        throw new ReceiverError(400, 'invalid_request', "target is not an item of one of this site's feeds")
    }
    const a = await site(env).acceptMention(source, target)
    return jsonResponse({ message: a.message }, a.status, { 'Access-Control-Allow-Origin': '*', ...a.status == 429 ? { 'Retry-After': '60' } : {} })
  })
}

// --- The editor page ---------------------------------------------------------------------------------

const PATH = '/mentions'
const DONE: Record<string, string> = {
  receiving: 'host-meta.json links to Masthead now: mentions of the site come here.',
  stopped: 'host-meta.json no longer links to Masthead for mentions.',
  'email-added': 'The address was added. It gets mentions once it confirms with the link in the email Masthead sent it.',
  'webhook-added': 'The webhook was added.',
  'account-added': 'The test succeeded, and the account was added. Add it to a rule to relay mentions to it.',
  'account-unconfirmed': 'The account was added as not confirmed. Masthead tests it every day, and relays to it once the test succeeds.',
  'confirmation-sent': 'The confirmation email was sent again.',
  removed: 'The recipient was removed.',
  'rule-added': 'The rule was added.',
  'rule-removed': 'The rule was removed.',
}

const mentionUrl = (s: Settings) => `${s.mastheadOrigin}${MENTION_PATH}`

const recipientState = (r: Recipient) => r.kind == 'account' && !r.confirmed
  ? `Not confirmed: Masthead relays nothing to it until a probe succeeds (daily, or with Test again).${r.failing ? ` Last result: ${r.failing.reason}` : ''}`
  : r.failing ? `Failing since ${when(r.failing.at)}: ${r.failing.reason}`
  : r.confirmed ? 'Active' : 'Waiting for the address to confirm'

const STATUS: Record<string, string> = { waiting: 'waiting', sent: 'sent', failed: 'failed', cancelled: 'cancelled' }

function logRow(e: LogEntry, name: (id: string) => string) {
  const deliveries = e.deliveries.map(d => `${h(name(d.recipientId))}: ${d.event == 'withdrawn' ? 'withdrawal ' : d.event == 'relay' ? 'relay ' : ''}${STATUS[d.status]}`
    + `${d.status == 'waiting' && d.tries ? ` (tried ${d.tries}×${d.error ? `, ${h(d.error)}` : ''})` : d.status == 'failed' && d.error ? ` (${h(d.error)})` : ''}`)
  return `<tr><td>${when(e.at)}</td><td>${extLink(e.source)}</td><td>${e.target.includes('#') ? 'Response to a post' : 'Mention by name'}${e.kind ? ` (${h(e.kind)})` : ''}</td>
<td>${h(e.result)}${deliveries.length ? `<ul>${deliveries.map(d => `<li>${d}</li>`).join('')}</ul>` : ''}</td></tr>`
}

/** After a failed probe: the reason, and a button that adds the account anyway, as not confirmed. */
interface FailedProbe {
  host: string
  reason: string
}

async function mentionsPage(c: Ctx, o: { message?: string; error?: string; probe?: FailedProbe } = {}) {
  const db = site(c.env)
  const [recipients, rules, log, hm] = await Promise.all([db.recipients(), db.rules(), db.mentionLog(), readHostMeta(c.env)])
  const links = (hm?.doc.links ?? []).filter(l => l.rel == MENTION_REL)
  const ours = links.some(l => l.href == mentionUrl(c.s))
  const feeds = hm ? linksOf(hm.doc, 'feeds') : []
  const feedTitle = (href: string) => linkTitle(feeds.find(f => f.href == href) ?? { rel: '' }) ?? href
  const name = (id: string) => {
    const r = recipients.find(r => r.id == id)
    return r ? recipientLabel(r) : 'a removed recipient'
  }
  const mail = mailConfigured(c.env)

  const endpoint = ours
    ? `<p>Masthead receives the mentions of the site: host-meta.json links to <code>${h(mentionUrl(c.s))}</code>.</p>
${confirmForm(PATH, 'stop', 'Stop receiving mentions')}`
    : `${links.length ? `<p>host-meta.json links to another mention endpoint: <code>${h(String(links[0]!.href))}</code>. Mentions of the site go there, not to Masthead.</p>`
      : '<p>host-meta.json has no mention endpoint, so nobody can mention the site yet.</p>'}
${confirmForm(PATH, 'receive', links.length ? 'Receive them here instead' : 'Receive mentions')}`

  return page(c.s, 'Mentions', `<h1>Mentions</h1>
<p>When someone mentions ${h(c.s.siteHost)} by name or responds to one of its posts, Masthead tells the recipients of the rules that match.
Big Wide accounts get the webmention relayed as it came, with <code>via=${h(c.s.siteOrigin)}/</code>, and check it themselves.
For email addresses and webhooks, Masthead checks every mention first: it fetches the post and makes sure that it really mentions the site or responds to a post of a feed of the site.</p>
${status(o.message)}
${alert(o.error)}
${o.probe ? `<section aria-label="Test failed">
${alert(o.probe.reason)}
<p>You can add @${h(o.probe.host)} anyway, e.g. before its owner has added ${h(c.s.siteHost)}. It is then <em>not confirmed</em>: Masthead relays nothing to it, and tests it again every day until the test succeeds.</p>
${confirmForm(PATH, 'add-account-anyway', `Add @${o.probe.host} anyway`, { account: o.probe.host })}
</section>` : ''}
${confirmNote}
<section>
<h2>Endpoint</h2>
${endpoint}
</section>
<section>
<h2>Recipients</h2>
${recipients.length ? `<table>
<thead><tr><th scope="col">Recipient</th><th scope="col">State</th><th scope="col">Actions</th></tr></thead>
<tbody>
${recipients.map(r => `<tr><th scope="row">${h(recipientLabel(r))}</th><td>${h(recipientState(r))}</td>
<td>${r.kind == 'email' && !r.confirmed ? confirmForm(PATH, 'resend', 'Send the confirmation again', { recipient: r.id }) : ''}${r.kind == 'webhook' ? confirmForm(PATH, 'test', 'Send a test', { recipient: r.id }) : ''}${r.kind == 'account' ? confirmForm(PATH, 'reprobe', 'Test again', { recipient: r.id }) : ''}${confirmForm(PATH, 'remove-recipient', 'Remove', { recipient: r.id })}</td></tr>`).join('\n')}
</tbody>
</table>` : '<p>No recipients yet.</p>'}
<h3>Add a Big Wide account</h3>
<p>A person's domain, e.g. a PUPS server or a Downread id. Masthead tests it first: its owner must have added ${h(c.s.siteHost)} to the sites that may forward mentions to them.</p>
${confirmForm(PATH, 'add-account', 'Test and add the account', {}, '<p><label>Account <input name="account" maxlength="253" placeholder="alice.example.net" required></label></p>\n')}
<h3>Add an email address</h3>
${mail ? `<p>Masthead sends the address a link to confirm first. Until then, it gets nothing.</p>
${confirmForm(PATH, 'add-email', 'Add the address', {}, '<p><label>Email address <input type="email" name="email" maxlength="254" required></label></p>\n')}`
    : '<p>Email isn\'t set up for this Masthead: it needs the <code>EMAIL</code> binding of Cloudflare Email Service and <code>MAIL_FROM</code>. See the README.</p>'}
<h3>Add a webhook</h3>
<p>An incoming webhook of Slack, Discord or another service. Its address is its key: Masthead shows only its host afterwards.</p>
${confirmForm(PATH, 'add-webhook', 'Add the webhook', {}, `<p><label>Webhook address <input type="url" name="url" maxlength="2048" required></label></p>
<p><label>Format ${select('format', 'slack', Object.entries(WEBHOOK_FORMATS))}</label></p>
`)}
</section>
<section>
<h2>Rules</h2>
<p>Each mention goes to the recipients of every rule that matches it, each recipient once.</p>
${rules.length ? `<table>
<thead><tr><th scope="col">Mentions</th><th scope="col">Go to</th><th scope="col">Actions</th></tr></thead>
<tbody>
${rules.map(r => `<tr><th scope="row">${h(describeCondition(r, feedTitle))}</th><td>${r.recipients.map(id => h(name(id))).join(', ')}</td>
<td>${confirmForm(PATH, 'remove-rule', 'Remove', { rule: r.id })}</td></tr>`).join('\n')}
</tbody>
</table>` : '<p>No rules yet: mentions go to nobody.</p>'}
${recipients.length ? `<h3>Add a rule</h3>
${confirmForm(PATH, 'add-rule', 'Add the rule', {}, `<fieldset>
<legend>Which mentions</legend>
<p><label><input type="radio" name="condition" value="all" checked> All mentions</label></p>
<p><label><input type="radio" name="condition" value="name"> Mentions by name (@${h(c.s.siteHost)})</label></p>
<p><label><input type="radio" name="condition" value="posts"> Responses to posts: replies, shares, quotes and links</label></p>
${feeds.length ? `<p><label><input type="radio" name="condition" value="feed"> Responses to posts of this feed:</label> ${select('feed', feeds[0]!.href!, feeds.map(f => [f.href!, linkTitle(f) ?? f.href!]))}</p>` : ''}
</fieldset>
<fieldset>
<legend>Recipients</legend>
${recipients.map(r => `<p><label><input type="checkbox" name="recipient" value="${h(r.id)}"> ${h(recipientLabel(r))}</label></p>`).join('\n')}
</fieldset>
`)}` : '<p>Add a recipient first, then a rule for it.</p>'}
</section>
<section>
<h2>Log</h2>
<p>The mentions of the last 30 days. Masthead keeps no copy of their content.</p>
${log.length ? `<table>
<thead><tr><th scope="col">Received</th><th scope="col">Source</th><th scope="col">Kind</th><th scope="col">Result</th></tr></thead>
<tbody>
${log.map(e => logRow(e, name)).join('\n')}
</tbody>
</table>` : '<p>No mentions yet.</p>'}
</section>`, { member: c.member, current: PATH, status: o.error ? 400 : 200 })
}

/** Sends an address the link that confirms it. Returns an error message if the mail couldn't be sent. */
async function sendConfirmation(c: Ctx, to: string, token: string): Promise<string | undefined> {
  try {
    await mailer.send(c.env, { to, ...confirmationEmail(c.s.siteHost, `${c.s.mastheadOrigin}/confirm-email?t=${token}`) }, c.s.siteHost)
  } catch (e) {
    return `The confirmation email could not be sent: ${(e as Error).message}`
  }
}

export const mentions = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'mentions', async c => {
  if (req.method == 'GET' || req.method == 'HEAD') return mentionsPage(c, { message: doneMessage(c.url, DONE) })
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  const form = await readForm(req)
  const error = await confirmed(c, form)
  if (error) return mentionsPage(c, { error })
  const db = site(env)
  const recipient = (await db.recipients()).find(r => r.id == field(form, 'recipient'))

  switch (field(form, 'action')) {
    case 'receive':
      await updateHostMeta(env, doc => {
        doc.links = (doc.links ?? []).filter(l => l.rel != MENTION_REL)
        doc.links.push({ rel: MENTION_REL, href: mentionUrl(s) })
      }, c.member.id)
      return seeOther(`${PATH}?done=receiving`)
    case 'stop':
      await updateHostMeta(env, doc => {
        doc.links = (doc.links ?? []).filter(l => l.rel != MENTION_REL || l.href != mentionUrl(s))
      }, c.member.id)
      return seeOther(`${PATH}?done=stopped`)
    case 'add-email': {
      if (!mailConfigured(env)) return mentionsPage(c, { error: 'Email isn\'t set up for this Masthead.' })
      const email = checkEmail(field(form, 'email'))
      if (typeof email != 'string') return mentionsPage(c, email)
      const token = randomToken()
      const added = await db.addRecipient(c.member.id, 'email', email, email, { confirmHash: await hashToken(token) })
      if ('error' in added) return mentionsPage(c, added)
      const failed = await sendConfirmation(c, email, token)
      return failed ? mentionsPage(c, { error: `${failed} The address is on the list; send the confirmation again later.` }) : seeOther(`${PATH}?done=email-added`)
    }
    case 'add-account':
    case 'add-account-anyway': {
      const host = checkAccount(field(form, 'account'), s.siteHost)
      if (typeof host != 'string') return mentionsPage(c, host)
      if (field(form, 'action') == 'add-account-anyway') {
        const added = await db.addRecipient(c.member.id, 'account', host, `@${host}`, { confirmed: false })
        return 'error' in added ? mentionsPage(c, added) : seeOther(`${PATH}?done=account-unconfirmed`)
      }
      const p = await probe(s, host, randomToken(16), t => db.addProbe(t))
      if (!p.ok) return mentionsPage(c, { probe: { host, reason: p.reason } })
      const added = await db.addRecipient(c.member.id, 'account', host, `@${host}`, { confirmed: true, endpoint: p.endpoint })
      return 'error' in added ? mentionsPage(c, added) : seeOther(`${PATH}?done=account-added`)
    }
    case 'reprobe': {
      if (recipient?.kind != 'account') break
      const res = await db.reprobe(recipient.id)
      return mentionsPage(c, res.ok ? { message: `The test succeeded: Masthead relays mentions to @${recipient.address}.` } : { error: `The test failed. ${res.reason}` })
    }
    case 'add-webhook': {
      const url = checkWebhook(field(form, 'url'))
      if (typeof url != 'string') return mentionsPage(c, url)
      const format = field(form, 'format') as WebhookFormat
      if (!(format in WEBHOOK_FORMATS)) return mentionsPage(c, { error: 'Choose a format.' })
      const added = await db.addRecipient(c.member.id, 'webhook', url, recipientLabel({ kind: 'webhook', address: url, format }), { format })
      return 'error' in added ? mentionsPage(c, added) : seeOther(`${PATH}?done=webhook-added`)
    }
    case 'resend': {
      if (recipient?.kind != 'email' || recipient.confirmed) break
      const token = randomToken()
      await db.renewConfirmation(recipient.id, await hashToken(token))
      const failed = await sendConfirmation(c, recipient.address, token)
      return failed ? mentionsPage(c, { error: failed }) : seeOther(`${PATH}?done=confirmation-sent`)
    }
    case 'test': {
      if (recipient?.kind != 'webhook') break
      const res = await db.testWebhook(recipient.id)
      return mentionsPage(c, res.ok ? { message: 'The test message was sent.' } : { error: `The test failed. ${res.reason}` })
    }
    case 'remove-recipient':
      if (!recipient) break
      await db.removeRecipient(c.member.id, recipient.id, recipientLabel(recipient))
      return seeOther(`${PATH}?done=removed`)
    case 'add-rule': {
      const condition = field(form, 'condition') as Condition
      if (!['all', 'name', 'posts', 'feed'].includes(condition)) return mentionsPage(c, { error: 'Choose which mentions the rule takes.' })
      const hm = await readHostMeta(env)
      const feeds = hm ? linksOf(hm.doc, 'feeds') : []
      const feed = condition == 'feed' ? feeds.find(f => f.href == field(form, 'feed'))?.href : undefined
      if (condition == 'feed' && !feed) return mentionsPage(c, { error: 'Choose one of the site\'s feeds.' })
      const all = await db.recipients()
      const chosen = form.getAll('recipient').filter(id => all.some(r => r.id == id)) as string[]
      if (!chosen.length) return mentionsPage(c, { error: 'Choose at least one recipient.' })
      const rule: Omit<Rule, 'id'> = { condition, ...feed ? { feed } : {}, recipients: [...new Set(chosen)] }
      await db.addRule(c.member.id, rule, `${describeCondition(rule)} → ${rule.recipients.map(id => recipientLabel(all.find(r => r.id == id)!)).join(', ')}`)
      return seeOther(`${PATH}?done=rule-added`)
    }
    case 'remove-rule': {
      const rule = (await db.rules()).find(r => r.id == field(form, 'rule'))
      if (!rule) break
      await db.removeRule(c.member.id, rule.id, describeCondition(rule))
      return seeOther(`${PATH}?done=rule-removed`)
    }
  }
  return mentionsPage(c, { error: 'There is no such recipient or rule, or the form was incomplete.' })
})

// --- Confirming an email address -------------------------------------------------------------------

/**
 * /confirm-email?t=…: GET shows a button, POST confirms. A link alone never confirms, so mail scanners that open links
 * don't.
 */
export async function confirmEmail(req: Request, s: Settings, env: Env): Promise<Response> {
  const db = site(env)
  const invalid = () => errorPage(s, 'Link not valid', 'This link doesn\'t work any more: it was used already, or is older than 7 days.', 404)
  let token: string
  if (req.method == 'GET' || req.method == 'HEAD') token = new URL(req.url).searchParams.get('t') ?? ''
  else if (req.method == 'POST') {
    checkOrigin(req, s.mastheadOrigin)
    token = field(await readForm(req), 't')
  } else return methodNotAllowed('GET, POST').response()
  if (!token || token.length > 64) return invalid()
  const hash = await hashToken(token)
  if (req.method == 'POST') {
    const r = await db.confirmRecipient(hash)
    return r ? page(s, 'Confirmed', `<h1>Confirmed</h1>
${status(`${r.address} gets the mentions of ${s.siteHost} now.`)}
<p>To stop them, ask a member of ${h(s.siteHost)} to remove the address in Masthead.</p>`) : invalid()
  }
  const r = await db.pendingConfirmation(hash)
  if (!r) return invalid()
  return page(s, 'Confirm mentions', `<h1>Mentions of ${h(s.siteHost)}</h1>
<p>Should <strong>${h(r.address)}</strong> get an email when someone mentions ${h(s.siteHost)} or responds to its posts?</p>
<form method="post" action="/confirm-email">
<input type="hidden" name="t" value="${h(token)}">
<p><button>Yes, send them to this address</button></p>
</form>
<p>If not, close this page: the address gets nothing.</p>`)
}
