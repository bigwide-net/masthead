import { Authenticator } from 'pups-core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { call, form, hidden, MASTHEAD, mockOrigin, RP_ID, scriptJson, sessionCookie, setupAdmin, signIn } from './helpers'

beforeEach(mockOrigin)
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

interface Who { cookie: string; authenticator: Authenticator }

/** A confirmation: an assertion with the member's passkey over a challenge from /confirm-options. */
async function confirmation(who: Who) {
  const res = await call('/confirm-options', { ...form({}), cookie: who.cookie })
  expect(res.status).toBe(200)
  return who.authenticator.get(await res.json(), RP_ID)
}

const post = async (who: Who, path: string, fields: Record<string, string>, confirm = true) =>
  call(path, { ...form({ ...fields, ...confirm ? { confirm: await confirmation(who) } : {} }), cookie: who.cookie })

/** The link a People page shows once. */
const linkOf = (html: string) => /<input readonly value="([^"]+)"/.exec(html)![1]!.replace(/&amp;/g, '&')

async function invite(admin: Who, name: string, fields: Record<string, string> = { role: 'editor' }) {
  const res = await post(admin, '/people', { action: 'invite', name, ...fields })
  const html = await res.text()
  expect(res.status, html).toBe(200)
  return linkOf(html)
}

/** Opens an invitation or passkey link and makes a passkey with it. */
async function join(link: string, authenticator = new Authenticator(MASTHEAD)) {
  const page = await call(link.slice(MASTHEAD.length))
  const html = await page.text()
  expect(page.status, html).toBe(200)
  const res = await call('/invite', form({ join: hidden(html, 'join'), passkey_registration: await authenticator.create(scriptJson(html, 'passkey-create-options')) }))
  return { res, who: res.status == 303 ? { cookie: sessionCookie(res), authenticator } : undefined }
}

async function member(admin: Who, name: string, fields?: Record<string, string>): Promise<Who> {
  const { res, who } = await join(await invite(admin, name, fields))
  expect([res.status, res.headers.get('location')]).toEqual([303, '/?joined'])
  return who!
}

/** The member id behind a name on the People page. */
const idOf = async (admin: Who, name: string) =>
  new RegExp(`<th scope="row">${name}(?: \\(you\\))?</th>(?:.|\\n)*?member=([\\w-]+)`).exec(await (await call('/people', { cookie: admin.cookie })).text())![1]!

describe('invitations', () => {
  it('make a member with the chosen role, once', async () => {
    const admin = await setupAdmin('Ada')
    const link = await invite(admin, 'Bob')
    expect(link).toMatch(new RegExp(`^${MASTHEAD}/invite\\?t=[\\w-]{43}$`))
    const { res, who } = await join(link)
    expect([res.status, res.headers.get('location')]).toEqual([303, '/?joined'])
    expect(await (await call('/?joined', { cookie: who!.cookie })).text()).toContain('Welcome, Bob')
    const people = await (await call('/people', { cookie: admin.cookie })).text()
    expect(people).toMatch(/<th scope="row">Bob<\/th><td>Editor<\/td>/)
    // Used: the link and an open page of it are dead.
    expect((await call(link.slice(MASTHEAD.length))).status).toBe(404)
  })

  it('work only once even with two open pages', async () => {
    const admin = await setupAdmin()
    const link = await invite(admin, 'Bob')
    const pages = await Promise.all([1, 2].map(async () => (await call(link.slice(MASTHEAD.length))).text()))
    const send = (html: string) => new Authenticator(MASTHEAD).create(scriptJson(html, 'passkey-create-options'))
      .then(r => call('/invite', form({ join: hidden(html, 'join'), passkey_registration: r })))
    expect((await send(pages[0]!)).status).toBe(303)
    expect((await send(pages[1]!)).status).toBe(404)
  })

  it('expire after 7 days, and can be revoked', async () => {
    const admin = await setupAdmin()
    const old = await invite(admin, 'Bob')
    const revoked = await invite(admin, 'Cy')
    const people = await (await call('/people', { cookie: admin.cookie })).text()
    const cy = /<th scope="row">Cy<\/th>(?:.|\n)*?name="invitation" value="([^"]+)"/.exec(people)![1]!
    expect((await post(admin, '/people', { action: 'revoke', invitation: cy }, false)).status).toBe(303)
    expect((await call(revoked.slice(MASTHEAD.length))).status).toBe(404)

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 7 * 24 * 3600_000 + 1000)
    expect((await call(old.slice(MASTHEAD.length))).status).toBe(404)
  })

  it('can be a passkey link for a member who lost theirs', async () => {
    const admin = await setupAdmin()
    const bob = await member(admin, 'Bob')
    const res = await post(admin, '/people', { action: 'passkey-link', member: await idOf(admin, 'Bob') })
    const phone = new Authenticator(MASTHEAD)
    const { res: joined } = await join(linkOf(await res.text()), phone)
    expect([joined.status, joined.headers.get('location')]).toEqual([303, '/account?done=passkey'])
    // Both passkeys sign Bob in; there is still one Bob.
    for (const a of [bob.authenticator, phone]) {
      const s = await signIn(a)
      expect(await (await call('/account', { cookie: sessionCookie(s) })).text()).toContain('Passkey 2')
    }
    expect((await (await call('/people', { cookie: admin.cookie })).text()).match(/<th scope="row">Bob/g)).toHaveLength(1)
  })
})

