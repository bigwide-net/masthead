import type { Env, Settings } from '../env'
import { isEmail } from '../access'
import { Conflict, readText, writeFile } from '../files'
import { readHostMeta } from '../hostmeta'
import { field, methodNotAllowed, readForm, seeOther } from '../http'
import { escapeHtml as h, alert, page, select, status } from '../pages'
import { profileValues } from '../profile'
import { type Address, applyContact, contactForm, type ContactForm, emptyAddress, type Entry, type EntryType, parseVcard } from '../vcard'
import { doneMessage, signedIn, type Ctx } from './common'

/**
 * /contact: contact.vcf (ContactSpec) as a form. Properties the form doesn't show stay in the file as they are. The
 * file is written only if it is still the version the page showed.
 */

export const CONTACT = 'contact.vcf'

const TYPES: [EntryType, string][] = [['work', 'Work'], ['home', 'Home'], ['cell', 'Mobile'], ['other', 'Other']]
const LISTS = [['email', 'emails', 'Email addresses', 'email'], ['tel', 'phones', 'Phone numbers', 'tel'], ['url', 'urls', 'Web addresses', 'url']] as const
const MAX_ENTRIES = 20

function contactPage(c: Ctx, f: ContactForm, etag: string, o: { message?: string; error?: string } = {}): Response {
  const rows = (prefix: string, entries: Entry[], inputType: string) => [...entries, { value: '', type: 'work' as EntryType }]
    .map((e, i) => `<li><label>Value <input type="${inputType}" name="${prefix}_value_${i}" value="${h(e.value)}" maxlength="250"></label>
<label>Type ${select(`${prefix}_type_${i}`, e.type, TYPES)}</label></li>`).join('\n')
  const a = f.address
  const adr = (key: keyof Address, label: string) => `<p><label>${label} <input name="adr_${key}" value="${h(a[key])}" maxlength="200"></label></p>`
  return page(c.s, 'Contact', `<h1>Contact</h1>
<p>How people reach the organization: <a href="${h(c.s.siteOrigin)}/.well-known/contact.vcf">contact.vcf</a>. Leave a field empty to remove it.</p>
${status(o.message)}
${alert(o.error)}
<form method="post" action="/contact">
<input type="hidden" name="etag" value="${h(etag)}">
<p><label>Name <input name="name" value="${h(f.name)}" maxlength="200"></label><br><small>Who the card is for. Without a name, the organization's.</small></p>
<p><label>Organization <input name="org" value="${h(f.org)}" maxlength="200"></label></p>
${LISTS.map(([prefix, key, legend, type]) => `<fieldset>
<legend>${legend}</legend>
<ul>
${rows(prefix, f[key], type)}
</ul>
<p><small>Save to get another empty row.</small></p>
</fieldset>`).join('\n')}
<fieldset>
<legend>Address</legend>
${adr('street', 'Street')}
${adr('code', 'Postal code')}
${adr('locality', 'City')}
${adr('region', 'Region')}
${adr('country', 'Country')}
<p><label>Type ${select('adr_type', a.type, TYPES)}</label></p>
</fieldset>
<p><button>Save</button></p>
</form>`, { member: c.member, current: '/contact', status: o.error ? 409 : 200 })
}

/** A phone number as people write it, with an extension (x12) if need be. */
const PHONE = /^\+?[0-9 ()./-]{3,28}(?: ?x[0-9]{1,6})?$/

const entryType = (v: string): EntryType => TYPES.some(([t]) => t == v) ? v as EntryType : 'other'

function readContact(form: FormData): ContactForm {
  const entries = (prefix: string) => {
    const out: Entry[] = []
    for (let i = 0; i <= MAX_ENTRIES && form.has(`${prefix}_value_${i}`); i++)
      out.push({ value: field(form, `${prefix}_value_${i}`), type: entryType(field(form, `${prefix}_type_${i}`)) })
    return out.filter(e => e.value)
  }
  const address = emptyAddress()
  for (const key of ['street', 'locality', 'region', 'code', 'country'] as const) address[key] = field(form, `adr_${key}`)
  address.type = entryType(field(form, 'adr_type'))
  return { name: field(form, 'name'), org: field(form, 'org'), emails: entries('email'), phones: entries('tel'), urls: entries('url'), address }
}

export const contact = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'profile', async c => {
  const stored = await readText(env, CONTACT)
  if (req.method == 'GET' || req.method == 'HEAD')
    return contactPage(c, contactForm(stored && parseVcard(stored.text)), stored?.etag ?? '', { message: doneMessage(c.url, { saved: 'Saved.' }) })
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  const form = await readForm(req)
  const f = readContact(form)
  const bad = f.urls.find(u => u.value.length > 2048 || !/^https?:\/\/\S+$/i.test(u.value) || !URL.canParse(u.value))
  if (bad) return contactPage(c, f, field(form, 'etag'), { error: `${bad.value} isn't a web address (https://…).` })
  const badEmail = f.emails.find(e => !isEmail(e.value))
  if (badEmail) return contactPage(c, f, field(form, 'etag'), { error: `${badEmail.value} isn't an email address.` })
  const badPhone = f.phones.find(p => !PHONE.test(p.value))
  if (badPhone) return contactPage(c, f, field(form, 'etag'), { error: `${badPhone.value} isn't a phone number: digits, spaces and + ( ) . / - only, at most 32.` })
  try {
    if ((stored?.etag ?? '') != field(form, 'etag')) throw new Conflict()
    const hm = await readHostMeta(env)
    const text = applyContact(stored && parseVcard(stored.text), f, profileValues(hm?.doc).name || s.siteHost)
    if (text != stored?.text) await writeFile(env, CONTACT, text, { etag: stored?.etag ?? null, by: c.member.id })
  } catch (e) {
    if (!(e instanceof Conflict)) throw e
    const now = await readText(env, CONTACT)
    return contactPage(c, f, now?.etag ?? '', { error: 'Someone else changed the contact data in the meantime, so nothing was saved. Your values are below: check them against the current file and save again.' })
  }
  return seeOther('/contact?done=saved')
})
