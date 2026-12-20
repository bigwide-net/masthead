import { b64url } from 'pups-core'
import { Authenticator } from 'pups-core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearAccessKeys, verifyAccessJwt } from '../src/access'
import type { AccessSettings } from '../src/env'
import { call, fetched, form, handlers, MASTHEAD, mockOrigin, RP_ID, sessionCookie, setupAdmin, useVars } from './helpers'

const TEAM = 'acme.cloudflareaccess.com'
const AUD = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'
const CERTS = `https://${TEAM}/cdn-cgi/access/certs`
const ACCESS: AccessSettings = { issuer: `https://${TEAM}`, certsUrl: CERTS, aud: AUD }

const ALG = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }
const newKey = () => crypto.subtle.generateKey(ALG, true, ['sign', 'verify']) as Promise<CryptoKeyPair>
const teamKey = await newKey()
const otherKey = await newKey()
const enc = (o: object) => b64url(new TextEncoder().encode(JSON.stringify(o)))

/** An Access JWT, valid unless the claims or header say otherwise. */
async function jwt(claims: Record<string, unknown> = {}, o: { key?: CryptoKeyPair; header?: Record<string, unknown> } = {}) {
  const now = Math.floor(Date.now() / 1000)
  const head = enc({ alg: 'RS256', kid: 'k1', typ: 'JWT', ...o.header })
  const body = enc({ aud: [AUD], email: 'bob@acme.example.org', exp: now + 3600, iat: now, nbf: now, iss: `https://${TEAM}`, type: 'app', sub: 'u1', ...claims })
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', (o.key ?? teamKey).privateKey, new TextEncoder().encode(`${head}.${body}`))
  return `${head}.${body}.${b64url(sig)}`
}

let certsRequests = 0
async function serveKeys(...keys: [string, CryptoKeyPair][]) {
  const jwks = { keys: await Promise.all(keys.map(async ([kid, k]) => ({ ...await crypto.subtle.exportKey('jwk', k.publicKey), kid, alg: 'RS256', use: 'sig' }))) }
  handlers.set(CERTS, async () => {
    certsRequests++
    return Response.json(jwks)
  })
}

beforeEach(async () => {
  mockOrigin()
  clearAccessKeys()
  certsRequests = 0
  await serveKeys(['k1', teamKey])
  useVars({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD })
})
afterEach(() => {
  useVars()
  vi.restoreAllMocks()
})

interface Who { cookie: string; authenticator: Authenticator; email?: string }

/** A request through Access: with the member's session, and the JWT Access adds for their email. */
const through = async (who: Who | undefined, email = who?.email, init: RequestInit = {}) => {
  const headers = new Headers(init.headers)
  if (email) headers.set('cf-access-jwt-assertion', await jwt({ email }))
  return { ...init, headers, cookie: who?.cookie }
}

async function confirmation(who: Who, email = who.email) {
  const res = await call('/confirm-options', await through(who, email, form({})))
  expect(res.status, await res.clone().text()).toBe(200)
  const options = await res.json() as { create?: object }
  return options.create ? who.authenticator.create(options.create) : who.authenticator.get(options, RP_ID)
}

const post = async (who: Who, path: string, fields: Record<string, string>) =>
  call(path, await through(who, who.email, form({ ...fields, confirm: await confirmation(who) })))

/** Adds a member who signs in with Access, and signs them in. */
async function accessMember(admin: Who, name: string, email: string, role = 'editor'): Promise<Who> {
  const res = await post(admin, '/people', { action: 'add-access', name, email, role })
  expect(res.status, await res.clone().text()).toBe(303)
  expect(res.headers.get('location')).toMatch(/^\/people\?member=[\w-]+&done=added$/)
  const login = await call('/login', await through(undefined, email))
  expect([login.status, login.headers.get('location')]).toEqual([303, '/'])
  return { cookie: sessionCookie(login), email, authenticator: new Authenticator(MASTHEAD) }
}

