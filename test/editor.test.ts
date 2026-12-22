import { env } from 'cloudflare:workers'
import { Authenticator } from 'pups-core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readText } from '../src/files'
import {
  call, fetched, form, hidden, MASTHEAD, mockOrigin, origin, scriptJson, sessionCookie, setupAdmin, signIn, SITE, useVars,
} from './helpers'

beforeEach(mockOrigin)
afterEach(() => {
  vi.restoreAllMocks()
  useVars()
})

describe('setup', () => {
  it('leads every page there while nobody is set up', async () => {
    for (const path of ['/', '/login', '/import'])
      expect((await call(path)).headers.get('location'), path).toBe('/setup')
  })

  it('needs the bootstrap secret', async () => {
    useVars({ BOOTSTRAP_SECRET: undefined })
    expect((await call('/setup')).status).toBe(503)
    useVars({ BOOTSTRAP_SECRET: 'too short' })
    expect((await call('/setup')).status).toBe(503)
    useVars()
    const wrong = await call('/setup', form({ step: 'secret', secret: 'wrong', name: 'Ada' }))
    expect([wrong.status, (await wrong.text()).includes('Wrong bootstrap secret.')]).toEqual([400, true])
  })

  it('makes the first admin, signs them in, and is gone afterwards', async () => {
    const { cookie } = await setupAdmin('Ada')
    const welcome = await call('/?welcome', { cookie })
    const html = await welcome.text()
    expect(welcome.status).toBe(200)
    expect(html).toContain('Welcome, Ada')
    expect(html).toContain('<h2>acme.example.org</h2>')
    expect(welcome.headers.get('content-security-policy')).toContain("script-src 'self'")
    // With no-referrer, browsers send `Origin: null` with form posts, which the origin check refuses.
    expect(welcome.headers.get('referrer-policy')).toBe('same-origin')
    expect(html).toContain('<meta name="referrer" content="same-origin">')
    expect((await call('/setup')).status).toBe(404)
    expect((await call('/setup', form({ step: 'secret', secret: 'test-bootstrap-secret', name: 'Eve' }))).status).toBe(404)
  })

  it("can't be finished twice with the same setup page", async () => {
    const page = await (await call('/setup', form({ step: 'secret', secret: 'test-bootstrap-secret', name: 'Ada' }))).text()
    const token = hidden(page, 'setup')
    const first = new Authenticator(MASTHEAD)
    const ok = await call('/setup', form({ step: 'passkey', setup: token, passkey_registration: await first.create(scriptJson(page, 'passkey-create-options')) }))
    expect(ok.status).toBe(303)
    const again = await call('/setup', form({ step: 'passkey', setup: token, passkey_registration: await new Authenticator(MASTHEAD).create(scriptJson(page, 'passkey-create-options')) }))
    expect(again.status).toBe(404)
  })

  it('refuses a passkey made for another origin', async () => {
    const page = await (await call('/setup', form({ step: 'secret', secret: 'test-bootstrap-secret', name: 'Ada' }))).text()
    const evil = new Authenticator('https://acme.example.org')
    const res = await call('/setup', form({ step: 'passkey', setup: hidden(page, 'setup'), passkey_registration: await evil.create(scriptJson(page, 'passkey-create-options')) }))
    expect([res.status, (await res.text()).includes('could not be verified')]).toEqual([400, true])
  })
})

describe('signing in and out', () => {
  it('works with the passkey, and the session ends with sign-out', async () => {
    const { cookie, authenticator } = await setupAdmin()
    const out = await call('/logout', { ...form({}), cookie })
    expect([out.status, out.headers.get('location'), out.headers.get('set-cookie')]).toEqual([303, '/login?signed-out', expect.stringContaining('Max-Age=0')])
    expect((await call('/', { cookie })).headers.get('location')).toBe('/login')

    const res = await signIn(authenticator)
    expect([res.status, res.headers.get('location')]).toEqual([303, '/'])
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-masthead_session=[\w-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=2592000$/)
    expect((await call('/', { cookie: sessionCookie(res) })).status).toBe(200)
  })

  it('refuses unknown passkeys and replayed assertions', async () => {
    const { authenticator } = await setupAdmin()
    const stranger = new Authenticator(MASTHEAD)
    await stranger.create({ rp: { id: 'acme.example.org' }, challenge: 'x' })
    const page = await (await call('/login')).text()
    const options = scriptJson(page, 'passkey-get-options')
    const bad = await call('/login', form({ passkey: await stranger.get(options, 'acme.example.org') }))
    expect([bad.status, (await bad.text()).includes('was not accepted')]).toEqual([400, true])

    const page2 = await (await call('/login')).text()
    const assertion = await authenticator.get(scriptJson(page2, 'passkey-get-options'), 'acme.example.org')
    expect((await call('/login', form({ passkey: assertion }))).status).toBe(303)
    expect((await call('/login', form({ passkey: assertion }))).status).toBe(400)
  })

  it('refuses forms from other origins, and sign-out by GET', async () => {
    const { cookie } = await setupAdmin()
    const res = await call('/logout', { method: 'POST', body: new URLSearchParams(), headers: { origin: 'https://evil.example' }, cookie })
    expect(res.status).toBe(403)
    expect((await call('/logout', { cookie })).status).toBe(405)
    expect((await call('/', { cookie })).status).toBe(200)
  })

  it('ignores sessions that are made up', async () => {
    await setupAdmin()
    expect((await call('/', { cookie: '__Host-masthead_session=' + 'a'.repeat(43) })).headers.get('location')).toBe('/login')
  })
})

