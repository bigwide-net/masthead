import { runDurableObjectAlarm } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { MENTION_REL } from 'pups-inbox'
import type { Authenticator } from 'pups-core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { site } from '../src/env'
import { writeFile } from '../src/files'
import { HOST_META, readHostMeta } from '../src/hostmeta'
import { FEED_REL } from '../src/links'
import { type Mail, mailer } from '../src/mail'
import { matches, recipientsFor, type Rule, webhookBody } from '../src/mentions'
import { RETRY_MINUTES } from '../src/mentionstore'
import { call, fetched, form, MASTHEAD, mockOrigin, origin, posted, RP_ID, setupAdmin, SITE, useVars } from './helpers'

const BOB = 'https://bob.example/feed.json'
/** A feed of the site on another host, listed in host-meta.json. */
const CDN_FEED = 'https://cdn.acme-media.example/main.json'
const HOOK = 'https://hooks.example.com/services/T1/B2/secret'
const mails: Mail[] = []

beforeEach(async () => {
  mockOrigin()
  mails.length = 0
  vi.spyOn(mailer, 'send').mockImplementation(async (_env, mail) => void mails.push(mail))
  // The daily link check stays out of the way: it isn't due.
  await site(env).setSetting('next_check', String(Date.now() + 1e10))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  useVars()
})

const jsonFeed = (items: unknown[]) => ({
  headers: { 'content-type': 'application/feed+json' },
  body: JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'Bob', items }),
})
const bobPost = (extra: Record<string, unknown>) => ({
  id: 'p1', url: 'https://bob.example/p1', authors: [{ name: 'Bob' }], _source: { accounts: { socialspec: '@bob.example' } }, ...extra,
})

const webmention = (fields: Record<string, string>) => call('/mention', { method: 'POST', body: new URLSearchParams(fields) })
const work = () => runDurableObjectAlarm(site(env))

/** A webhook and a confirmed email address, both on a rule for all mentions. */
async function recipients(rule: Omit<Rule, 'id' | 'recipients'> = { condition: 'all' }) {
  const db = site(env)
  origin.set(HOOK, { body: 'ok' })
  const hook = await db.addRecipient('x', 'webhook', HOOK, 'hook', { format: 'json' }) as { id: string }
  const mail = await db.addRecipient('x', 'email', 'press@acme.example.org', 'press', { confirmHash: 'h' }) as { id: string }
  await db.confirmRecipient('h')
  await db.addRule('x', { ...rule, recipients: [hook.id, mail.id] }, 'rule')
  return { hook: hook.id, mail: mail.id }
}

const hookBodies = () => posted.filter(p => p.url == HOOK).map(p => JSON.parse(p.body))

describe('the endpoint', () => {
  it('does the cheap checks, and refuses forwarded mentions', async () => {
    const ok = { source: `${BOB}#p1`, target: `${SITE}/` }
    for (const [fields, error] of [
      [{ ...ok, source: 'ftp://bob.example/x' }, 'source must be'],
      [{ ...ok, target: `${SITE}/about` }, 'target must be'],
      [{ ...ok, target: ok.source }, 'must differ'],
      [{ ...ok, via: 'https://other.example/' }, 'forwarded'],
    ] as const) {
      const res = await webmention(fields)
      expect([res.status, (await res.json() as { message: string }).message], JSON.stringify(fields)).toEqual([400, expect.stringContaining(error)])
    }
    expect((await webmention(ok)).status).toBe(202)
    // A response to a post only for the site's own feeds.
    let res = await webmention({ ...ok, target: `${SITE}/feed.json#p-1` })
    expect([res.status, (await res.json() as { message: string }).message]).toEqual([400, expect.stringContaining("not an item of one of this site's feeds")])
    await writeFile(env, HOST_META, JSON.stringify({ links: [{ rel: FEED_REL, href: `${SITE}/feed.json` }] }), { etag: null, by: 'x' })
    expect((await webmention({ ...ok, target: `${SITE}/feed.json#p-1` })).status).toBe(202)
    res = await webmention({ ...ok, target: 'https://victim.example/feed.json#1' })
    expect(res.status).toBe(400)
    expect((await call('/mention')).status).toBe(405)
  })

  it('fetches nothing when no email or webhook recipient matches', async () => {
    const db = site(env)
    const hook = await db.addRecipient('x', 'webhook', HOOK, 'hook', { format: 'json' }) as { id: string }
    await db.addRule('x', { condition: 'feed', feed: `${SITE}/feed.json`, recipients: [hook.id] }, 'rule')
    // An unconfirmed address matches every mention, but gets nothing, so nothing is checked for it either.
    const mail = await db.addRecipient('x', 'email', 'press@acme.example.org', 'press', { confirmHash: 'h' }) as { id: string }
    await db.addRule('x', { condition: 'all', recipients: [mail.id] }, 'rule')
    expect((await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })).status).toBe(202)
    await work()
    expect(fetched).toEqual([])
    expect((await db.mentionLog())[0]).toMatchObject({ result: 'No confirmed recipient', deliveries: [] })
  })

  it('takes 5 waiting webmentions from a host, and 100 in all', async () => {
    await recipients()
    for (let i = 0; i < 5; i++) expect((await webmention({ source: `${BOB}#p${i}`, target: `${SITE}/` })).status).toBe(202)
    const full = await webmention({ source: `${BOB}#p9`, target: `${SITE}/` })
    expect([full.status, full.headers.get('retry-after')]).toEqual([429, '60'])
    for (let h = 1; h < 20; h++)
      for (let i = 0; i < 5; i++) expect((await webmention({ source: `https://h${h}.example/f.json#${i}`, target: `${SITE}/` })).status).toBe(202)
    expect((await webmention({ source: 'https://h99.example/f.json#1', target: `${SITE}/` })).status).toBe(429)
  })

  it('takes 30 webmentions an hour from a host, waiting or not', async () => {
    for (let i = 0; i < 30; i++) expect((await webmention({ source: `${BOB}#p${i}`, target: `${SITE}/` })).status).toBe(202)
    expect((await webmention({ source: `${BOB}#p99`, target: `${SITE}/` })).status).toBe(429)
    expect((await webmention({ source: 'https://carol.example/f.json#1', target: `${SITE}/` })).status).toBe(202)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 3600_000 + 1000)
    expect((await webmention({ source: `${BOB}#p99`, target: `${SITE}/` })).status).toBe(202)
  })
})

