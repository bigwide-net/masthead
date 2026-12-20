import { hashToken, randomToken, sign, verify } from 'pups-core'
import { isEmail } from '../access'
import { createSession, passkeyCreateOptions, verifyPasskeyRegistration } from '../auth'
import { type Env, type Settings, site } from '../env'
import { checkOrigin, field, LIMITS, methodNotAllowed, readForm, seeOther } from '../http'
import { escapeHtml as h, actionButton, alert, confirmForm, confirmNote, errorPage, page, passkeyCreate, status, when } from '../pages'
import { type AccessSignIn, type Invitation, type Member, type Permission, PERMISSIONS, roleOf, ROLES } from '../site'
import { can, confirmed, doneMessage, signedIn, type Ctx } from './common'

/**
 * /people: the members and their permissions, and invitations. Every member sees who is on the team; members with the
 * `people` permission change it, each change confirmed with their passkey. /invite: where an invited person, or a
 * member with a passkey link, registers a passkey.
 */

/** How long the invitation page stays valid once it is open. */
const FLOW_TTL = 30 * 60_000

const DESCRIPTIONS: Record<Permission, string> = {
  profile: 'Profile: properties, about, contact, images and links',
  feeds: 'Feeds',
  pages: 'Pages',
  blogroll: 'Blog roll',
  mentions: 'Mentions: recipients and rules',
  people: 'People: members and invitations',
  settings: 'Settings: import, and restoring host-meta.json',
}

const DONE: Record<string, string> = {
  role: 'The role was changed.', removed: 'The member was removed.', revoked: 'The link was revoked.',
  added: 'The member was added. They sign in with Cloudflare Access.', 'access-added': 'The address was added.',
  'access-removed': 'The address was removed, and the sessions it started ended.',
}

/** A member's ways to sign in, for the table. */
const signInText = (passkeys: number, access: AccessSignIn[]) =>
  [passkeys || !access.length ? `${passkeys} passkey${passkeys == 1 ? '' : 's'}` : '', ...access.map(a => `Access: ${h(a.email)}`)].filter(Boolean).join(', ')

/** The email field of a form, lower-cased, or an error. */
function emailField(form: FormData): string | { error: string } {
  const email = field(form, 'email').toLowerCase()
  return isEmail(email) ? email : { error: 'Enter the email address the person signs in to Cloudflare Access with.' }
}

/** The role fields: the two presets, or a list of permissions. */
function roleFields(permissions: readonly Permission[] = ROLES.editor) {
  const role = roleOf(permissions)
  const preset = role == 'Admin' ? 'admin' : role == 'Editor' ? 'editor' : 'custom'
  const radio = (value: string, label: string) =>
    `<p><label><input type="radio" name="role" value="${value}"${value == preset ? ' checked' : ''}> ${label}</label></p>`
  return `<fieldset>
<legend>Role</legend>
${radio('admin', 'Admin: everything, including people and settings')}
${radio('editor', 'Editor: profile, feeds, pages and blog roll')}
${radio('custom', 'Only these permissions:')}
<ul>
${PERMISSIONS.map(p => `<li><label><input type="checkbox" name="permission" value="${p}"${preset == 'custom' && permissions.includes(p) ? ' checked' : ''}> ${h(DESCRIPTIONS[p])}</label></li>`).join('\n')}
</ul>
</fieldset>`
}

/** The permissions the role fields chose, or an error. */
function chosenPermissions(form: FormData): Permission[] | string {
  const role = field(form, 'role')
  if (role == 'admin' || role == 'editor') return [...ROLES[role]]
  const list = PERMISSIONS.filter(p => form.getAll('permission').includes(p))
  return role == 'custom' && list.length ? list : 'Choose a role, or at least one permission.'
}

