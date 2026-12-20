import type { Settings } from './env'
import type { Member, Permission } from './site'

/**
 * The editor's HTML: plain semantic markup without classes or inline styles. The look comes from
 * /assets/masthead.css, the passkey ceremonies from /assets/masthead.js (both in public/). Without the script, nothing
 * that needs a passkey works; the pages say so.
 */

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const h = escapeHtml

/** The editor's pages, each shown to members who may use it. */
const NAV: [string, string, Permission?][] = [['/', 'Overview'], ['/profile', 'Profile', 'profile'], ['/images', 'Images', 'profile'],
  ['/feeds', 'Feeds', 'feeds'], ['/pages', 'Pages', 'pages'], ['/links', 'Links', 'profile'], ['/blogroll', 'Blog roll', 'blogroll'],
  ['/contact', 'Contact', 'profile'], ['/mentions', 'Mentions', 'mentions'], ['/people', 'People'], ['/history', 'History'], ['/preview', 'Preview']]

export interface PageOptions {
  /** The signed-in member: the page gets the navigation. */
  member?: Member
  /** The path of the page, marked in the navigation. */
  current?: string
  status?: number
  headers?: Record<string, string>
}

export function page(s: Settings, title: string, body: string, o: PageOptions = {}): Response {
  const nav = o.member ? `<nav aria-label="Masthead">
<ul>
${NAV.filter(([, , p]) => !p || o.member!.permissions.includes(p))
    .map(([href, label]) => `<li><a href="${href}"${href == o.current ? ' aria-current="page"' : ''}>${label}</a></li>`).join('\n')}
</ul>
<form method="post" action="/logout"><p><a href="/account"${o.current == '/account' ? ' aria-current="page"' : ''}>${h(o.member.name)}</a> · <button>Sign out</button></p></form>
</nav>` : ''
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${h(title)} · Masthead</title>
<link rel="stylesheet" href="/assets/masthead.css">
</head>
<body>
<header>
<p>Masthead for <strong>${h(s.siteHost)}</strong></p>
${nav}
</header>
<main>
${body}
</main>
<script src="/assets/masthead.js" defer></script>
</body>
</html>
`, {
    status: o.status ?? 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-opener-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https: data: blob:; connect-src 'self'; " +
        "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...o.headers,
    },
  })
}

export const alert = (message?: string) => message ? `<p role="alert">${h(message)}</p>` : ''
export const status = (message?: string) => message ? `<p role="status">${h(message)}</p>` : ''

export const errorPage = (s: Settings, title: string, message: string, code = 400, member?: Member) =>
  page(s, title, `<h1>${h(title)}</h1>\n${alert(message)}`, { status: code, member })

/** A list of warnings, if there are any. */
export const warnings = (list: string[] | undefined, label = 'Warnings') => list?.length
  ? `<section aria-label="${h(label)}"><ul>\n${list.map(w => `<li>${h(w)}</li>`).join('\n')}\n</ul></section>` : ''

/** A link to a web address; other URLs (e.g. javascript: from an imported file) are only shown as text. */
export const extLink = (url: string, text = url) => /^https?:\/\//i.test(url) ? `<a href="${h(url)}">${h(text)}</a>` : h(text)

/** A date for people, in UTC. */
export const when = (d: Date | number | string) => new Date(d).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

/** A <select> with the given options; `''` is the label of the empty option, if there is one. */
export const select = (name: string, value: string, options: [string, string][], attrs = '') =>
  `<select name="${h(name)}"${attrs}>${options.map(([v, l]) => `<option value="${h(v)}"${v == value ? ' selected' : ''}>${h(l)}</option>`).join('')}</select>`

/** A form with one button that posts an action, with hidden fields. */
export const actionButton = (path: string, action: string, label: string, fields: Record<string, string> = {}, attrs = '') =>
  `<form method="post" action="${h(path)}"><input type="hidden" name="action" value="${h(action)}">${Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${h(k)}" value="${h(v)}">`).join('')}<button${attrs}>${h(label)}</button></form>`

/** JSON for the page script. */
export const jsonScript = (id: string, value: unknown) =>
  `<script type="application/json" id="${id}">${JSON.stringify(value).replace(/</g, '\\u003c')}</script>`

const NEEDS_SCRIPT = '<noscript><p role="alert">Passkeys need JavaScript. Turn it on for this page.</p></noscript>'

/** A button that registers a passkey (masthead.js) and sends the form with it in `passkey_registration`. */
export const passkeyCreate = (options: object, label: string) => `${jsonScript('passkey-create-options', options)}
<input type="hidden" name="passkey_registration" value="">
<p><button type="button" data-passkey-create>${h(label)}</button></p>
${NEEDS_SCRIPT}`

/** A button that asks for a passkey (masthead.js) and sends the form with the assertion in `passkey`. */
const passkeyGet = (options: object, label: string) => `${jsonScript('passkey-get-options', options)}
<input type="hidden" name="passkey" value="">
<p><button type="button" data-passkey-get>${h(label)}</button></p>
${NEEDS_SCRIPT}`

/**
 * A form for a change that needs a fresh passkey confirmation: its button asks for one of the member's passkeys
 * (masthead.js, with options from /confirm-options) and sends the form with the assertion in `confirm`.
 */
export const confirmForm = (path: string, action: string, label: string, fields: Record<string, string> = {}, body = '') =>
  `<form method="post" action="${h(path)}"><input type="hidden" name="action" value="${h(action)}">${Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${h(k)}" value="${h(v)}">`).join('')}