describe('verifying Access JWTs', () => {
  it('accepts a token of the team for the application, and returns its email', async () => {
    expect(await verifyAccessJwt(await jwt({ email: 'Bob@Acme.Example.org' }), ACCESS)).toBe('bob@acme.example.org')
    expect(await verifyAccessJwt(await jwt({ aud: AUD }), ACCESS)).toBe('bob@acme.example.org')
  })

  it('refuses tokens that are forged, for another application or team, expired, early, or without an email', async () => {
    const now = Math.floor(Date.now() / 1000)
    const refused = [
      await jwt({}, { key: otherKey }),
      await jwt({ aud: ['another-application'] }),
      await jwt({ iss: 'https://evil.cloudflareaccess.com' }),
      await jwt({ exp: now - 120 }),
      await jwt({ nbf: now + 600 }),
      await jwt({ email: undefined, common_name: 'service-token' }),
      await jwt({ email: 'not an address' }),
      await jwt({}, { header: { alg: 'HS256' } }),
      await jwt({}, { header: { alg: 'none' } }),
      (await jwt()).split('.').slice(0, 2).join('.') + '.',
      'not.a.jwt', '', 'x'.repeat(20_000),
    ]
    for (const token of refused) expect(await verifyAccessJwt(token, ACCESS), token.slice(0, 80)).toBeUndefined()
  })

  it('caches the keys, and fetches them again for an unknown key id, at most once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await verifyAccessJwt(await jwt(), ACCESS)
      await verifyAccessJwt(await jwt(), ACCESS)
      expect(certsRequests).toBe(1)
      // A rotated key: unknown until the keys are fetched again.
      const rotated = await jwt({}, { key: otherKey, header: { kid: 'k2' } })
      await serveKeys(['k1', teamKey], ['k2', otherKey])
      certsRequests = 0
      expect(await verifyAccessJwt(rotated, ACCESS)).toBeUndefined()
      expect(certsRequests).toBe(0)
      vi.setSystemTime(Date.now() + 61_000)
      expect(await verifyAccessJwt(rotated, ACCESS)).toBe('bob@acme.example.org')
      expect(certsRequests).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('needs both settings, and a host as the team domain', async () => {
    useVars({ ACCESS_TEAM_DOMAIN: TEAM })
    expect(await (await call('/login')).text()).toContain('Set both ACCESS_TEAM_DOMAIN and ACCESS_AUD')
    useVars({ ACCESS_TEAM_DOMAIN: 'https://acme cloudflareaccess.com', ACCESS_AUD: AUD })
    expect(await (await call('/login')).text()).toContain('ACCESS_TEAM_DOMAIN must be your Access team domain')
    useVars({ ACCESS_TEAM_DOMAIN: `https://${TEAM}/`, ACCESS_AUD: AUD })
    expect((await call('/login')).status).not.toBe(500)
  })
})

describe('signing in with Access', () => {
  it('signs a member in by their address, and nobody else', async () => {
    const admin = await setupAdmin()
    const bob = await accessMember(admin, 'Bob', 'bob@acme.example.org')
    const page = await call('/people', { cookie: bob.cookie })
    expect(page.status).toBe(200)
    expect(await page.text()).toMatch(/Bob \(you\)<\/th><td>Editor<\/td>\s*<td>Access: bob@acme.example.org<\/td>/)

    const stranger = await call('/login', await through(undefined, 'eve@acme.example.org'))
    expect(stranger.status).toBe(200)
    expect(await stranger.text()).toContain('no member of Masthead uses this address')
    const forged = await call('/login', { headers: { 'cf-access-jwt-assertion': await jwt({}, { key: otherKey }) } })
    expect([forged.status, forged.headers.has('set-cookie')]).toEqual([200, false])
    expect(await call('/login', form({ method: 'access' })).then(r => r.status)).toBe(400)
  })

  it('works only when Access is configured', async () => {
    const admin = await setupAdmin()
    await accessMember(admin, 'Bob', 'bob@acme.example.org')
    useVars()
    fetched.length = 0
    const res = await call('/login', await through(undefined, 'bob@acme.example.org'))
    expect([res.status, res.headers.has('set-cookie')]).toEqual([200, false])
    expect(fetched).not.toContain(CERTS)
  })

  it('doesn\'t sign in again at once after signing out', async () => {
    const admin = await setupAdmin()
    const bob = await accessMember(admin, 'Bob', 'bob@acme.example.org')
    const out = await call('/logout', await through(bob, undefined, form({})))
    expect(out.headers.get('location')).toBe('/login?signed-out')
    const page = await call('/login?signed-out', await through(undefined, 'bob@acme.example.org'))
    expect(await page.text()).toContain('Continue as bob@acme.example.org')
    const again = await call('/login', await through(undefined, 'bob@acme.example.org', form({ method: 'access' })))
    expect([again.status, again.headers.get('location')]).toEqual([303, '/'])
  })

  it('refuses an address that is used already, and a wrong one', async () => {
    const admin = await setupAdmin()
    await accessMember(admin, 'Bob', 'bob@acme.example.org')
    const dup = await post(admin, '/people', { action: 'add-access', name: 'Bobby', email: 'BOB@acme.example.org', role: 'editor' })
    expect(await dup.text()).toContain('bob@acme.example.org is used by Bob already.')
    const bad = await post(admin, '/people', { action: 'add-access', name: 'Carol', email: 'carol', role: 'editor' })
    expect(await bad.text()).toContain('Enter the email address')
  })

  it('isn\'t offered without Access', async () => {
    const admin = await setupAdmin()
    useVars()
    expect(await (await call('/people', { cookie: admin.cookie })).text()).not.toContain('Cloudflare Access')
    const res = await post(admin, '/people', { action: 'add-access', name: 'Bob', email: 'bob@acme.example.org', role: 'editor' })
    expect(await res.text()).toContain('the form was incomplete')
  })
})

describe('confirmations of members without a passkey', () => {
  it('make their first passkey, only through Access', async () => {
    const admin = await setupAdmin()
    const bob = await accessMember(admin, 'Bob', 'bob@acme.example.org', 'admin')
    // Without the Access JWT, the session alone can't add a passkey.
    const bare = await call('/confirm-options', { ...form({}), cookie: bob.cookie })
    expect(bare.status).toBe(409)
    const someoneElse = await call('/confirm-options', await through(bob, 'eve@acme.example.org', form({})))
    expect(someoneElse.status).toBe(409)

    const options = await (await call('/confirm-options', await through(bob, undefined, form({})))).json() as { create: object }
    const registration = await bob.authenticator.create(options.create)
    // The registration is refused as a confirmation without Access.
    const refused = await call('/people', { ...form({ action: 'invite', name: 'Carol', role: 'editor', confirm: registration }), cookie: bob.cookie })
    expect(await refused.text()).toContain('t confirmed. Try again')

    const res = await post(bob, '/people', { action: 'invite', name: 'Carol', role: 'editor' })
    expect(await res.text()).toContain('The invitation for Carol is ready.')
    const people = await (await call('/people', { cookie: admin.cookie })).text()
    expect(people).toContain('1 passkey, Access: bob@acme.example.org')
    // From now on, confirmations use the passkey; another registration doesn't count.
    const next = await (await call('/confirm-options', await through(bob, undefined, form({})))).json() as { create?: object }
    expect(next.create).toBeUndefined()
    const second = await new Authenticator(MASTHEAD).create(options.create)
    const again = await call('/people', await through(bob, undefined, form({ action: 'invite', name: 'Dan', role: 'editor', confirm: second })))
    expect(await again.text()).toContain('t confirmed. Try again')
    expect(await (await post(bob, '/people', { action: 'invite', name: 'Dan', role: 'editor' })).text()).toContain('The invitation for Dan is ready.')
  })

  it('make the passkey from the account page in one step', async () => {
    const admin = await setupAdmin()
    const bob = await accessMember(admin, 'Bob', 'bob@acme.example.org')
    expect(await (await call('/account', await through(bob))).text()).toContain('You have no passkey yet')
    const res = await post(bob, '/account', { action: 'add-passkey' })
    expect(res.headers.get('location')).toBe('/account?done=passkey')
    const page = await (await call('/account', await through(bob))).text()
    expect(page).toContain('Passkey 1')
    expect(page).not.toContain('You have no passkey yet')
  })
})

describe('Access addresses', () => {
  it('can be linked from the account page, only as the address of the request', async () => {
    const admin: Who = { ...await setupAdmin() }
    const offered = await (await call('/account', await through(admin, 'ada@acme.example.org'))).text()
    expect(offered).toContain('Sign in as ada@acme.example.org from now on')
    admin.email = 'ada@acme.example.org'
    const wrong = await post(admin, '/account', { action: 'add-access', email: 'eve@acme.example.org' })
    expect(await wrong.text()).toContain('vouch for this address in this request')
    const res = await post(admin, '/account', { action: 'add-access', email: 'ada@acme.example.org' })
    expect(res.headers.get('location')).toBe('/account?done=access-added')
    const login = await call('/login', await through(undefined, 'ada@acme.example.org'))
    expect(login.status).toBe(303)
  })

  it('removing one ends the sessions it started, and the only way to sign in stays', async () => {
    const admin = await setupAdmin()
    const bob = await accessMember(admin, 'Bob', 'bob@acme.example.org')
    const bobId = /member=([\w-]+)/.exec(await (await call('/people', { cookie: admin.cookie })).text().then(t => t.slice(t.indexOf('Bob</th>'))))![1]!
    const only = await post(admin, '/people', { action: 'remove-access', member: bobId, email: 'bob@acme.example.org' })
    expect(await only.text()).toContain('This is the only way Bob signs in. Add a passkey first.')

    const added = await post(admin, '/people', { action: 'add-access-email', member: bobId, email: 'robert@acme.example.org' })
    expect(added.headers.get('location')).toBe(`/people?member=${bobId}&done=access-added`)
    const robert = await call('/login', await through(undefined, 'robert@acme.example.org'))
    const robertCookie = sessionCookie(robert)
    const removed = await post(admin, '/people', { action: 'remove-access', member: bobId, email: 'bob@acme.example.org' })
    expect(removed.headers.get('location')).toBe(`/people?member=${bobId}&done=access-removed`)
    expect((await call('/account', { cookie: bob.cookie })).headers.get('location')).toBe('/login')
    expect((await call('/account', { cookie: robertCookie })).status).toBe(200)
    expect((await call('/login', await through(undefined, 'bob@acme.example.org'))).headers.has('set-cookie')).toBe(false)
    const log = await (await call('/history', { cookie: admin.cookie })).text()
    expect(log).toContain('stopped sign-in with Cloudflare Access for')
    expect(log).toContain('Bob as robert@acme.example.org')
  })

  it('a member with a passkey and an address can remove either, but not both', async () => {
    const admin = await setupAdmin()
    const bob = await accessMember(admin, 'Bob', 'bob@acme.example.org')
    await post(bob, '/account', { action: 'add-passkey' })
    const res = await post(bob, '/account', { action: 'remove-access', email: 'bob@acme.example.org' })
    expect(res.headers.get('location')).toBe('/account?done=access-removed')
    // The session came from Access, so it ended.
    expect((await call('/account', { cookie: bob.cookie })).status).toBe(303)
  })
})