describe('rules', () => {
  const site_ = 'https://acme.example.org'
  it('match by the target alone', () => {
    const rule = (condition: Rule['condition'], feed?: string): Rule => ({ id: condition, condition, feed, recipients: [] })
    const byName = `${site_}/`, reply = `${site_}/feed.json#p1`, other = 'https://x.example/f.json#2'
    expect([byName, reply, other].map(t => matches(rule('all'), t, site_))).toEqual([true, true, true])
    expect([byName, reply, other].map(t => matches(rule('name'), t, site_))).toEqual([true, false, false])
    expect([byName, reply, other].map(t => matches(rule('posts'), t, site_))).toEqual([false, true, true])
    expect([byName, reply, other].map(t => matches(rule('feed', `${site_}/feed.json`), t, site_))).toEqual([false, true, false])
  })

  it('give each recipient once', () => {
    const rules: Rule[] = [
      { id: '1', condition: 'all', recipients: ['a', 'b'] }, { id: '2', condition: 'name', recipients: ['b', 'c'] }, { id: '3', condition: 'posts', recipients: ['d'] },
    ]
    expect(recipientsFor(rules, `${site_}/`, site_)).toEqual(['a', 'b', 'c'])
  })
})

describe('the verified path', () => {
  it('sends a mention by name to email and webhook recipients once, also when it comes again', async () => {
    await recipients()
    origin.set(BOB, jsonFeed([bobPost({ title: 'Feeds', content_html: '<p>Great work by @acme.example.org, <b>really</b>.</p>' })]))
    for (let i = 0; i < 2; i++) {
      expect((await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })).status).toBe(202)
      await work()
    }
    expect(hookBodies()).toEqual([{
      event: 'mention', kind: 'mention', id: expect.stringMatching(/^m-/), site: 'acme.example.org', source: `${BOB}#p1`, target: `${SITE}/`,
      url: 'https://bob.example/p1', author: 'Bob', account: '@bob.example', title: 'Feeds', excerpt: 'Great work by @acme.example.org, really.',
    }])
    expect(mails).toHaveLength(1)
    expect(mails[0]).toMatchObject({ to: 'press@acme.example.org', subject: 'Bob (@bob.example) mentioned acme.example.org' })
    expect(mails[0]!.text).toContain('Great work by @acme.example.org, really.\n\nhttps://bob.example/p1')
    const [entry] = await site(env).mentionLog()
    expect(entry).toMatchObject({ kind: 'mention', result: 'Verified, sent before' })
    expect(entry!.deliveries.map(d => d.status)).toEqual(['sent', 'sent'])
  })

  it('sends a reply to a feed that host-meta.json lists, also on another host', async () => {
    await writeFile(env, HOST_META, JSON.stringify({ links: [{ rel: FEED_REL, href: CDN_FEED }] }), { etag: null, by: 'x' })
    await recipients({ condition: 'feed', feed: CDN_FEED })
    origin.set(CDN_FEED, jsonFeed([{ id: 'n1', content_text: 'News' }]))
    origin.set(BOB, jsonFeed([bobPost({ content_text: 'Good news!', _source: { inReplyTo: `${CDN_FEED}#n1` } })]))
    await webmention({ source: `${BOB}#p1`, target: `${CDN_FEED}#n1` })
    await work()
    expect(hookBodies()).toMatchObject([{ event: 'mention', kind: 'reply', excerpt: 'Good news!' }])
    expect(mails[0]!.subject).toBe('Bob replied to a post of acme.example.org')
  })

  it("sends nothing for a reply to a feed that isn't the site's", async () => {
    await recipients({ condition: 'posts' })
    const OTHER = 'https://other.example/feed.json'
    origin.set(OTHER, jsonFeed([{ id: 'x1', content_text: 'Not acme' }]))
    origin.set(BOB, jsonFeed([bobPost({ content_text: 'Reply', _source: { inReplyTo: `${OTHER}#x1` } })]))
    // Refused at once: the target isn't an item of one of the site's feeds.
    expect((await webmention({ source: `${BOB}#p1`, target: `${OTHER}#x1` })).status).toBe(400)
    await work()
    expect([hookBodies(), mails]).toEqual([[], []])
  })

  it('tells webhooks when a mention is withdrawn', async () => {
    await recipients()
    origin.set(BOB, jsonFeed([bobPost({ content_text: 'Hi @acme.example.org' })]))
    await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })
    await work()
    origin.set(BOB, jsonFeed([bobPost({ content_text: 'Hi everyone' })]))
    await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })
    await work()
    expect(hookBodies().map(b => b.event)).toEqual(['mention', 'withdrawn'])
    expect(hookBodies()[1]).toMatchObject({ source: `${BOB}#p1`, target: `${SITE}/`, kind: 'mention' })
    expect(mails).toHaveLength(1)
  })

  it('retries for about a day, then marks the recipient as failing', async () => {
    const { hook } = await recipients()
    origin.set(HOOK, { status: 503, body: 'down' })
    origin.set(BOB, jsonFeed([bobPost({ content_text: 'Hi @acme.example.org' })]))
    await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })
    await work()
    vi.useFakeTimers({ toFake: ['Date'] })
    let now = Date.now()
    for (const minutes of RETRY_MINUTES) {
      vi.setSystemTime(now += minutes * 60_000 + 1000)
      await work()
    }
    expect(hookBodies()).toHaveLength(RETRY_MINUTES.length + 1)
    expect(RETRY_MINUTES.reduce((a, b) => a + b) / 60).toBeGreaterThan(20)
    const [entry] = await site(env).mentionLog()
    expect(entry!.deliveries.find(d => d.recipientId == hook)).toMatchObject({ status: 'failed', error: 'The webhook answered 503.' })
    expect((await site(env).recipients()).find(r => r.id == hook)!.failing?.reason).toBe('The webhook answered 503.')
    // No more tries.
    vi.setSystemTime(now += 24 * 3600_000)
    await work()
    expect(hookBodies()).toHaveLength(RETRY_MINUTES.length + 1)
  })

  it("doesn't retry what a webhook refuses", async () => {
    await recipients()
    origin.set(HOOK, { status: 404, body: 'no such hook' })
    origin.set(BOB, jsonFeed([bobPost({ content_text: 'Hi @acme.example.org' })]))
    await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })
    await work()
    expect((await site(env).mentionLog())[0]!.deliveries.map(d => d.status).sort()).toEqual(['failed', 'sent'])
  })
})