${body}<input type="hidden" name="confirm" value=""><button type="button" data-passkey-confirm>${h(label)}</button></form>`

/** Says that a change needs a passkey, where a page has such changes. */
export const confirmNote = `<p>Changes on this page ask for your passkey again.</p>\n${NEEDS_SCRIPT}`

// --- Setup and recovery -------------------------------------------------------------------------

export const setupSecretPage = (s: Settings, error?: string, name = '') => page(s, 'Set up Masthead', `<h1>Set up Masthead</h1>
<p>Masthead manages the profile of <strong>${h(s.siteHost)}</strong>. You become its first admin; you can invite others later.</p>
${alert(error)}
<form method="post">
<input type="hidden" name="step" value="secret">
<p><label>Bootstrap secret <input type="password" name="secret" autocomplete="off" required></label></p>
<p><label>Your name <input name="name" value="${h(name)}" maxlength="100" autocomplete="name" required></label></p>
<p><button>Continue</button></p>
</form>`, { status: error ? 400 : 200 })

export const setupPasskeyPage = (s: Settings, token: string, name: string, options: object, error?: string) =>
  page(s, 'Set up Masthead', `<h1>Your passkey</h1>
<p>${h(name)}, you sign in to Masthead with a passkey: your device's screen lock, a password manager or a security key. There is no password.</p>
${alert(error)}
<form method="post">
<input type="hidden" name="step" value="passkey">
<input type="hidden" name="setup" value="${h(token)}">
${passkeyCreate(options, 'Create a passkey')}
</form>`, { status: error ? 400 : 200 })

export const recoverSecretPage = (s: Settings, error?: string) => page(s, 'Recover access', `<h1>Recover access</h1>
<p>With the recovery secret, an admin who lost their passkeys registers a new one. It replaces all their passkeys and ends their sessions.</p>
${alert(error)}
<form method="post">
<input type="hidden" name="step" value="secret">
<p><label>Recovery secret <input type="password" name="secret" autocomplete="off" required></label></p>
<p><button>Continue</button></p>
</form>`, { status: error ? 400 : 200 })

export const recoverMemberPage = (s: Settings, token: string, admins: Member[], error?: string) => page(s, 'Recover access', `<h1>Who are you?</h1>
${alert(error)}
<form method="post">
<input type="hidden" name="step" value="member">
<input type="hidden" name="recover" value="${h(token)}">
<fieldset>
<legend>The admin who gets a new passkey</legend>
${admins.map((m, i) => `<p><label><input type="radio" name="member" value="${h(m.id)}"${i ? '' : ' checked'}> ${h(m.name)}</label></p>`).join('\n')}
</fieldset>
<p><button>Continue</button></p>
</form>`, { status: error ? 400 : 200 })

export const recoverPasskeyPage = (s: Settings, token: string, member: Member, options: object, error?: string) =>
  page(s, 'Recover access', `<h1>A new passkey for ${h(member.name)}</h1>
