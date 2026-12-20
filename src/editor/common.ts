import { sessionMember, verifyConfirmation } from '../auth'
import { type Env, type Settings, site } from '../env'
import { InvalidHostMeta } from '../hostmeta'
import { checkOrigin, field, seeOther } from '../http'
import * as ui from '../pages'
import type { Member, Permission } from '../site'

/** What every editor page gets. */
export interface Ctx {
  req: Request
  url: URL
  s: Settings
  env: Env
  member: Member
}

/**
 * Runs an editor page for a signed-in member, with the permission it needs. Without members, the editor leads to the
 * setup; without a session, to the sign-in. A host-meta.json that Masthead can't read leads to the History page, where
 * an earlier version can be restored.
 */
export async function signedIn(req: Request, s: Settings, env: Env, permission: Permission | undefined,
  handler: (c: Ctx) => Promise<Response>): Promise<Response> {
  const member = await sessionMember(req, env)
  if (!member) return seeOther(await site(env).hasMembers() ? '/login' : '/setup')
  if (permission && !member.permissions.includes(permission))
    return ui.errorPage(s, 'Not allowed', 'Your role in Masthead doesn\'t allow this. Ask an admin.', 403, member)
  if (req.method == 'POST') checkOrigin(req, s.mastheadOrigin)
  try {
    return await handler({ req, url: new URL(req.url), s, env, member })
  } catch (e) {
    if (!(e instanceof InvalidHostMeta)) throw e
    return brokenFile(s, member, e.message)
  }
}

export const brokenFile = (s: Settings, member: Member, message: string) => ui.page(s, 'File can\'t be read', `<h1>A file can't be read</h1>
${ui.alert(message)}
<p>Someone may have imported or restored a broken version. <a href="/history">Restore an earlier version</a> on the History page.</p>`,
{ member, status: 409 })

/** The message a page shows after a change it redirected from (`?done=key`). */
export const doneMessage = (url: URL, messages: Record<string, string>) => messages[url.searchParams.get('done') ?? '']

export const can = (m: Member, p: Permission) => m.permissions.includes(p)

/**
 * Changes to people (and later settings and mentions) need a fresh passkey confirmation in the same request, so that a
 * stolen session alone can't make them. Returns an error message, or undefined if the form carries a valid one.
 */
export async function confirmed(c: Ctx, form: FormData): Promise<string | undefined> {
  if (!await verifyConfirmation(c.req, field(form, 'confirm'), c.s, c.env, c.member))
    return 'This change needs your passkey, and it wasn\'t confirmed. Try again.'
}
