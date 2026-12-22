import { hashToken, randomToken, sign, timingSafeEqual, verify } from 'pups-core'
import { accessEmail } from './access'
import { createSession, endSession, passkeyCreateOptions, sessionMember, signInOptions, verifyPasskeyRegistration, verifySignIn } from './auth'
import { signedIn } from './editor/common'
import { type Env, type Settings, site } from './env'
import { fetchFromOrigin, importFromOrigin, SITE_FILES } from './files'
import { checkOrigin, field, LIMITS, methodNotAllowed, readForm, seeOther } from './http'
import { HOST_META, type HostMeta, InvalidHostMeta, parseHostMeta } from './hostmeta'
import * as ui from './pages'
import type { Member } from './site'

/** The editor's pages on the Masthead host: setup, recovery, sign-in, and the editor itself. */

/** How long a setup or recovery that has started stays valid. */
const FLOW_TTL = 30 * 60_000

interface SetupToken {
  t: 'setup'
  nonce: string
  /** The first admin: the id is made here, so that the passkey's user handle is the member's id. */
  id: string
  name: string
  exp: number
}

interface RecoverToken {
  t: 'recover'
  nonce: string
  member?: string
  exp: number
}

const notFound = (s: Settings) => ui.errorPage(s, 'Not found', 'This page does not exist.', 404)

/** Checks a secret from a form against the configured one, with the rate limit of failed attempts. Returns an error or undefined. */
async function checkSecret(env: Env, given: string, secret: string, what: string): Promise<string | undefined> {
  const db = site(env)
  const delay = await db.loginDelay()
  if (delay) return `Too many failed attempts. Try again in ${Math.ceil(delay / 60_000)} minute(s).`
  if (!timingSafeEqual(given, secret)) {
    await db.loginFailed()
    return `Wrong ${what}.`
  }
  await db.loginSucceeded()
}

/** /setup: once, with BOOTSTRAP_SECRET, the first admin registers a passkey. Gone afterwards. */
export async function setup(req: Request, s: Settings, env: Env): Promise<Response> {
  const db = site(env)
  if (await db.hasMembers()) return notFound(s)
  const secret = env.BOOTSTRAP_SECRET
  if (!secret || secret.length < 16)
    return ui.errorPage(s, 'Setup not possible', 'Set the BOOTSTRAP_SECRET secret (at least 16 characters) first, e.g. with `wrangler secret put BOOTSTRAP_SECRET`.', 503)
  if (req.method == 'GET') return ui.setupSecretPage(s)
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  checkOrigin(req, s.mastheadOrigin)
  const form = await readForm(req)

  if (field(form, 'step') == 'secret') {
    const name = field(form, 'name')
    const error = await checkSecret(env, String(form.get('secret') ?? ''), secret, 'bootstrap secret')
    if (error) return ui.setupSecretPage(s, error, name)
    if (!name || name.length > LIMITS.name) return ui.setupSecretPage(s, 'Enter your name, at most 100 characters.', name)
    const token: SetupToken = { t: 'setup', nonce: randomToken(16), id: randomToken(16), name, exp: Date.now() + FLOW_TTL }
    return ui.setupPasskeyPage(s, await sign(token, await db.secret()), name, await passkeyCreateOptions(s, env, token))
  }

  const signed = field(form, 'setup')
  const st = await verify<SetupToken>(signed, await db.secret())
  if (st?.t != 'setup') return ui.setupSecretPage(s, 'The setup has expired. Enter the bootstrap secret again.')
  const passkey = await verifyPasskeyRegistration(field(form, 'passkey_registration'), s, env)
  if (typeof passkey == 'string') return ui.setupPasskeyPage(s, signed, st.name, await passkeyCreateOptions(s, env, st), passkey)
  if (!await db.useNonce(st.nonce, FLOW_TTL)) return notFound(s)
  const member = await db.createFirstAdmin(st.id, st.name, passkey)
  if (!member) return notFound(s)
  return seeOther('/?welcome', { 'set-cookie': await createSession(env, member.id) })
}

/**
 * /recover, only while RECOVERY_SECRET is set: an admin who lost their passkeys registers a new one, which replaces
 * them all. Each value of the secret works once.
 */