describe('permissions', () => {
  it('are checked by every route', async () => {
    const admin = await setupAdmin()
    const editor = await member(admin, 'Bob')
    const feeds = await member(admin, 'Cy', { role: 'custom', permission: 'feeds' })
    const routes: [string, string, Who, number][] = [
      ['GET', '/profile', editor, 200], ['GET', '/feeds', editor, 200], ['GET', '/blogroll', editor, 200], ['GET', '/people', editor, 200],
      ['GET', '/profile', feeds, 403], ['GET', '/images', feeds, 403], ['GET', '/contact', feeds, 403], ['GET', '/links', feeds, 403],
      ['GET', '/pages', feeds, 403], ['GET', '/blogroll', feeds, 403], ['GET', '/feeds', feeds, 200], ['GET', '/history', feeds, 200],
      ['POST', '/import', editor, 403], ['POST', '/people', editor, 403],
    ]
    for (const [method, path, who, code] of routes)
      expect((await call(path, method == 'POST' ? { ...form({ action: 'invite' }), cookie: who.cookie } : { cookie: who.cookie })).status, `${method} ${path}`).toBe(code)
    // The navigation shows only what the member may use.
    const nav = await (await call('/', { cookie: feeds.cookie })).text()
    expect(nav).toContain('href="/feeds"')
    expect(nav).not.toContain('href="/profile"')
    // Editors see the team, but not the forms to change it.
    const people = await (await call('/people', { cookie: editor.cookie })).text()
    expect(people).toContain('<th scope="row">Ada</th>')
    expect(people).not.toContain('Invite someone')
  })

  it('change at once when an admin changes the role', async () => {
    const admin = await setupAdmin()
    const bob = await member(admin, 'Bob')
    const res = await post(admin, '/people', { action: 'role', member: await idOf(admin, 'Bob'), role: 'custom', permission: 'pages' })
    expect(res.status).toBe(303)
    expect((await call('/profile', { cookie: bob.cookie })).status).toBe(403)
    expect((await call('/pages', { cookie: bob.cookie })).status).toBe(200)
    expect(await (await call('/people', { cookie: admin.cookie })).text()).toMatch(/<th scope="row">Bob<\/th><td>pages<\/td>/)
  })
})

describe('confirmations', () => {
  it('are needed for changes to people', async () => {
    const admin = await setupAdmin()
    const bob = await member(admin, 'Bob')
    const bobId = await idOf(admin, 'Bob')
    const changes: Record<string, string>[] = [{ action: 'invite', name: 'Eve', role: 'admin' }, { action: 'role', member: bobId, role: 'admin' }, { action: 'remove', member: bobId }]
    for (const fields of changes) {
      const res = await post(admin, '/people', fields, false)
      expect([res.status, (await res.text()).includes('wasn&#39;t confirmed')], fields.action).toEqual([400, true])
    }
    // A sign-in challenge doesn't confirm, and nor does another member's passkey.
    const login = scriptJson(await (await call('/login')).text(), 'passkey-get-options')
    const withLogin = await call('/people', { ...form({ action: 'remove', member: bobId, confirm: await admin.authenticator.get(login, RP_ID) }), cookie: admin.cookie })
    expect(withLogin.status).toBe(400)
    const options = await (await call('/confirm-options', { ...form({}), cookie: admin.cookie })).json()
    const withBob = await call('/people', { ...form({ action: 'remove', member: bobId, confirm: await bob.authenticator.get(options, RP_ID) }), cookie: admin.cookie })
    expect(withBob.status).toBe(400)
    // A confirmation works once.
    const confirm = await confirmation(admin)
    expect((await call('/people', { ...form({ action: 'role', member: bobId, role: 'editor', confirm }), cookie: admin.cookie })).status).toBe(303)
    expect((await call('/people', { ...form({ action: 'remove', member: bobId, confirm }), cookie: admin.cookie })).status).toBe(400)
    expect((await call('/', { cookie: bob.cookie })).status).toBe(200)
  })

  it('are needed to add or remove a passkey', async () => {
    const admin = await setupAdmin()
    expect((await post(admin, '/account', { action: 'add-passkey' }, false)).status).toBe(400)
    const page = await (await post(admin, '/account', { action: 'add-passkey' })).text()
    const key = new Authenticator(MASTHEAD)
    const added = await call('/account', { ...form({ action: 'register-passkey', add: hidden(page, 'add'), passkey_registration: await key.create(scriptJson(page, 'passkey-create-options')) }), cookie: admin.cookie })
    expect([added.status, added.headers.get('location')]).toEqual([303, '/account?done=passkey'])
    expect((await signIn(key)).status).toBe(303)

    const ids = [...(await (await call('/account', { cookie: admin.cookie })).text()).matchAll(/name="passkey" value="([^"]+)"/g)].map(m => m[1]!)
    expect(ids).toHaveLength(2)
    expect((await post(admin, '/account', { action: 'remove-passkey', passkey: ids[1]! }, false)).status).toBe(400)
    expect((await post(admin, '/account', { action: 'remove-passkey', passkey: ids[1]! })).status).toBe(303)
    expect((await signIn(key)).status).toBe(400)
  })

  it("don't let a member remove their only passkey", async () => {
    const admin = await setupAdmin()
    const options = await (await call('/confirm-options', { ...form({}), cookie: admin.cookie })).json() as { allowCredentials: { id: string }[] }
    const res = await post(admin, '/account', { action: 'remove-passkey', passkey: options.allowCredentials[0]!.id })
    expect([res.status, (await res.text()).includes('only passkey')]).toEqual([400, true])
  })
})

