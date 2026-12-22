// The script of the Masthead editor, bundled into public/assets/masthead.js (`npm run build`). Every page works
// without it, except what needs a passkey; it adds:
//
// - Passkeys: a button with `data-passkey-create` registers a passkey with the options in #passkey-create-options,
//   puts the result into the form's `passkey_registration` field and sends the form; one with `data-passkey-get` asks
//   for a passkey with the options in #passkey-get-options and sends the assertion in `passkey`. A button with
//   `data-passkey-confirm` confirms a change: it gets options from /confirm-options and sends the assertion in `confirm`
//   (or, for a member without a passkey, the registration of their first one).
// - Markdown preview: a textarea with `data-markdown-preview="<id>"` renders into the element with that id, as readers
//   render it (postviewer); an element with `data-markdown-from="<id>"` renders the JSON string in that script element.
// - Order by drag and drop: the items of `<ol data-sortable="<path>">` carry `data-href`; dropping one posts the new
//   order to the path (`action=order`, `href` in order).
// - The image cropper of the Images page (cropper.ts).

import { renderMarkdown } from '../../lib/postviewer/src/markdown'
import { initCropper } from './cropper'

// --- Passkeys -----------------------------------------------------------------------------

const b64u = {
  dec: (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0)).buffer,
  enc: (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
}

const jsonOf = (id: string) => {
  const el = document.getElementById(id)
  return el && JSON.parse(el.textContent ?? 'null')
}

function credentialJSON(cred: PublicKeyCredential): unknown {
  if (cred.toJSON) return cred.toJSON()
  const r = cred.response as AuthenticatorResponse & Record<string, ArrayBuffer | null | undefined> & { getTransports?: () => string[] }
  const response: Record<string, unknown> = {}
  for (const k of ['clientDataJSON', 'authenticatorData', 'signature', 'userHandle', 'attestationObject'])
    if (r[k]) response[k] = b64u.enc(r[k]!)
  if (r.getTransports) response.transports = r.getTransports()
  return {
    id: cred.id, rawId: b64u.enc(cred.rawId), type: cred.type, response,
    clientExtensionResults: cred.getClientExtensionResults(), authenticatorAttachment: cred.authenticatorAttachment,
  }
}

type Json = Record<string, any>
const PKC = PublicKeyCredential as any
const requestOptions = (o: Json): PublicKeyCredentialRequestOptions => PKC.parseRequestOptionsFromJSON
  ? PKC.parseRequestOptionsFromJSON(o)
  : { ...o, challenge: b64u.dec(o.challenge), allowCredentials: (o.allowCredentials ?? []).map((c: Json) => ({ ...c, id: b64u.dec(c.id) })) }
const creationOptions = (o: Json): PublicKeyCredentialCreationOptions => PKC.parseCreationOptionsFromJSON
  ? PKC.parseCreationOptionsFromJSON(o)
  : { ...o, challenge: b64u.dec(o.challenge), user: { ...o.user, id: b64u.dec(o.user.id) },
      excludeCredentials: (o.excludeCredentials ?? []).map((c: Json) => ({ ...c, id: b64u.dec(c.id) })) } as PublicKeyCredentialCreationOptions

// Browsers' WebAuthn messages are technical: say in plain words what happened.
const passkeyError = (err: unknown, what: string) => what + ' ' + ({
  NotAllowedError: 'It was cancelled or took too long. Try again.',
  AbortError: 'It was cancelled. Try again.',
  InvalidStateError: 'This device already has a passkey for Masthead.',
  SecurityError: 'This browser does not allow passkeys for this site.',
  NotSupportedError: 'This browser or device does not support passkeys.',
} as Record<string, string>)[(err as Error | undefined)?.name ?? ''] || 'Try again.'

function showError(form: HTMLFormElement, message: string) {
  let el = form.querySelector('[data-passkey-error]')
  if (!el) {
    el = document.createElement('p')
    el.setAttribute('role', 'alert')
    el.setAttribute('data-passkey-error', '')
    form.prepend(el)
  }
  el.textContent = message
}

const ceremonies = {
  'data-passkey-create': {
    field: 'passkey_registration',
    run: () => navigator.credentials.create({ publicKey: creationOptions(jsonOf('passkey-create-options')) }),
    failed: 'The passkey could not be created.',
  },
  'data-passkey-get': {
    field: 'passkey',
    run: () => navigator.credentials.get({ publicKey: requestOptions(jsonOf('passkey-get-options')) }),
    failed: 'The passkey did not work.',
  },
}

