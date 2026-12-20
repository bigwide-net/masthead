import {
  authenticationOptions, CHALLENGE_TTL, type ChallengeStore, hashToken, type Passkey, parsePasskeyResponse, randomToken,
  registrationOptions, type RelyingParty, verifyAssertion, verifyRegistration,
} from 'pups-core'
import { accessEmail } from './access'
import { type Env, type Settings, site } from './env'
import { SESSION_TTL, type Member, type SessionMethod } from './site'

/**
 * Members sign in with passkeys only; there are no passwords. The editor runs on its own host, so a session is a
 * host-only cookie (`__Host-`, HttpOnly, SameSite=Lax) that holds a random id; the Durable Object stores only its hash.
 */

const SESSION_COOKIE = '__Host-masthead_session'

const relyingParty = (s: Settings): RelyingParty => ({ id: s.rpId, name: `Masthead ${s.siteHost}`, origin: s.mastheadOrigin })

/**
 * WebAuthn challenges: random tokens, kept in the Durable Object until they are used or expire. A confirmation's
 * challenges are kept apart from sign-in's, so that one can't stand in for the other.
 */
const challenges = (env: Env, use: 'sign-in' | 'confirm' = 'sign-in'): ChallengeStore => ({
  async issue(purpose) {
    const challenge = randomToken()
    await site(env).addChallenge(challenge, `${use}:${purpose}`, CHALLENGE_TTL)
    return challenge
  },
  take: (challenge, purpose) => site(env).takeChallenge(challenge, `${use}:${purpose}`),
})

/** Creation options for a new passkey of a member (`id` stays the same for all their passkeys). */
export const passkeyCreateOptions = (s: Settings, env: Env, user: { id: string; name: string }, existing: Passkey[] = []) =>
  registrationOptions(relyingParty(s), { id: user.id, name: `${user.name} (${s.siteHost})`, displayName: user.name }, existing, challenges(env))

export const verifyPasskeyRegistration = (json: string, s: Settings, env: Env) => verifyRegistration(json, relyingParty(s), challenges(env))

/** Request options for signing in with any member's passkey, or undefined if there are none. */
export async function signInOptions(s: Settings, env: Env): Promise<object | undefined> {
  return authenticationOptions(relyingParty(s), await site(env).passkeys(), challenges(env))
}

/** Checks a passkey assertion for sign-in. Returns the member, or an error message. Failed attempts are rate-limited. */
export async function verifySignIn(json: string, s: Settings, env: Env): Promise<Member | string> {
  const db = site(env)
  const delay = await db.loginDelay()
  if (delay) return `Too many failed attempts. Try again in ${Math.ceil(delay / 60_000)} minute(s).`
  const response = parsePasskeyResponse(json)
  if (!response) return 'The passkey response could not be read. Try again.'
  const v = await verifyAssertion(response, relyingParty(s), await db.passkeys(), challenges(env))
  const member = v && await db.member(v.passkey.memberId)
  if (!v || !member) {
    await db.loginFailed()
    return 'The passkey was not accepted. Try again, or use another passkey.'
  }
  await db.passkeyUsed(v.passkey.id, v.counter)
  await db.loginSucceeded()
  return member
}

/**
 * A member without a passkey signs in with Cloudflare Access only. Access can't confirm on demand, so their first
 * confirmation makes a passkey instead: only while the request itself carries a valid Access JWT for them, so that a
 * session cookie alone can't add a passkey.
 */
const mayCreateFirstPasskey = async (req: Request, s: Settings, env: Env, member: Member) => {
  const email = await accessEmail(req, s)
  return !!email && (await site(env).accessOwner(email))?.id == member.id && !(await site(env).memberPasskeys(member.id)).length
}

/**
 * Options for confirming a change: request options for one of the member's own passkeys, or `{ create }` with creation
 * options for their first passkey (see mayCreateFirstPasskey). Undefined if they can't confirm.
 */
export async function confirmOptions(req: Request, s: Settings, env: Env, member: Member): Promise<object | undefined> {
  if (await mayCreateFirstPasskey(req, s, env, member))
    return { create: await registrationOptions(relyingParty(s), { id: member.id, name: `${member.name} (${s.siteHost})`, displayName: member.name }, [], challenges(env, 'confirm')) }
  return authenticationOptions(relyingParty(s), await site(env).memberPasskeys(member.id), challenges(env, 'confirm'))
}

/**
 * Checks a confirmation: a fresh assertion with one of the member's own passkeys, or the registration of their first
 * passkey, which is stored.
 */
export async function verifyConfirmation(req: Request, json: string, s: Settings, env: Env, member: Member): Promise<boolean> {
  const response = parsePasskeyResponse(json)
  if (!response) return false
  const db = site(env)
  if (response.response?.attestationObject) {
    if (!await mayCreateFirstPasskey(req, s, env, member)) return false
    const passkey = await verifyRegistration(json, relyingParty(s), challenges(env, 'confirm'))
    if (typeof passkey == 'string') return false
    await db.addPasskey(member.id, passkey)
    return true
  }
  const v = await verifyAssertion(response, relyingParty(s), await db.memberPasskeys(member.id), challenges(env, 'confirm'))
  if (v) await db.passkeyUsed(v.passkey.id, v.counter)
  return !!v
}

/** The hash of the request's session id: to keep that session when the others end. */
export const sessionHash = async (req: Request) => {
  const id = cookie(req, SESSION_COOKIE)
  return id ? hashToken(id) : ''
}

function cookie(req: Request, name: string): string | undefined {
  const header = req.headers.get('cookie') ?? ''
  if (header.length > 4096) return
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k == name) return v.join('=')
  }
}

/** The member of the request's session, if it has a valid one. */
export async function sessionMember(req: Request, env: Env): Promise<Member | undefined> {
  const id = cookie(req, SESSION_COOKIE)
  return id && id.length <= 64 ? site(env).sessionMember(await hashToken(id)) : undefined
}

/** Starts a session for the member. Returns its Set-Cookie header. */
export async function createSession(env: Env, memberId: string, method?: SessionMethod): Promise<string> {
  const id = randomToken()
  await site(env).createSession(await hashToken(id), memberId, method)
  return `${SESSION_COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}`
}

/** Ends the request's session. Returns the Set-Cookie header that removes the cookie. */
export async function endSession(req: Request, env: Env): Promise<string> {
  const id = cookie(req, SESSION_COOKIE)
  if (id) await site(env).deleteSession(await hashToken(id))
  return `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`
}
