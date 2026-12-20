import { randomToken, sign, verify } from 'pups-core'
import { accessEmail } from '../access'
import { confirmOptions, passkeyCreateOptions, sessionHash, verifyPasskeyRegistration } from '../auth'
import { type Env, type Settings, site } from '../env'
import { field, json, LIMITS, methodNotAllowed, readForm, seeOther } from '../http'
import { escapeHtml as h, actionButton, alert, confirmForm, confirmNote, page, passkeyCreate, status, when } from '../pages'
import { roleOf } from '../site'
import { confirmed, doneMessage, signedIn, type Ctx } from './common'

/**
 * /account: the signed-in member's name, passkeys and sessions. Adding or removing a passkey needs a confirmation with
 * one of the member's passkeys, so that a stolen session can't add its own.
 */

const FLOW_TTL = 10 * 60_000

interface AddToken {
  t: 'add'
  m: string
  nonce: string
  exp: number
}

const DONE: Record<string, string> = {
  renamed: 'Your name was changed.', passkey: 'The new passkey was added.', removed: 'The passkey was removed.',
  'access-added': 'You can sign in with Cloudflare Access now.', 'access-removed': 'The address was removed, and the sessions it started ended.',
}

async function accountPage(c: Ctx, o: { message?: string; error?: string } = {}) {
  const db = site(c.env)
  const passkeys = await db.memberPasskeys(c.member.id)
  const access = await db.accessSignIns(c.member.id)
  const current = await accessEmail(c.req, c.s)
  const offer = current && !await db.accessOwner(current) ? current : undefined
  return page(c.s, 'Your account', `<h1>Your account</h1>
<p>Role: ${h(roleOf(c.member.permissions))}. Member since ${when(c.member.createdAt)}.</p>
${status(o.message)}
${alert(o.error)}
<section>
<h2>Name</h2>
<form method="post" action="/account">
<input type="hidden" name="action" value="rename">
<p><label>Your name <input name="name" value="${h(c.member.name)}" maxlength="${LIMITS.name}" autocomplete="name" required></label></p>
<p><button>Save</button></p>
</form>
</section>
<section>
<h2>Passkeys</h2>
${confirmNote}
${passkeys.length ? `<table>
<thead><tr><th scope="col">Passkey</th><th scope="col">Made</th><th scope="col">Last used</th><th scope="col">Actions</th></tr></thead>
<tbody>
${passkeys.map((p, i) => `<tr><th scope="row">Passkey ${i + 1}</th><td>${when(p.createdAt)}</td><td>${p.lastUsedAt ? when(p.lastUsedAt) : 'never'}</td>
<td>${passkeys.length + access.length > 1 ? confirmForm('/account', 'remove-passkey', 'Remove', { passkey: p.id }) : 'Your only passkey'}</td></tr>`).join('\n')}
</tbody>
</table>
${confirmForm('/account', 'add-passkey', 'Add a passkey')}` : `<p>You have no passkey yet: you sign in with Cloudflare Access. Changes that need a confirmation ask
for a passkey, and the first one makes it. You can also make it now.</p>
${confirmForm('/account', 'add-passkey', 'Make a passkey')}`}
</section>
${c.s.access || access.length ? `<section>
<h2>Cloudflare Access</h2>
${access.length ? `<ul>
${access.map(a => `<li>${h(a.email)}, ${a.lastUsedAt ? `last used ${when(a.lastUsedAt)}` : 'not used yet'}
${access.length + passkeys.length > 1 ? confirmForm('/account', 'remove-access', 'Remove', { email: a.email }) : '(your only way to sign in)'}</li>`).join('\n')}
</ul>` : '<p>You don\'t sign in with Cloudflare Access.</p>'}
${offer ? `<p>You are signed in to Cloudflare Access as ${h(offer)}.</p>
${confirmForm('/account', 'add-access', `Sign in as ${offer} from now on`, { email: offer })}` : ''}
</section>` : ''}
<section>
<h2>Sessions</h2>
<p>Signed in on another device you no longer have? End all your sessions but this one.</p>
${actionButton('/account', 'end-sessions', 'Sign out everywhere else')}
</section>`, { member: c.member, current: '/account', status: o.error ? 400 : 200 })
}

