/**
 * contact.vcf (ContactSpec): the vCard that the Contact page edits. The model is lossless: properties the form doesn't
 * edit keep their exact text, and so do edited ones whose value didn't change, with their parameters and groups
 * (e.g. Apple's `item1.EMAIL` with `item1.X-ABLabel`). Masthead writes vCard 4.0, or keeps 3.0 if the file has it;
 * the properties it writes mean the same in both.
 */

export interface VLine {
  group?: string
  /** Uppercase. */
  name: string
  /** The parameters as written, with the leading `;`, e.g. `;TYPE=work`. */
  params: string
  /** The value as written (escaped). */
  value: string
  /** The whole unfolded line as it was read; undefined for a line Masthead made. */
  raw?: string
}

export interface VCard {
  version: string
  lines: VLine[]
}

export type EntryType = 'work' | 'home' | 'cell' | 'other'

export interface Entry {
  value: string
  type: EntryType
}

export interface Address {
  street: string
  locality: string
  region: string
  code: string
  country: string
  type: EntryType
}

export interface ContactForm {
  name: string
  org: string
  emails: Entry[]
  phones: Entry[]
  urls: Entry[]
  address: Address
}

const EDITED = new Set(['FN', 'ORG', 'EMAIL', 'TEL', 'URL', 'ADR'])