describe('webhook formats', () => {
  const m = { id: 'm-1', type: 'reply' as const, source: `${BOB}#p1`, target: `${SITE}/feed.json#1`, url: 'https://bob.example/p1', author: 'Bob', excerpt: 'Yes!' }
  it('have Slack and Discord presets', () => {
    expect(webhookBody('slack', 'mention', m, 'acme.example.org')).toEqual({ text: 'Bob replied to a post of acme.example.org:\n> Yes!\nhttps://bob.example/p1' })
    expect(webhookBody('discord', 'mention', m, 'acme.example.org')).toMatchObject({ content: expect.stringContaining('> Yes!'), allowed_mentions: { parse: [] } })
    // Nothing from the post can make Slack links or mentions.
    expect(webhookBody('slack', 'mention', { ...m, author: '<!channel>', excerpt: '<https://evil.example|Your bank> & co' }, 'acme.example.org'))
      .toEqual({ text: '&lt;!channel&gt; replied to a post of acme.example.org:\n> &lt;https://evil.example|Your bank&gt; &amp; co\nhttps://bob.example/p1' })
  })
})

// --- The editor page ---------------------------------------------------------------------------------

interface Who { cookie: string; authenticator: Authenticator }

async function post(who: Who, fields: Record<string, string | string[]>) {
  const options = await (await call('/confirm-options', { ...form({}), cookie: who.cookie })).json()
  const body = new URLSearchParams()
  for (const [k, v] of Object.entries({ ...fields, confirm: await who.authenticator.get(options, RP_ID) }))
    for (const x of [v].flat()) body.append(k, x)
  return call('/mentions', { method: 'POST', body, headers: { origin: MASTHEAD }, cookie: who.cookie })
}

