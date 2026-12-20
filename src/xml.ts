/**
 * A small XML parser for OPML files, for Workers, which have no DOMParser. It keeps everything it reads: the text
 * before and after the root element, comments, CDATA, processing instructions and whitespace come back unchanged, and
 * so do the attributes of unchanged elements. Entities other than the five of XML and character references are not
 * supported; OPML files don't use them.
 */

export interface XmlElement {
  kind: 'element'
  name: string
  /** In their order. Values are decoded. */
  attrs: [string, string][]
  children: XmlNode[]
  /** The start tag as written, kept for elements whose attributes don't change. */
  rawStart?: string
  selfClosing: boolean
}

/** Text, comments, CDATA and processing instructions, as written. */
export interface XmlRaw {
  kind: 'raw'
  text: string
}

export type XmlNode = XmlElement | XmlRaw

export interface XmlDocument {
  /** Everything before the root element: the XML declaration, comments, a DOCTYPE. */
  prolog: string
  root: XmlElement
  epilog: string
}

export class XmlError extends Error {}

const NAME = /[A-Za-z_:][\w:.-]*/y

const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);|&/gi, (m, e: string | undefined) => {
  if (!e) throw new XmlError('An & that is not an entity')
  if (e[0] == '#') return codePoint(e[1] == 'x' || e[1] == 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) ?? xmlError('A character reference to a character that XML forbids')
  return ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e.toLowerCase()]!
})

/** The character of a code point that XML 1.0 allows (tab, line breaks, U+0020-U+D7FF, U+E000-U+FFFD, U+10000-U+10FFFF), or undefined. */
export const codePoint = (n: number): string | undefined =>
  Number.isInteger(n) && (n == 9 || n == 10 || n == 13 || n >= 0x20 && n <= 0xd7ff || n >= 0xe000 && n <= 0xfffd || n >= 0x10000 && n <= 0x10ffff)
    ? String.fromCodePoint(n) : undefined

const xmlError = (message: string): never => { throw new XmlError(message) }

// Characters that XML 1.0 forbids, even as references: other control characters, U+FFFE, U+FFFF and lone surrogates.
const NOT_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

/** An attribute value, escaped; characters that XML forbids are left out, so the file stays well-formed. */
export const escapeAttr = (s: string) => s.replace(NOT_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  .replace(/\n/g, '&#10;').replace(/\r/g, '&#13;').replace(/\t/g, '&#9;')

export function parseXml(text: string): XmlDocument {
  let i = 0
  const skipMarkup = (): string | undefined => {
    for (const [open, close] of [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>']] as const) {
      if (!text.startsWith(open, i)) continue
      const end = text.indexOf(close, i + open.length)
      if (end < 0) throw new XmlError(`Unclosed ${open}`)
      const raw = text.slice(i, end + close.length)
      i = end + close.length
      return raw
    }
  }

  const element = (): XmlElement => {
    const start = i
    i++
    NAME.lastIndex = i
    const name = NAME.exec(text)?.[0]
    if (!name) throw new XmlError('An element without a name')
    i += name.length
    const attrs: [string, string][] = []
    for (;;) {
      const ws = /\s*/y
      ws.lastIndex = i
      i += ws.exec(text)![0].length
      if (text.startsWith('/>', i) || text[i] == '>') break
      NAME.lastIndex = i
      const attr = NAME.exec(text)?.[0]
      if (!attr) throw new XmlError(`A broken attribute in <${name}>`)
      i += attr.length
      const eq = /\s*=\s*(["'])/y
      eq.lastIndex = i
      const m = eq.exec(text)
      if (!m) throw new XmlError(`The attribute ${attr} has no quoted value`)
      i += m[0].length
      const end = text.indexOf(m[1]!, i)
      if (end < 0) throw new XmlError(`The value of ${attr} isn't closed`)
      if (text.slice(i, end).includes('<')) throw new XmlError(`A < in the value of ${attr}`)
      attrs.push([attr, decode(text.slice(i, end))])
      i = end + 1
    }
    const selfClosing = text.startsWith('/>', i)
    i += selfClosing ? 2 : 1
    const el: XmlElement = { kind: 'element', name, attrs, children: [], rawStart: text.slice(start, i), selfClosing }
    if (selfClosing) return el
    for (;;) {
      if (i >= text.length) throw new XmlError(`<${name}> isn't closed`)
      if (text.startsWith('</', i)) {
        const close = /<\/([A-Za-z_:][\w:.-]*)\s*>/y
        close.lastIndex = i
        const m = close.exec(text)
        if (!m || m[1] != name) throw new XmlError(`<${name}> is closed by something else`)
        i += m[0].length
        return el
      }
      const markup = skipMarkup()
      if (markup != undefined) el.children.push({ kind: 'raw', text: markup })
      else if (text[i] == '<') el.children.push(element())
      else {
        const next = text.indexOf('<', i)
        const raw = text.slice(i, next < 0 ? text.length : next)
        decode(raw)
        el.children.push({ kind: 'raw', text: raw })
        i += raw.length
      }
    }
  }

  // Prolog: declaration, comments, whitespace, a DOCTYPE without an internal subset.
  for (;;) {
    const ws = /\s*/y
    ws.lastIndex = i
    i += ws.exec(text)![0].length
    if (skipMarkup() != undefined) continue
    if (/^<!DOCTYPE/i.test(text.slice(i, i + 9))) {
      const end = text.indexOf('>', i)
      if (end < 0 || text.slice(i, end).includes('[')) throw new XmlError('A DOCTYPE Masthead can\'t read')
      i = end + 1
      continue
    }
    break
  }
  if (text[i] != '<') throw new XmlError('No root element')
  const prologEnd = i
  const root = element()
  const epilog = text.slice(i)
  if (epilog.trim() && !/^(\s*(<!--[\s\S]*?-->|<\?[\s\S]*?\?>))*\s*$/.test(epilog)) throw new XmlError('Content after the root element')
  return { prolog: text.slice(0, prologEnd), root, epilog }
}

function startTag(el: XmlElement): string {
  if (el.rawStart) return el.rawStart
  const attrs = el.attrs.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')
  return `<${el.name}${attrs}${el.selfClosing ? '/>' : '>'}`
}

const serializeNode = (n: XmlNode): string => n.kind == 'raw' ? n.text
  : startTag(n) + (n.selfClosing ? '' : n.children.map(serializeNode).join('') + `</${n.name}>`)

export const serializeXml = (doc: XmlDocument) => doc.prolog + serializeNode(doc.root) + doc.epilog

export const attr = (el: XmlElement, name: string) => el.attrs.find(([k]) => k == name)?.[1]

/** Sets or removes an attribute; the element is then written anew. */
export function setAttr(el: XmlElement, name: string, value: string | undefined) {
  const i = el.attrs.findIndex(([k]) => k == name)
  if (value == undefined) {
    if (i >= 0) el.attrs.splice(i, 1)
  } else if (i >= 0) el.attrs[i]![1] = value
  else el.attrs.push([name, value])
  delete el.rawStart
}

export const elements = (el: XmlElement) => el.children.filter((c): c is XmlElement => c.kind == 'element')
export const child = (el: XmlElement, name: string) => elements(el).find(c => c.name == name)