async function peoplePage(c: Ctx, o: { message?: string; error?: string; link?: { name: string; url: string; member: boolean } } = {}) {
  const db = site(c.env)
  const members = await db.members()
  const manage = can(c.member, 'people')
  const editing = manage && members.find(m => m.id == c.url.searchParams.get('member'))
  if (editing) return memberPage(c, editing, o)
  const invitations = manage ? await db.invitations() : []
  const passkeys = await db.passkeys()
  const access = await db.accessSignIns()
  const name = (id: string) => members.find(m => m.id == id)?.name ?? 'a former member'
  return page(c.s, 'People', `<h1>People</h1>
<p>The members who edit the profile of ${h(c.s.siteHost)}. Every change is logged with who made it, on the History page.</p>
${status(o.message)}
${alert(o.error)}
${o.link ? linkCreated(o.link) : ''}
<section>
<h2>Members</h2>
<table>
<thead><tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Signs in with</th><th scope="col">Member since</th>${manage ? '<th scope="col">Actions</th>' : ''}</tr></thead>
<tbody>
${members.map(m => `<tr><th scope="row">${h(m.name)}${m.id == c.member.id ? ' (you)' : ''}</th><td>${h(roleOf(m.permissions))}</td>
<td>${signInText(passkeys.filter(p => p.memberId == m.id).length, access.filter(a => a.memberId == m.id))}</td><td>${when(m.createdAt)}</td>${manage ? `<td><a href="/people?member=${encodeURIComponent(m.id)}">Change</a></td>` : ''}</tr>`).join('\n')}
</tbody>
</table>
</section>
${manage ? `<section>
<h2>Invite someone</h2>
<p>Masthead makes a link that works once, for 7 days. Send it to them yourself: with it, they make a passkey and are a member.</p>
${confirmNote}
${confirmForm('/people', 'invite', 'Make an invitation link', {}, `<p><label>Name <input name="name" maxlength="${LIMITS.name}" required></label></p>
${roleFields()}
`)}
</section>
${c.s.access ? `<section>
<h2>Add someone who signs in with Cloudflare Access</h2>
<p>They sign in with the address Cloudflare Access vouches for, without a link. Their first change that needs a confirmation makes a passkey.</p>
${confirmForm('/people', 'add-access', 'Add the member', {}, `<p><label>Name <input name="name" maxlength="${LIMITS.name}" required></label></p>
<p><label>Email address in Cloudflare Access <input type="email" name="email" maxlength="254" required></label></p>
${roleFields()}
`)}
</section>` : ''}
${invitations.length ? `<section>
<h2>Open links</h2>
<table>
<thead><tr><th scope="col">For</th><th scope="col">What</th><th scope="col">Made by</th><th scope="col">Valid until</th><th scope="col">Actions</th></tr></thead>
<tbody>
${invitations.map(i => invitationRow(i, name)).join('\n')}
</tbody>
</table>
</section>` : ''}` : '<p>Only admins can invite people or change roles.</p>'}`,
  { member: c.member, current: '/people', status: o.error ? 400 : 200 })
}

const invitationRow = (i: Invitation, name: (id: string) => string) => `<tr><th scope="row">${h(i.name)}</th>
<td>${i.memberId ? 'A new passkey' : `Invitation as ${h(roleOf(i.permissions))}`}</td><td>${h(name(i.createdBy))}</td><td>${when(i.expiresAt)}</td>
<td>${actionButton('/people', 'revoke', 'Revoke', { invitation: i.idHash })}</td></tr>`

const linkCreated = (l: { name: string; url: string; member: boolean }) => `<section aria-label="New link">
<p role="status">${l.member ? `The passkey link for ${h(l.name)} is ready.` : `The invitation for ${h(l.name)} is ready.`}
Copy it now: Masthead shows it only once. It works once, until ${when(Date.now() + 7 * 24 * 3600_000)}.</p>
<p><label>Link <input readonly value="${h(l.url)}" size="60"></label></p>
<p>Send it on a channel you trust: whoever opens it first ${l.member ? `can sign in as ${h(l.name)}` : 'becomes the member'}.</p>
</section>`