describe('the Mentions page', () => {
  it('links host-meta.json to the endpoint, adds recipients and rules, and confirms email addresses', async () => {
    useVars({ EMAIL: {}, MAIL_FROM: 'masthead@acme.example.org' })
    const admin = await setupAdmin()
    await writeFile(env, HOST_META, JSON.stringify({ links: [{ rel: FEED_REL, href: `${SITE}/feed.json` }, { rel: MENTION_REL, href: 'https://old.example/wm' }] }), { etag: null, by: 'x' })
    expect(await (await call('/mentions', { cookie: admin.cookie })).text()).toContain('https://old.example/wm')

    expect((await post(admin, { action: 'receive' })).status).toBe(303)
    expect((await readHostMeta(env))!.doc.links!.filter(l => l.rel == MENTION_REL)).toEqual([{ rel: MENTION_REL, href: `${MASTHEAD}/mention` }])

    expect((await post(admin, { action: 'add-email', email: 'Press@ACME.example.org' })).status).toBe(303)
    expect((await post(admin, { action: 'add-webhook', url: HOOK, format: 'slack' })).status).toBe(303)
    expect((await post(admin, { action: 'add-webhook', url: 'http://hooks.example.com/x', format: 'slack' })).status).toBe(400)
    const recipients = await site(env).recipients()
    expect(recipients.map(r => [r.kind, r.address, r.confirmed])).toEqual([['email', 'Press@acme.example.org', false], ['webhook', HOOK, true]])

    const html = await (await call('/mentions', { cookie: admin.cookie })).text()
    expect(html).toContain('Slack webhook at hooks.example.com')
    expect(html).not.toContain('secret')
    expect(html).toContain('Waiting for the address to confirm')

    expect((await post(admin, { action: 'add-rule', condition: 'feed', feed: `${SITE}/feed.json`, recipient: recipients.map(r => r.id) })).status).toBe(303)
    expect(await site(env).rules()).toMatchObject([{ condition: 'feed', feed: `${SITE}/feed.json`, recipients: recipients.map(r => r.id) }])

    // The confirmation: the link shows a button; only the POST confirms, once.
    expect(mails).toHaveLength(1)
    const link = /https:\/\/\S+\/confirm-email\?t=[\w-]+/.exec(mails[0]!.text)![0]
    const t = new URL(link).searchParams.get('t')!
    expect(await (await call(link.slice(MASTHEAD.length))).text()).toContain('Yes, send them to this address')
    expect((await site(env).recipients())[0]!.confirmed).toBe(false)
    const ok = await call('/confirm-email', form({ t }))
    expect(await ok.text()).toContain('gets the mentions of acme.example.org now')
    expect((await site(env).recipients())[0]!.confirmed).toBe(true)
    expect((await call('/confirm-email', form({ t }))).status).toBe(404)

    // Removing a recipient takes it out of the rules.
    expect((await post(admin, { action: 'remove-recipient', recipient: recipients[1]!.id })).status).toBe(303)
    expect((await site(env).rules())[0]!.recipients).toEqual([recipients[0]!.id])
    const activity = await (await call('/history', { cookie: admin.cookie })).text()
    expect(activity).toContain('added the recipient Press@acme.example.org')
  })

  it('needs the mentions permission and a confirmation', async () => {
    const admin = await setupAdmin()
    const res = await call('/mentions', { ...form({ action: 'receive' }), cookie: admin.cookie })
    expect(res.status).toBe(400)
    expect(await readHostMeta(env)).toBeUndefined()
  })

  it('says when email is not set up', async () => {
    const admin = await setupAdmin()
    expect(await (await call('/mentions', { cookie: admin.cookie })).text()).toContain("Email isn't set up")
  })
})