describe('recovery', () => {
  async function recoverWith(secret: string) {
    const page = await (await call('/recover', form({ step: 'secret', secret }))).text()
    const step2 = await (await call('/recover', form({ step: 'member', recover: hidden(page, 'recover'), member: /name="member" value="([^"]+)"/.exec(page)![1]! }))).text()
    const fresh = new Authenticator(MASTHEAD)
    const res = await call('/recover', form({ step: 'passkey', recover: hidden(step2, 'recover'), passkey_registration: await fresh.create(scriptJson(step2, 'passkey-create-options')) }))
    return { res, fresh }
  }

  it('exists only while RECOVERY_SECRET is set', async () => {
    await setupAdmin()
    expect((await call('/recover')).status).toBe(404)
  })

  it('replaces the passkeys of an admin and ends their sessions, once per secret', async () => {
    const { cookie, authenticator } = await setupAdmin('Ada')
    useVars({ RECOVERY_SECRET: 'the recovery secret' })
    const wrong = await call('/recover', form({ step: 'secret', secret: 'nope' }))
    expect(wrong.status).toBe(400)

    const { res, fresh } = await recoverWith('the recovery secret')
    expect([res.status, (await res.text()).includes('Ada has a new passkey')]).toEqual([200, true])
    expect((await call('/', { cookie })).headers.get('location')).toBe('/login')
    expect((await signIn(authenticator)).status).toBe(400)
    expect((await signIn(fresh)).status).toBe(303)

    const again = await call('/recover', form({ step: 'secret', secret: 'the recovery secret' }))
    expect((await again.text()).includes('was used already')).toBe(true)
  })
})

describe('the overview and the import', () => {
  it("shows the four files' state, and imports what the website serves", async () => {
    const { cookie } = await setupAdmin()
    origin.set(`${SITE}/.well-known/host-meta.json`, { body: '{"links":[{"rel":"https://example.com/r","href":"https://example.com/"}]}', headers: { 'content-type': 'application/json' } })
    origin.set(`${SITE}/.well-known/about.md`, { body: '# Acme\n\nWe make things.', headers: { 'content-type': 'text/markdown' } })
    origin.set(`${SITE}/.well-known/contact.vcf`, { body: '<html>Not found</html>', headers: { 'content-type': 'text/html; charset=utf-8' } })

    const page = await (await call('/', { cookie })).text()
    expect(page).toContain('On your site</span><small>Not imported yet')
    expect(page).toContain('Missing</span><small>your website answers with a web page, not the file')
    expect(page).toContain("Missing</span><small>your website doesn&#39;t have this file")
    expect(page).toContain('Take over the 2 files your website serves now')

    const res = await call('/import', { ...form({}), cookie })
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(html).toContain('/.well-known/host-meta.json was imported.')
    expect(html).toContain('/.well-known/about.md was imported.')
    expect(html).toContain('/.well-known/contact.vcf was not imported: your website answers with a web page, not the file.')
    expect((await readText(env, 'about.md'))!.text).toBe('# Acme\n\nWe make things.')

    // From now on Masthead serves the imported files, and the website's no more.
    fetched.length = 0
    const served = await call(`${SITE}/.well-known/about.md`)
    expect([await served.text(), served.headers.get('content-security-policy')]).toEqual(['# Acme\n\nWe make things.', 'sandbox'])
    expect(fetched).toEqual([])
  })

  it("doesn't import invalid host-meta.json, redirects or large files", async () => {
    const { cookie } = await setupAdmin()
    origin.set(`${SITE}/.well-known/host-meta.json`, { body: '{"links": "nope"}' })
    origin.set(`${SITE}/.well-known/about.md`, { status: 301, body: '', headers: { location: 'https://www.acme.example.org/.well-known/about.md' } })
    origin.set(`${SITE}/.well-known/contact.vcf`, { body: 'x'.repeat(1024 * 1024 + 1) })
    const html = await (await call('/import', { ...form({}), cookie })).text()
    expect(html).toContain("host-meta.json was not imported: the file isn&#39;t a host-meta document.")
    expect(html).toContain('about.md was not imported: your website redirects it elsewhere.')
    expect(html).toContain('contact.vcf was not imported: the file is larger than 1 MB.')
    expect(await readText(env, 'host-meta.json')).toBeUndefined()
  })
})