${alert(error)}
<form method="post">
<input type="hidden" name="step" value="passkey">
<input type="hidden" name="recover" value="${h(token)}">
${passkeyCreate(options, 'Create the new passkey')}
</form>`, { status: error ? 400 : 200 })

export const recoveredPage = (s: Settings, member: Member) => page(s, 'Access recovered', `<h1>Access recovered</h1>
${status(`${member.name} has a new passkey. Their other passkeys and sessions are gone.`)}
<p>Delete the recovery secret now, e.g. with <code>wrangler secret delete RECOVERY_SECRET</code>: the same value doesn't work a second time anyway.</p>
<p><a href="/login">Sign in</a></p>`)

// --- Sign-in --------------------------------------------------------------------------------------

/** `access`: the email a request passed Cloudflare Access with, and whether a member signs in with it. */
export const loginPage = (s: Settings, options: object | undefined, o: { error?: string; access?: { email: string; member: boolean } } = {}) =>
  page(s, 'Sign in', `<h1>Sign in</h1>
${alert(o.error)}
${o.access ? o.access.member ? `<form method="post">
<input type="hidden" name="method" value="access">
<p><button>Continue as ${h(o.access.email)}</button></p>
<p>You are signed in to Cloudflare Access with this address.</p>
</form>` : `<p>You are signed in to Cloudflare Access as ${h(o.access.email)}, but no member of Masthead uses this address. Ask an admin to add it on the People page.</p>` : ''}
${options ? `<form method="post">
${passkeyGet(options, 'Sign in with your passkey')}
</form>` : o.access ? '' : '<p role="alert">Nobody can sign in: no member has a passkey. An admin can recover access with the recovery secret.</p>'}`,
  { status: o.error ? 400 : 200 })

// --- Overview -------------------------------------------------------------------------------------

export interface FileState {
  path: string
  url: string
  /** Masthead's copy: when it was written and by whom. */
  stored?: { uploaded: Date; by: string }
  /** Without a copy: whether the website serves the file, or why not. */
  origin?: { ok: true } | { ok: false; reason: string }
}

export interface OverviewOptions {
  welcome?: boolean
  joined?: boolean
  messages?: string[]
  canImport: boolean
}

const fileRow = (f: FileState) => `<tr>
<th scope="row"><a href="${h(f.url)}">${h(f.path)}</a></th>
<td>${f.stored ? `In Masthead since ${when(f.stored.uploaded)}`
    : f.origin?.ok ? 'Served by your website, not imported yet'
    : `Missing: ${h(f.origin?.reason ?? 'unknown')}`}</td>
</tr>`

export function overviewPage(s: Settings, member: Member, files: FileState[], o: OverviewOptions): Response {
  const importable = files.filter(f => !f.stored && f.origin?.ok).length
  return page(s, 'Overview', `<h1>${o.welcome || o.joined ? `Welcome, ${h(member.name)}` : 'Overview'}</h1>
${o.welcome ? status('Masthead is set up, and you are its first admin.') : ''}
${o.joined ? status('You are a member now. You sign in with the passkey you just made.') : ''}
${(o.messages ?? []).map(m => status(m)).join('\n')}
<section>
<h2>The files on ${h(s.siteHost)}</h2>
<p>Masthead serves these files for your website. While it has no copy of one, your website's own file is served, if it has one.</p>
<table>
<thead><tr><th scope="col">File</th><th scope="col">State</th></tr></thead>
<tbody>
${files.map(fileRow).join('\n')}
</tbody>
</table>
${importable && o.canImport ? `<form method="post" action="/import">
<p>Take over the ${importable == 1 ? 'file' : `${importable} files`} your website serves now, so you can edit ${importable == 1 ? 'it' : 'them'} here.</p>
<p><button>Import from your website</button></p>
</form>` : ''}
</section>`, { member, current: '/' })
}
