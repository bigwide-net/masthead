import { env } from 'cloudflare:workers'
import { BACKUP_REL, FORMER_PROFILE_REL, REDIRECT_PROFILE_PROP, REPLACES_PROP } from 'pups-ui'
import { Authenticator } from 'pups-core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeFile } from '../src/files'
import { HOST_META, readHostMeta } from '../src/hostmeta'
import { FEED_REL } from '../src/links'
import { call, form, hidden, MASTHEAD, mockOrigin, RP_ID, scriptJson, sessionCookie, setupAdmin, SITE } from './helpers'

const URL1 = 'https://acme.github.io/backup.json'
const FEED = { rel: FEED_REL, href: `${SITE}/feed.json` }

let admin: { cookie: string; authenticator: Authenticator }
beforeEach(async () => {
  mockOrigin()
  admin = await setupAdmin()
  await writeFile(env, HOST_META, JSON.stringify({ links: [FEED] }), { etag: null, by: 'x' })
})
afterEach(() => vi.restoreAllMocks())

async function post(fields: Record<string, string>, path = '/backup') {
  const options = await (await call('/confirm-options', { ...form({}), cookie: admin.cookie })).json()
  return call(path, { ...form({ ...fields, confirm: await admin.authenticator.get(options, RP_ID) }), cookie: admin.cookie })
}
const links = async () => (await readHostMeta(env))!.doc.links

describe('the Backup page', () => {
  it('adds and removes backup files, and leaves the other links alone', async () => {
    expect((await post({ action: 'add', url: ` ${URL1} ` })).headers.get('location')).toBe('/backup?done=added')
    expect(await links()).toEqual([FEED, { rel: BACKUP_REL, type: 'application/json', href: URL1 }])
    expect(await (await call('/backup', { cookie: admin.cookie })).text()).toContain(`<td><code>${URL1}</code></td>`)

    const again = await post({ action: 'add', url: URL1 })
    expect([again.status, (await again.text()).includes('listed already')]).toEqual([400, true])

    expect((await post({ action: 'remove', url: URL1 })).headers.get('location')).toBe('/backup?done=removed')
    expect(await links()).toEqual([FEED])
    expect((await post({ action: 'remove', url: URL1 })).status).toBe(400)
  })

  it('refuses addresses that would be lost with the domain or are not https', async () => {
    for (const url of ['', 'backup.json', 'http://acme.github.io/backup.json', `${SITE}/backup.json`, `https://www.${new URL(SITE).hostname}/b.json`]) {
      const res = await post({ action: 'add', url })
      expect(res.status, url).toBe(400)
      expect(await res.text(), url).toContain('role="alert"')
    }
    expect(await links()).toEqual([FEED])
  })

  it('redirects to a new domain, and stops that', async () => {
    const redirect = async () => (await readHostMeta(env))!.doc.properties?.[REDIRECT_PROFILE_PROP]
    expect((await post({ action: 'set_redirect', domain: 'New.example' })).headers.get('location')).toBe('/backup?done=redirected')
    expect(await redirect()).toBe('https://new.example/')
    expect(await (await call('/backup', { cookie: admin.cookie })).text()).toContain('This profile redirects to <strong>new.example</strong>')
    const circle = await post({ action: 'add_former', domain: 'new.example' })
    expect([circle.status, (await circle.text()).includes('Stop the redirect first')]).toEqual([400, true])
    expect((await post({ action: 'remove_redirect' })).headers.get('location')).toBe('/backup?done=stopped')
    expect(await redirect()).toBeUndefined()
    expect(await links()).toEqual([FEED])
  })

  it('adds and removes former domains, and refuses what is no other domain', async () => {
    expect((await post({ action: 'add_former', domain: 'https://old.example/' })).headers.get('location')).toBe('/backup?done=former')
    expect(await links()).toEqual([FEED, { rel: FORMER_PROFILE_REL, href: 'https://old.example/' }])
    expect(await (await call('/backup', { cookie: admin.cookie })).text()).toContain('<td><code>old.example</code></td>')
    expect((await post({ action: 'remove_former', domain: 'https://old.example/' })).headers.get('location')).toBe('/backup?done=unformed')
    for (const domain of ['', 'https://new.example/me', new URL(SITE).hostname])
      for (const action of ['add_former', 'set_redirect']) {
        const res = await post({ action, domain })
        expect(res.status, domain).toBe(400)
        expect(await res.text()).toContain(`name="domain" value="${domain}"`)
      }
    expect(await links()).toEqual([FEED])
  })

  it('adds and removes former addresses of feeds', async () => {
    const OLD = 'https://old.example/feed.json', change = (action: string, url: string, feed = FEED.href) => post({ action, feed, url })
    expect((await change('add_replaced', OLD)).headers.get('location')).toBe('/backup?done=replaced')
    expect(await links()).toEqual([{ ...FEED, properties: { [REPLACES_PROP]: OLD } }])
    expect(await (await call('/backup', { cookie: admin.cookie })).text()).toContain(`<td><code>${OLD}</code></td>`)
    // Editing the feed keeps it.
    expect((await post({ action: 'save', href: FEED.href, title: 'News' }, '/feeds')).status).toBe(303)
    expect(await links()).toEqual([{ ...FEED, titles: { default: 'News' }, properties: { [REPLACES_PROP]: OLD } }])
    for (const [url, feed] of [['', FEED.href], [`${SITE}/old.json`, FEED.href], [OLD, `${SITE}/other.json`]]) {
      const res = await change('add_replaced', url!, feed)
      expect(res.status, url).toBe(400)
      expect(await res.text()).toContain(`name="url" value="${url}" maxlength="2048" required placeholder="https://old.example.com`)
    }
    expect((await change('remove_replaced', OLD)).headers.get('location')).toBe('/backup?done=unreplaced')
    expect(await links()).toEqual([{ ...FEED, titles: { default: 'News' } }])
  })

  it('needs a session, the settings permission and a confirmation', async () => {
    expect((await call('/backup')).headers.get('location')).toBe('/login')
    const res = await call('/backup', { ...form({ action: 'add', url: URL1 }), cookie: admin.cookie })
    expect([res.status, (await res.text()).includes('wasn&#39;t confirmed')]).toEqual([400, true])

    const invited = await (await post({ action: 'invite', name: 'Bob', role: 'editor' }, '/people')).text()
    const link = /<input readonly value="([^"]+)"/.exec(invited)![1]!.replace(/&amp;/g, '&')
    const html = await (await call(link.slice(MASTHEAD.length))).text()
    const registration = await new Authenticator(MASTHEAD).create(scriptJson(html, 'passkey-create-options'))
    const editor = sessionCookie(await call('/invite', form({ join: hidden(html, 'join'), passkey_registration: registration })))
    expect((await call('/backup', { cookie: editor })).status).toBe(403)
    expect(await (await call('/', { cookie: editor })).text()).not.toContain('href="/backup"')
    expect(await links()).toEqual([FEED])
  })

  it('shows the content of a backup file for the domain', async () => {
    const html = await (await call('/backup', { cookie: admin.cookie })).text()
    const file = /<pre data-backup-file>([^<]+)<\/pre>/.exec(html)![1]!.replace(/&quot;/g, '"')
    expect(JSON.parse(file)).toEqual({ subject: `${SITE}/`, links: [{ rel: 'https://bigwide.net/ns/primary', href: `${SITE}/` }] })
  })
})