describe('the last admin', () => {
  it("can't be demoted or removed", async () => {
    const admin = await setupAdmin('Ada')
    const ada = await idOf(admin, 'Ada')
    const demote = await post(admin, '/people', { action: 'role', member: ada, role: 'editor' })
    expect([demote.status, (await demote.text()).includes('Ada is the last admin')]).toEqual([400, true])
    const remove = await post(admin, '/people', { action: 'remove', member: ada })
    expect([remove.status, (await remove.text()).includes('last admin')]).toEqual([400, true])

    // With a second admin, Ada can step down.
    await member(admin, 'Bob', { role: 'admin' })
    expect((await post(admin, '/people', { action: 'role', member: ada, role: 'editor' })).status).toBe(303)
    expect((await call('/people', { ...form({ action: 'invite' }), cookie: admin.cookie })).status).toBe(403)
  })
})

describe('removing a member', () => {
  it('ends their sessions and their passkeys', async () => {
    const admin = await setupAdmin()
    const bob = await member(admin, 'Bob')
    expect((await post(admin, '/people', { action: 'remove', member: await idOf(admin, 'Bob') })).status).toBe(303)
    expect((await call('/', { cookie: bob.cookie })).headers.get('location')).toBe('/login')
    expect((await signIn(bob.authenticator)).status).toBe(400)
    expect(await (await call('/people', { cookie: admin.cookie })).text()).not.toContain('Bob')
  })

  it('works for yourself, and signs you out', async () => {
    const admin = await setupAdmin()
    const bob = await member(admin, 'Bob', { role: 'admin' })
    const res = await post(bob, '/people', { action: 'remove', member: await idOf(bob, 'Bob') })
    expect(res.status).toBe(303)
    expect((await call('/', { cookie: bob.cookie })).headers.get('location')).toBe('/login')
  })
})

describe('the account page', () => {
  it('renames the member and ends their other sessions', async () => {
    const admin = await setupAdmin('Ada')
    const other = sessionCookie(await signIn(admin.authenticator))
    expect((await call('/account', { ...form({ action: 'rename', name: 'Ada L.' }), cookie: admin.cookie })).status).toBe(303)
    expect(await (await call('/', { cookie: admin.cookie })).text()).toContain('Ada L.')
    const ended = await call('/account', { ...form({ action: 'end-sessions' }), cookie: admin.cookie })
    expect(await ended.text()).toContain('1 other session ended.')
    expect((await call('/', { cookie: other })).headers.get('location')).toBe('/login')
    expect((await call('/', { cookie: admin.cookie })).status).toBe(200)
  })
})

describe('the audit log', () => {
  it('shows who did what on the History page', async () => {
    const admin = await setupAdmin('Ada')
    await member(admin, 'Bob')
    await call('/account', { ...form({ action: 'rename', name: 'Ada L.' }), cookie: admin.cookie })
    const html = await (await call('/history', { cookie: admin.cookie })).text()
    const activity = html.slice(html.indexOf('id="activity"'))
    for (const row of ['<td>Ada</td><td>set up Masthead</td>', '<td>Ada</td><td>invited Bob as Editor</td>', '<td>Bob</td><td>joined as Editor</td>',
      '<td>Ada</td><td>changed their name from Ada to Ada L.</td>'])
      expect(activity).toContain(row)
    expect(activity.indexOf('changed their name')).toBeLessThan(activity.indexOf('set up Masthead'))
  })
})