async function memberPage(c: Ctx, m: Member, o: { message?: string; error?: string; link?: { name: string; url: string; member: boolean } }) {
  const self = m.id == c.member.id
  const access = await site(c.env).accessSignIns(m.id)
  return page(c.s, m.name, `<h1>${h(m.name)}${self ? ' (you)' : ''}</h1>
<p>Member since ${when(m.createdAt)}. Role: ${h(roleOf(m.permissions))}.</p>
${status(o.message)}
${alert(o.error)}
${o.link ? linkCreated(o.link) : ''}
${confirmNote}
<section>
<h2>Role</h2>
${confirmForm('/people', 'role', 'Change the role', { member: m.id }, roleFields(m.permissions))}
</section>
<section>
<h2>Lost passkey</h2>
<p>A passkey link lets ${self ? 'you' : h(m.name)} add a passkey, for example after losing a phone. It works once, for 7 days. The other passkeys stay.</p>
${confirmForm('/people', 'passkey-link', 'Make a passkey link', { member: m.id })}
</section>
${c.s.access || access.length ? `<section>
<h2>Cloudflare Access</h2>
${access.length ? `<ul>
${access.map(a => `<li>${h(a.email)}, ${a.lastUsedAt ? `last used ${when(a.lastUsedAt)}` : 'not used yet'} ${confirmForm('/people', 'remove-access', 'Remove', { member: m.id, email: a.email })}</li>`).join('\n')}
</ul>` : `<p>${self ? 'You don\'t' : `${h(m.name)} doesn't`} sign in with Cloudflare Access.</p>`}
${c.s.access ? confirmForm('/people', 'add-access-email', 'Add the address', { member: m.id },
  `<p><label>Email address in Cloudflare Access <input type="email" name="email" maxlength="254" required></label></p>\n`) : ''}
</section>` : ''}
<section>
<h2>Remove</h2>
<p>${self ? 'You' : h(m.name)} can't sign in any more, and ${self ? 'your' : 'their'} sessions end at once. What ${self ? 'you' : 'they'} changed stays, and so does the log.</p>
${confirmForm('/people', 'remove', self ? 'Remove yourself' : `Remove ${m.name}`, { member: m.id })}
</section>
<p><a href="/people">Back to People</a></p>`, { member: c.member, current: '/people', status: o.error ? 400 : 200 })
}

/** Makes an invitation (or, for a member, a passkey link). Returns its URL; only the token's hash is stored. */
async function makeLink(c: Ctx, i: { name: string; permissions: Permission[]; memberId?: string }) {
  const token = randomToken()
  await site(c.env).createInvitation(c.member.id, await hashToken(token), i)
  return `${c.s.mastheadOrigin}/invite?t=${token}`
}

export const people = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, undefined, async c => {
  if (req.method == 'GET' || req.method == 'HEAD') return peoplePage(c, { message: doneMessage(c.url, DONE) })
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  if (!can(c.member, 'people')) return errorPage(s, 'Not allowed', 'Your role in Masthead doesn\'t allow this. Ask an admin.', 403, c.member)
  const db = site(env)
  const form = await readForm(req)
  const action = field(form, 'action')
  const target = await db.member(field(form, 'member'))
  const back = (done: string) => seeOther(target && action != 'remove' ? `/people?member=${encodeURIComponent(target.id)}&done=${done}` : `/people?done=${done}`)

  // Revoking only takes a link away: no confirmation.
  if (action == 'revoke') {
    await db.revokeInvitation(c.member.id, field(form, 'invitation'))
    return back('revoked')
  }
  if (target) c.url.searchParams.set('member', target.id)
  const error = await confirmed(c, form)
  if (error) return peoplePage(c, { error })

  switch (action) {
    case 'invite': {
      const name = field(form, 'name')
      if (!name || name.length > LIMITS.name) return peoplePage(c, { error: 'Enter the name of the person, at most 100 characters.' })
      const permissions = chosenPermissions(form)
      if (typeof permissions == 'string') return peoplePage(c, { error: permissions })
      return peoplePage(c, { link: { name, url: await makeLink(c, { name, permissions }), member: false } })
    }
    case 'add-access': {
      if (!c.s.access) break
      const name = field(form, 'name')
      if (!name || name.length > LIMITS.name) return peoplePage(c, { error: 'Enter the name of the person, at most 100 characters.' })
      const email = emailField(form)
      if (typeof email != 'string') return peoplePage(c, email)
      const permissions = chosenPermissions(form)
      if (typeof permissions == 'string') return peoplePage(c, { error: permissions })
      const added = await db.addAccessMember(c.member.id, randomToken(16), name, permissions, email)
      return typeof added == 'string' ? peoplePage(c, { error: added }) : seeOther(`/people?member=${encodeURIComponent(added.id)}&done=added`)
    }
    case 'add-access-email': {
      if (!target || !c.s.access) break
      const email = emailField(form)
      const err = typeof email == 'string' ? await db.addAccessSignIn(c.member.id, target.id, email) : email.error
      return err ? peoplePage(c, { error: err }) : back('access-added')
    }
    case 'remove-access': {
      if (!target) break
      const err = await db.removeAccessSignIn(c.member.id, target.id, field(form, 'email').toLowerCase())
      return err ? peoplePage(c, { error: err }) : back('access-removed')
    }
    case 'role': {
      if (!target) break
      const permissions = chosenPermissions(form)
      const err = typeof permissions == 'string' ? permissions : await db.setPermissions(c.member.id, target.id, permissions)
      return err ? peoplePage(c, { error: err }) : back('role')
    }
    case 'passkey-link':
      if (!target) break
      return peoplePage(c, { link: { name: target.name, url: await makeLink(c, { name: target.name, permissions: [], memberId: target.id }), member: true } })
    case 'remove': {
      if (!target) break
      const err = await db.removeMember(c.member.id, target.id)
      return err ? peoplePage(c, { error: err }) : back('removed')
    }
  }
  c.url.searchParams.delete('member')
  return peoplePage(c, { error: 'There is no such member, or the form was incomplete.' })
})