/** The second step of adding a passkey: the ceremony on the new authenticator. */
async function addPasskeyPage(c: Ctx, token: string, error?: string) {
  const db = site(c.env)
  const options = await passkeyCreateOptions(c.s, c.env, c.member, await db.memberPasskeys(c.member.id))
  return page(c.s, 'Add a passkey', `<h1>Add a passkey</h1>
<p>Make the new passkey now, on this device or with a security key or password manager.</p>
${alert(error)}
<form method="post" action="/account">
<input type="hidden" name="action" value="register-passkey">
<input type="hidden" name="add" value="${h(token)}">
${passkeyCreate(options, 'Create the new passkey')}
</form>
<p><a href="/account">Cancel</a></p>`, { member: c.member, current: '/account', status: error ? 400 : 200 })
}

export const account = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, undefined, async c => {
  if (req.method == 'GET' || req.method == 'HEAD') return accountPage(c, { message: doneMessage(c.url, DONE) })
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  const db = site(env)
  const form = await readForm(req)
  switch (field(form, 'action')) {
    case 'rename': {
      const name = field(form, 'name')
      if (!name || name.length > LIMITS.name) return accountPage(c, { error: 'Enter your name, at most 100 characters.' })
      await db.rename(c.member.id, name)
      return seeOther('/account?done=renamed')
    }
    case 'end-sessions': {
      const n = await db.endOtherSessions(c.member.id, await sessionHash(req))
      return accountPage(c, { message: n ? `${n} other session${n == 1 ? '' : 's'} ended.` : 'You had no other sessions.' })
    }
    case 'remove-passkey': {
      const error = await confirmed(c, form) ?? await db.removePasskey(c.member.id, field(form, 'passkey'))
      return error ? accountPage(c, { error }) : seeOther('/account?done=removed')
    }
    case 'add-passkey': {
      const had = (await db.memberPasskeys(c.member.id)).length
      const error = await confirmed(c, form)
      if (error) return accountPage(c, { error })
      // Without a passkey, the confirmation has made the first one.
      if (!had) return seeOther('/account?done=passkey')
      return addPasskeyPage(c, await sign({ t: 'add', m: c.member.id, nonce: randomToken(16), exp: Date.now() + FLOW_TTL } satisfies AddToken, await db.secret()))
    }
    case 'add-access': {
      // Only the address this request passed Access with: proof that the member uses it.
      const email = await accessEmail(req, s)
      if (!email || email != field(form, 'email')) return accountPage(c, { error: 'Cloudflare Access doesn\'t vouch for this address in this request. Reload the page and try again.' })
      const error = await confirmed(c, form) ?? await db.addAccessSignIn(c.member.id, c.member.id, email)
      return error ? accountPage(c, { error }) : seeOther('/account?done=access-added')
    }
    case 'remove-access': {
      const error = await confirmed(c, form) ?? await db.removeAccessSignIn(c.member.id, c.member.id, field(form, 'email'))
      return error ? accountPage(c, { error }) : seeOther('/account?done=access-removed')
    }
    case 'register-passkey': {
      const signed = field(form, 'add')
      const at = await verify<AddToken>(signed, await db.secret())
      if (at?.t != 'add' || at.m != c.member.id) return accountPage(c, { error: 'Adding the passkey took too long. Start again.' })
      const passkey = await verifyPasskeyRegistration(field(form, 'passkey_registration'), s, env)
      if (typeof passkey == 'string') return addPasskeyPage(c, signed, passkey)
      if (!await db.useNonce(at.nonce, FLOW_TTL)) return accountPage(c, { error: 'This passkey was added already.' })
      await db.addPasskey(c.member.id, passkey)
      return seeOther('/account?done=passkey')
    }
  }
  return accountPage(c, { error: 'Unknown action.' })
})

/** /confirm-options (POST): request options for a confirmation with one of the member's passkeys (masthead.js). */
export const confirmOptionsRoute = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, undefined, async c => {
  if (req.method != 'POST') return methodNotAllowed('POST').response()
  const options = await confirmOptions(req, s, env, c.member)
  return options ? json(options) : json({ error: 'no_passkey', message: 'You have no passkey to confirm with. Sign in through Cloudflare Access to make one.' }, 409)
})