export async function recover(req: Request, s: Settings, env: Env): Promise<Response> {
  const db = site(env)
  const secret = env.RECOVERY_SECRET
  if (!secret) return notFound(s)
  if (!await db.hasMembers()) return seeOther('/setup')
  if (req.method == 'GET') return ui.recoverSecretPage(s)
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  checkOrigin(req, s.mastheadOrigin)
  const form = await readForm(req)
  const admins = (await db.members()).filter(m => m.permissions.includes('people'))
  const used = async () => await db.setting('recovered_with') == await hashToken(secret)

  const step = field(form, 'step')
  if (step == 'secret') {
    const error = await checkSecret(env, String(form.get('secret') ?? ''), secret, 'recovery secret')
    if (error) return ui.recoverSecretPage(s, error)
    if (await used()) return ui.recoverSecretPage(s, 'This recovery secret was used already. Set a new one to recover again.')
    const token: RecoverToken = { t: 'recover', nonce: randomToken(16), exp: Date.now() + FLOW_TTL }
    return ui.recoverMemberPage(s, await sign(token, await db.secret()), admins)
  }

  const rt = await verify<RecoverToken>(field(form, 'recover'), await db.secret())
  if (rt?.t != 'recover') return ui.recoverSecretPage(s, 'The recovery has expired. Enter the recovery secret again.')
  if (step == 'member') {
    const member = admins.find(m => m.id == field(form, 'member'))
    if (!member) return ui.recoverMemberPage(s, field(form, 'recover'), admins, 'Choose an admin.')
    const token = await sign({ ...rt, member: member.id }, await db.secret())
    return ui.recoverPasskeyPage(s, token, member, await passkeyCreateOptions(s, env, member))
  }

  const member = admins.find(m => m.id == rt.member)
  if (!member) return ui.recoverSecretPage(s, 'The recovery has expired. Enter the recovery secret again.')
  const passkey = await verifyPasskeyRegistration(field(form, 'passkey_registration'), s, env)
  if (typeof passkey == 'string')
    return ui.recoverPasskeyPage(s, field(form, 'recover'), member, await passkeyCreateOptions(s, env, member), passkey)
  if (await used() || !await db.useNonce(rt.nonce, FLOW_TTL)) return ui.recoverSecretPage(s, 'This recovery secret was used already. Set a new one to recover again.')
  await db.replacePasskeys(member.id, passkey)
  await db.setSetting('recovered_with', await hashToken(secret))
  return ui.recoveredPage(s, member)
}

/**
 * /login: sign in with any member's passkey, or with Cloudflare Access. A request that passed Access as a member's email
 * signs in at once, unless the member has just signed out (`?signed-out`): then a button continues as that email.
 */
export async function login(req: Request, s: Settings, env: Env): Promise<Response> {
  const db = site(env)
  if (!await db.hasMembers()) return seeOther('/setup')
  const email = await accessEmail(req, s)
  const page = async (error?: string) =>
    ui.loginPage(s, await signInOptions(s, env), { error, access: email ? { email, member: !!await db.accessOwner(email) } : undefined })
  const accessSignIn = async () => {
    const member = email && await db.accessMember(email)
    return member && seeOther('/', { 'set-cookie': await createSession(env, member.id, `access:${email}`) })
  }
  if (req.method == 'GET' || req.method == 'HEAD') {
    if (await sessionMember(req, env)) return seeOther('/')
    return (!new URL(req.url).searchParams.has('signed-out') && await accessSignIn()) || page()
  }
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  checkOrigin(req, s.mastheadOrigin)
  const form = await readForm(req)
  if (field(form, 'method') == 'access') return await accessSignIn() || page('Cloudflare Access did not sign you in as a member. Reload the page and try again.')
  const member = await verifySignIn(field(form, 'passkey'), s, env)
  if (typeof member == 'string') return page(member)
  return seeOther('/', { 'set-cookie': await createSession(env, member.id) })
}

/** /logout: POST only, so that no link or image can sign a member out. */
export async function logout(req: Request, s: Settings, env: Env): Promise<Response> {
  if (req.method != 'POST') return methodNotAllowed('POST').response()
  checkOrigin(req, s.mastheadOrigin)
  return seeOther('/login?signed-out', { 'set-cookie': await endSession(req, env) })
}

/** The state of the four files: Masthead's copy, or what the website serves. */
async function renderOverview(s: Settings, env: Env, member: Member, options: ui.OverviewOptions) {
  let profile: HostMeta | undefined
  const files = await Promise.all(Object.entries(SITE_FILES).map(async ([path, key]) => {
    const url = s.siteOrigin + path
    const metadata = key === HOST_META ? await env.FILES.get(key) : null
    const obj = key === HOST_META ? metadata : await env.FILES.head(key)
    if (metadata) {
      try {
        profile = parseHostMeta(await metadata.text())
      } catch (error) {
        // Keep the overview and History accessible even with broken metadata.
        if (!(error instanceof InvalidHostMeta)) throw error
      }
    }
    if (obj) return { path, url, stored: { uploaded: obj.uploaded, by: obj.customMetadata?.by ?? '' } }
    const f = await fetchFromOrigin(s, key)
    return { path, url, origin: f.ok ? { ok: true as const } : { ok: false as const, reason: f.reason } }
  }))
  return ui.overviewPage(s, member, files, options, profile)
}

/** /: the overview. */
export const overview = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, undefined, async ({ member }) => {
  await site(env).ensureCheckAlarm()
  if (req.method != 'GET' && req.method != 'HEAD') return methodNotAllowed('GET').response()
  return renderOverview(s, env, member, {
    welcome: new URL(req.url).searchParams.has('welcome'), joined: new URL(req.url).searchParams.has('joined'), canImport: member.permissions.includes('settings'),
  })
})

/** /import: takes over the files the website serves and Masthead has no copy of. */
export const importFiles = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'settings', async ({ member }) => {
  if (req.method != 'POST') return methodNotAllowed('POST').response()
  const messages: string[] = []
  for (const [path, key] of Object.entries(SITE_FILES)) {
    if (await env.FILES.head(key)) continue
    const reason = await importFromOrigin(s, env, key, member.id)
    messages.push(reason ? `${path} was not imported: ${reason}.` : `${path} was imported.`)
  }
  return renderOverview(s, env, member, { messages, canImport: true })
})