// --- /invite --------------------------------------------------------------------------------------

interface JoinToken {
  t: 'join'
  /** The invitation's token hash. */
  h: string
  /** The new member's id, or the invited member's: the passkey's user handle. */
  id: string
  exp: number
}

const invalid = (s: Settings) => errorPage(s, 'Link not valid', 'This link doesn\'t work any more: it was used, revoked, or is older than 7 days. Ask an admin for a new one.', 404)

async function invitePage(s: Settings, env: Env, i: Invitation, error?: string) {
  const db = site(env)
  const member = i.memberId ? await db.member(i.memberId) : undefined
  if (i.memberId && !member) return invalid(s)
  const id = member?.id ?? randomToken(16)
  const join = await sign({ t: 'join', h: i.idHash, id, exp: Math.min(i.expiresAt, Date.now() + FLOW_TTL) } satisfies JoinToken, await db.secret())
  const options = await passkeyCreateOptions(s, env, { id, name: i.name }, member ? await db.memberPasskeys(member.id) : [])
  return page(s, member ? 'Add a passkey' : 'Join Masthead', `<h1>${member ? `A new passkey for ${h(i.name)}` : `Welcome, ${h(i.name)}`}</h1>
${member ? '<p>Make a passkey on this device to sign in to Masthead again.</p>'
    : `<p>You are invited to edit the profile of <strong>${h(s.siteHost)}</strong> with Masthead, as ${h(roleOf(i.permissions))}.</p>
<p>You sign in with a passkey: your device's screen lock, a password manager or a security key. There is no password.</p>`}
${alert(error)}
<form method="post" action="/invite">
<input type="hidden" name="join" value="${h(join)}">
${passkeyCreate(options, member ? 'Create the passkey' : 'Create a passkey and join')}
</form>`, { status: error ? 400 : 200, headers: { 'referrer-policy': 'no-referrer' } })
}

/** /invite?t=…: the page of an invitation or passkey link. Works without a session. */
export async function invite(req: Request, s: Settings, env: Env): Promise<Response> {
  const db = site(env)
  if (req.method == 'GET' || req.method == 'HEAD') {
    const t = new URL(req.url).searchParams.get('t') ?? ''
    const i = t && t.length <= 64 ? await db.invitation(await hashToken(t)) : undefined
    return i ? invitePage(s, env, i) : invalid(s)
  }
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  checkOrigin(req, s.mastheadOrigin)
  const form = await readForm(req)
  const jt = await verify<JoinToken>(field(form, 'join'), await db.secret())
  const i = jt?.t == 'join' ? await db.invitation(jt.h) : undefined
  if (!jt || !i) return invalid(s)
  const passkey = await verifyPasskeyRegistration(field(form, 'passkey_registration'), s, env)
  if (typeof passkey == 'string') return invitePage(s, env, i, passkey)
  const member = await db.acceptInvitation(jt.h, jt.id, passkey)
  if (!member) return invalid(s)
  return seeOther(i.memberId ? '/account?done=passkey' : '/?joined', { 'set-cookie': await createSession(env, member.id) })
}