/** Parses the first vCard of a file. Undefined if there is none. */
export function parseVcard(text: string): VCard | undefined {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '').split('\n')
  const begin = lines.findIndex(l => /^BEGIN:VCARD\s*$/i.test(l))
  if (begin < 0) return
  const card: VCard = { version: '4.0', lines: [] }
  for (const line of lines.slice(begin + 1)) {
    if (/^END:VCARD\s*$/i.test(line)) break
    const m = /^(?:([\w-]+)\.)?([\w-]+)((?:;(?:[^:;"]|"[^"]*")*)*):(.*)$/.exec(line)
    if (!m) continue
    const name = m[2]!.toUpperCase()
    if (name == 'VERSION') card.version = m[4]!.trim()
    else card.lines.push({ group: m[1], name, params: m[3]!, value: m[4]!, raw: line })
  }
  return card
}

const unescape = (s: string) => s.replace(/\\([nN,;:\\])/g, (_, c) => c == 'n' || c == 'N' ? '\n' : c)
// A line break of any kind (CR too) becomes \n, so that no value can start a property of its own.
const escape = (s: string) => s.replace(/\\/g, '\\\\').replace(/\r\n?|\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;')
/** Splits a structured value (N, ORG, ADR) at its unescaped `;`. */
const components = (v: string) => v.split(/(?<!\\);/).map(unescape)

/** The TYPE values of a parameter string, lowercase: `;TYPE=work,pref`, `;TYPE=WORK;TYPE=pref`, vCard 2.1's `;WORK`. */
function types(params: string): string[] {
  const out: string[] = []
  for (const [p] of params.slice(1).matchAll(/(?:[^;"]|"[^"]*")+/g)) {
    const eq = p.indexOf('=')
    if (eq < 0) out.push(p.toLowerCase())
    else if (p.slice(0, eq).toUpperCase() == 'TYPE') out.push(...p.slice(eq + 1).replace(/"/g, '').toLowerCase().split(','))
  }
  return out
}

const typeOf = (l: VLine): EntryType => {
  const t = types(l.params)
  return t.includes('cell') ? 'cell' : t.includes('work') ? 'work' : t.includes('home') ? 'home' : 'other'
}

const textValue = (l: VLine) => l.name == 'URL' ? l.value.trim() : unescape(l.value).trim()

export const emptyAddress = (): Address => ({ street: '', locality: '', region: '', code: '', country: '', type: 'work' })

/** The form's values of a vCard (an empty form without one). */
export function contactForm(card: VCard | undefined): ContactForm {
  const all = (name: string) => card?.lines.filter(l => l.name == name) ?? []
  const entries = (name: string) => all(name).map(l => ({ value: textValue(l), type: typeOf(l) })).filter(e => e.value)
  const adr = all('ADR')[0]
  const [, , street = '', locality = '', region = '', code = '', country = ''] = adr ? components(adr.value) : []
  return {
    name: all('FN')[0] ? textValue(all('FN')[0]!) : '',
    org: all('ORG')[0] ? components(all('ORG')[0]!.value).filter(Boolean).join(', ') : '',
    emails: entries('EMAIL'), phones: entries('TEL'), urls: entries('URL'),
    address: adr ? { street, locality, region, code, country, type: typeOf(adr) } : emptyAddress(),
  }
}

const typeParam = (t: EntryType) => t == 'other' ? '' : `;TYPE=${t}`

/** Lines for a property: the old line if its value and type are unchanged, else a new one. */
function entryLines(card: VCard | undefined, name: string, entries: Entry[], value: (e: Entry) => string): VLine[] {
  const old = card?.lines.filter(l => l.name == name) ?? []
  return entries.filter(e => e.value.trim()).map(e => {
    const kept = old.find(l => textValue(l) == e.value.trim() && typeOf(l) == e.type)
    return kept ?? { name, params: typeParam(e.type), value: value(e) }
  })
}

// A single line without control characters (CR, LF, NUL and the like end or break vCard lines).
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim()

/**
 * The vCard with the form's values: `card` is the current one, if there is one. `fallbackName` is used if the form has
 * no name, since a vCard must have one (FN). A new vCard of an organization says so (KIND:org).
 */
export function applyContact(card: VCard | undefined, f: ContactForm, fallbackName: string): string {
  const name = oneLine(f.name) || oneLine(f.org) || oneLine(fallbackName)
  const keepOrNew = (prop: string, value: string, make: () => VLine): VLine[] => {
    if (!value) return []
    const old = card?.lines.find(l => l.name == prop)
    const same = old && (prop == 'ORG' ? components(old.value).filter(Boolean).join(', ') == value : textValue(old) == value)
    return [same ? old : make()]
  }
  const a = f.address
  const adrValue = [a.street, a.locality, a.region, a.code, a.country].map(oneLine)
  const oldAdr = card?.lines.find(l => l.name == 'ADR')
  const adrSame = oldAdr && JSON.stringify(components(oldAdr.value).slice(2, 7).map(oneLine)) == JSON.stringify(adrValue) && typeOf(oldAdr) == a.type
  const edited: VLine[] = [
    { name: 'FN', params: '', value: escape(name) },
    ...keepOrNew('ORG', oneLine(f.org), () => ({ name: 'ORG', params: '', value: escape(oneLine(f.org)) })),
    ...entryLines(card, 'EMAIL', f.emails, e => escape(oneLine(e.value))),
    ...entryLines(card, 'TEL', f.phones, e => escape(oneLine(e.value))),
    ...entryLines(card, 'URL', f.urls, e => oneLine(e.value)),
    ...adrValue.some(Boolean) ? [adrSame ? oldAdr! : { name: 'ADR', params: typeParam(a.type), value: ['', '', ...adrValue].map(escape).join(';') }] : [],
  ]
  // Keep the old FN line if the name didn't change.
  const oldFn = card?.lines.find(l => l.name == 'FN')
  if (oldFn && textValue(oldFn) == name) edited[0] = oldFn

  const lines = card ? merge(card.lines, edited) : [...edited, { name: 'KIND', params: '', value: 'org' }]
  // Apple's labels of groups whose property is gone.
  const used = new Set(lines.filter(l => l.group && l.name != 'X-ABLABEL').map(l => l.group!.toLowerCase()))
  const kept = lines.filter(l => l.name != 'X-ABLABEL' || !l.group || used.has(l.group.toLowerCase()))
  const version = card?.version == '3.0' ? '3.0' : '4.0'
  return ['BEGIN:VCARD', `VERSION:${version}`, ...kept.map(l => l.raw ?? `${l.group ? l.group + '.' : ''}${l.name}${l.params}:${l.value}`), 'END:VCARD']
    .map(fold).join('\r\n') + '\r\n'
}

/**
 * The card's lines in their order, with the edited properties replaced: a line that is kept stays where it was, a new
 * one takes the place of a removed line of its property, or else comes after the last line of its property (FN first,
 * others after the last edited property).
 */
function merge(old: VLine[], edited: VLine[]): VLine[] {
  const kept = new Set(edited)
  // A removed line leaves a slot that a new line of the same property fills.
  const out: (VLine | { slot: string })[] = old.map(l => !EDITED.has(l.name) || kept.has(l) ? l : { slot: l.name })
  for (const l of edited.filter(l => !old.includes(l))) {
    const slot = out.findIndex(x => 'slot' in x && x.slot == l.name)
    if (slot >= 0) {
      out[slot] = l
      continue
    }
    // after the last line of the same property, else of the nearest one before it in EDITED order
    const order = [...EDITED]
    const before = order.slice(0, order.indexOf(l.name) + 1).reverse()
    const at = before.map(n => out.findLastIndex(x => !('slot' in x) && x.name == n)).find(i => i >= 0)
    out.splice(at == undefined ? l.name == 'FN' ? 0 : out.findLastIndex(x => !('slot' in x) && EDITED.has(x.name)) + 1 : at + 1, 0, l)
  }
  return out.filter((x): x is VLine => !('slot' in x))
}

/** Folds a line at 75 octets (RFC 6350 3.2), never inside a UTF-8 character. */
function fold(line: string): string {
  const enc = new TextEncoder()
  if (enc.encode(line).length <= 75) return line
  const parts: string[] = []
  let current = '', size = 0
  for (const ch of line) {
    const n = enc.encode(ch).length
    if (size + n > (parts.length ? 74 : 75)) {
      parts.push(current)
      current = '', size = 0
    }
    current += ch
    size += n
  }
  parts.push(current)
  return parts.join('\r\n ')
}