// A change that needs a confirmation: fresh options from /confirm-options, then the assertion goes into `confirm`.
document.addEventListener('click', async e => {
  const button = (e.target as Element).closest?.('[data-passkey-confirm]') as HTMLButtonElement | null
  const form = button?.form
  if (!form || !form.reportValidity()) return
  button.disabled = true
  try {
    const res = await fetch('/confirm-options', { method: 'POST', credentials: 'same-origin' })
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message ?? 'no options')
    // `{ create }`: a member who signs in with Cloudflare Access only makes their first passkey as the confirmation.
    const options = await res.json()
    const cred = options.create
      ? await navigator.credentials.create({ publicKey: creationOptions(options.create) })
      : await navigator.credentials.get({ publicKey: requestOptions(options) })
    form.querySelector<HTMLInputElement>('input[name="confirm"]')!.value = JSON.stringify(credentialJSON(cred as PublicKeyCredential))
    form.submit()
  } catch (err) {
    showError(form, passkeyError(err, 'The change was not confirmed.'))
    button.disabled = false
  }
})

document.addEventListener('click', async e => {
  for (const [attr, c] of Object.entries(ceremonies)) {
    const button = (e.target as Element).closest?.(`[${attr}]`) as HTMLButtonElement | null
    if (!button?.form) continue
    const form = button.form
    button.disabled = true
    try {
      form.querySelector<HTMLInputElement>(`input[name="${c.field}"]`)!.value = JSON.stringify(credentialJSON(await c.run() as PublicKeyCredential))
      form.submit()
    } catch (err) {
      showError(form, passkeyError(err, c.failed))
      button.disabled = false
    }
    return
  }
})

// --- Markdown preview -----------------------------------------------------------------------

function render(target: HTMLElement, markdown: string) {
  const base = target.dataset.base ?? location.href
  try {
    target.replaceChildren(markdown.trim() ? renderMarkdown(markdown, base) : '')
  } catch {
    target.textContent = 'The preview failed.'
  }
}

for (const area of document.querySelectorAll<HTMLTextAreaElement>('textarea[data-markdown-preview]')) {
  const target = document.getElementById(area.dataset.markdownPreview!)
  if (!target) continue
  let timer: ReturnType<typeof setTimeout> | undefined
  area.addEventListener('input', () => {
    clearTimeout(timer)
    timer = setTimeout(() => render(target, area.value), 200)
  })
  render(target, area.value)
}

for (const target of document.querySelectorAll<HTMLElement>('[data-markdown-from]'))
  render(target, String(jsonOf(target.dataset.markdownFrom!) ?? ''))

// --- Order by drag and drop -----------------------------------------------------------------

for (const list of document.querySelectorAll<HTMLOListElement>('ol[data-sortable]')) {
  let dragged: HTMLLIElement | undefined
  const initial = () => [...list.children].map(li => (li as HTMLElement).dataset.href)
  let before = initial()
  list.addEventListener('dragstart', e => {
    dragged = (e.target as Element).closest?.('li[data-href]') as HTMLLIElement ?? undefined
    if (!dragged) return
    before = initial()
    e.dataTransfer?.setData('text/plain', dragged.dataset.href!)
    dragged.setAttribute('aria-grabbed', 'true')
  })
  list.addEventListener('dragover', e => {
    const over = (e.target as Element).closest?.('li[data-href]') as HTMLLIElement | null
    if (!dragged || !over || over == dragged) return
    e.preventDefault()
    const r = over.getBoundingClientRect()
    list.insertBefore(dragged, e.clientY > r.top + r.height / 2 ? over.nextSibling : over)
  })
  list.addEventListener('drop', e => e.preventDefault())
  list.addEventListener('dragend', () => {
    if (!dragged) return
    dragged.removeAttribute('aria-grabbed')
    dragged = undefined
    const hrefs = initial()
    if (hrefs.join('\n') == before.join('\n')) return
    const form = document.createElement('form')
    form.method = 'post'
    form.action = list.dataset.sortable!
    const add = (name: string, value: string) => {
      const input = document.createElement('input')
      input.type = 'hidden'
      input.name = name
      input.value = value
      form.append(input)
    }
    add('action', 'order')
    for (const href of hrefs) add('href', href!)
    document.body.append(form)
    form.submit()
  })
}

initCropper()

/** Without scripting the navigation stays visible at every width. */
const menu = document.getElementById('menu')
if (menu) {
  menu.hidden = false
  menu.addEventListener('click', () => {
    menu.setAttribute('aria-expanded', String(menu.getAttribute('aria-expanded') !== 'true'))
  })
}
