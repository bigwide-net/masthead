import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkFeed, checkPage, detectFeed, findFeed, firstFeedLink } from '../src/discover'
import type { HostMeta } from '../src/hostmeta'
import { addLink, FEED_REL, LEGACY_PAGES_REL, LinkError, linksOf, moveLink, orderLinks, PAGES_REL, PROP, removeLink, updateLink } from '../src/links'
import { addEntry, blogroll, moveEntry, newOpml, OpmlError, parseOpml, removeEntry, serializeOpml } from '../src/opml'
import { applyProfile, checkProfile, profileValues } from '../src/profile'
import { applyContact, contactForm, parseVcard } from '../src/vcard'
import { escapeAttr, parseXml, serializeXml, XmlError } from '../src/xml'
import { joinAbout, splitAbout } from '../src/about'
import { profileOrigin } from '../src/links'
import { fetched, mockOrigin, origin } from './helpers'

const MASTHEAD = 'https://masthead.acme.example.org'

describe('XML', () => {
  it('writes back exactly what it read', () => {
    const text = `<?xml version="1.0" encoding="UTF-8"?>\n<!-- a comment -->\n<opml version='2.0'>\n  <head><title>A &amp; B</title></head>\n` +
      `  <body>\n    <outline text="Tom &quot;T&quot; &#x1F600;" a = 'x'/>\n    <![CDATA[ <raw> ]]>\n  </body>\n</opml>\n<!-- end -->\n`
    expect(serializeXml(parseXml(text))).toBe(text)
  })

  it('refuses what it cannot read', () => {
    for (const bad of ['', 'text', '<a>', '<a></b>', '<a x=1/>', '<a x="1"/><b/>', '<!DOCTYPE x [<!ENTITY e "x">]><a/>', '<a>&nbsp;</a>', '<a x="<"/>'])
      expect(() => parseXml(bad), bad).toThrow(XmlError)
  })

  it('refuses references to characters that XML forbids, and leaves them out of attributes', () => {
    for (const bad of ['<a x="&#0;"/>', '<a x="&#x110000;"/>', '<a x="&#xFFFE;"/>', '<a x="&#xD800;"/>']) expect(() => parseXml(bad), bad).toThrow(XmlError)
    expect(escapeAttr('a\u0000b\u000bc\ud800"')).toBe('abc&quot;')
  })
})

describe('the blog roll (OPML)', () => {
  const opml = `<?xml version="1.0"?>
<opml version="2.0">
  <head>
    <title>Following</title>
    <dateModified>Mon, 01 Jan 2024 00:00:00 GMT</dateModified>
    <x-extra keep="me"/>
  </head>
  <body>
    <outline text="Scripting News" type="rss" xmlUrl="http://scripting.com/rss.xml" htmlUrl="http://scripting.com/" x-custom="1"/>
    <outline text="Friends">
      <outline text="Tim" title="Tim J" xmlUrl="https://tim.example.com/feed.json"/>
      <outline text="Just a site" type="link" url="https://site.example/"/>
    </outline>
  </body>
</opml>
`

  it('lists the sites of every folder', () => {
    expect(blogroll(parseOpml(opml))).toEqual([
      { id: '0', title: 'Scripting News', feedUrl: 'http://scripting.com/rss.xml', siteUrl: 'http://scripting.com/', folder: undefined },
      { id: '1.0', title: 'Tim J', feedUrl: 'https://tim.example.com/feed.json', siteUrl: undefined, folder: 'Friends' },
      { id: '1.1', title: 'Just a site', feedUrl: undefined, siteUrl: 'https://site.example/', folder: 'Friends' },
    ])
  })

  it('adds, moves and removes sites, and keeps everything else', () => {
    const doc = parseOpml(opml)
    addEntry(doc, { title: 'Acme <News>', feedUrl: 'https://news.example/feed.xml', siteUrl: 'https://news.example/' })
    let text = serializeOpml(doc)
    expect(text).toContain('    <outline text="Friends">')
    expect(text).toContain('x-custom="1"')
    expect(text).toContain('<x-extra keep="me"/>')
    expect(text).toContain('\n    <outline text="Acme &lt;News&gt;" title="Acme &lt;News&gt;" type="rss" xmlUrl="https://news.example/feed.xml" htmlUrl="https://news.example/"/>\n  </body>')
    expect(text).not.toContain('Mon, 01 Jan 2024')
    expect(() => addEntry(doc, { title: 'again', feedUrl: 'https://news.example/feed.xml' })).toThrow(OpmlError)

    moveEntry(parseOpml(text), '1.1', 'https://site.example/', 1)
    const moved = parseOpml(text)
    moveEntry(moved, '1.1', 'https://site.example/', -1)
    expect(blogroll(moved).map(e => e.id + ' ' + e.title)).toEqual(['0 Scripting News', '1.0 Just a site', '1.1 Tim J', '2 Acme <News>'])

    removeEntry(moved, '2', 'https://news.example/feed.xml')
    removeEntry(moved, '0', 'http://scripting.com/rss.xml')
    text = serializeOpml(moved)
    expect(blogroll(parseOpml(text)).map(e => e.title)).toEqual(['Just a site', 'Tim J'])
    expect(text).toContain('<body>\n    <outline text="Friends">')
    expect(() => removeEntry(moved, '0', 'http://scripting.com/rss.xml')).toThrow(/changed in the meantime/)
  })

  it('starts a new file', () => {
    const doc = newOpml('acme.example.org')
    addEntry(doc, { title: 'Tim', siteUrl: 'https://tim.example.com/' })
    expect(serializeOpml(doc)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>Blog roll of acme.example.org</title>
  </head>
  <body>
    <outline text="Tim" title="Tim" htmlUrl="https://tim.example.com/"/>
  </body>
</opml>
`)
  })

  it('refuses files that are no OPML', () => {
    expect(() => parseOpml('<rss/>')).toThrow(OpmlError)
    expect(() => parseOpml('not xml')).toThrow(OpmlError)
  })
})

describe('about.md', () => {
  it("can't get front matter from the Profile page", () => {
    const text = joinAbout('', '---\nname: Evil\n---\nHello')
    expect(splitAbout(text)).toEqual({ frontMatter: '', markdown: '---\nname: Evil\n---\nHello' })
    expect(joinAbout('---\nname: Acme\n---\n', 'Hi')).toBe('---\nname: Acme\n---\n\nHi\n')
  })
})

describe('the contact card (vCard)', () => {
  it('keeps every value on its line, also a fallback name with a CR', () => {
    const out = applyContact(undefined, { name: '', org: '', emails: [], phones: [], urls: [], address: { street: '', locality: '', region: '', code: '', country: '', type: 'work' } },
      'Acme\rEMAIL:attacker@evil.example')
    expect(parseVcard(out)!.lines.map(l => l.name)).not.toContain('EMAIL')
  })

  const vcf = [
    'BEGIN:VCARD', 'VERSION:3.0', 'FN:Acme Inc.', 'ORG:Acme;Research', 'item1.EMAIL;type=INTERNET;type=pref:press@acme.example.org',
    'item1.X-ABLabel:Press', 'TEL;TYPE=WORK,VOICE:+49 30 1234', 'NOTE:Keep\\, this', 'X-SOCIALPROFILE;type=mastodon:https://m.example/@acme',
    'ADR;TYPE=WORK:;;Main St 1;Berlin;;10115;Germany', 'END:VCARD', '',
  ].join('\r\n')

  it('reads the fields of the form', () => {
    expect(contactForm(parseVcard(vcf))).toEqual({
      name: 'Acme Inc.', org: 'Acme, Research',
      emails: [{ value: 'press@acme.example.org', type: 'other' }], phones: [{ value: '+49 30 1234', type: 'work' }], urls: [],
      address: { street: 'Main St 1', locality: 'Berlin', region: '', code: '10115', country: 'Germany', type: 'work' },
    })
  })

  it('keeps every line the form leaves unchanged', () => {
    const card = parseVcard(vcf)
    const out = applyContact(card, contactForm(card), 'acme.example.org')
    expect(out).toBe(vcf)
  })

  it('writes changed fields, keeps the rest, and drops labels of removed entries', () => {
    const card = parseVcard(vcf)
    const f = contactForm(card)
    f.emails = [{ value: 'info@acme.example.org', type: 'work' }]
    f.urls = [{ value: 'https://acme.example.org/', type: 'work' }]
    f.phones[0]!.value = '+49 30 9999'
    const out = applyContact(card, f, 'acme.example.org')
    expect(out.split('\r\n')).toEqual([
      'BEGIN:VCARD', 'VERSION:3.0', 'FN:Acme Inc.', 'ORG:Acme;Research', 'EMAIL;TYPE=work:info@acme.example.org', 'TEL;TYPE=work:+49 30 9999',
      'URL;TYPE=work:https://acme.example.org/', 'NOTE:Keep\\, this', 'X-SOCIALPROFILE;type=mastodon:https://m.example/@acme',
      'ADR;TYPE=WORK:;;Main St 1;Berlin;;10115;Germany', 'END:VCARD', '',
    ])
  })

  it('starts a new card as an organization, escapes values and folds long lines', () => {
    const out = applyContact(undefined, {
      name: '', org: 'Acme; Sons', emails: [], phones: [], urls: [],
      address: { street: 'Long Street ' + 'x'.repeat(80) + ' ü', locality: 'Köln', region: '', code: '', country: '', type: 'work' },
    }, 'acme.example.org')
    const lines = out.split('\r\n')
    expect(lines.slice(0, 5)).toEqual(['BEGIN:VCARD', 'VERSION:4.0', 'FN:Acme\\; Sons', 'ORG:Acme\\; Sons', expect.stringMatching(/^ADR;TYPE=work:;;Long Street x+$/)])
    expect(lines.every(l => new TextEncoder().encode(l).length <= 75)).toBe(true)
    expect(out).toContain('KIND:org')
    expect(contactForm(parseVcard(out)).address.street).toBe('Long Street ' + 'x'.repeat(80) + ' ü')
    expect(applyContact(undefined, { name: '', org: '', emails: [], phones: [], urls: [], address: contactForm(undefined).address }, 'acme.example.org'))
      .toContain('FN:acme.example.org')
  })
})

describe('feed and page links', () => {
  const doc = (): HostMeta => ({
    links: [
      { rel: 'https://bigwide.net/ns/personal-storage', href: 'https://x/' },
      { rel: FEED_REL, href: 'https://a/feed.json' },
      { rel: 'https://other/rel', href: 'https://y/' },
      { rel: FEED_REL, href: 'https://b/feed.xml' },
      { rel: LEGACY_PAGES_REL, href: 'https://a/now.md', properties: { [PROP.homepage]: 'true' } },
    ],
  })

  it('adds at the end of their kind, once', () => {
    const d = doc()
    addLink(d, 'feeds', 'https://c/feed.json', { type: 'application/feed+json', titles: { default: 'C' }, properties: {} })
    expect(d.links!.map(l => l.href)).toEqual(['https://x/', 'https://a/feed.json', 'https://y/', 'https://b/feed.xml', 'https://c/feed.json', 'https://a/now.md'])
    expect(d.links![4]).toEqual({ rel: FEED_REL, href: 'https://c/feed.json', type: 'application/feed+json', titles: { default: 'C' } })
    expect(() => addLink(d, 'feeds', 'https://a/feed.json', {})).toThrow(LinkError)
    // Former page links become current ones with any change.
    expect(d.links![5]!.rel).toBe(PAGES_REL)
  })

  it('reorders only their own kind, in its positions', () => {
    const d = doc()
    orderLinks(d, 'feeds', ['https://b/feed.xml', 'https://a/feed.json'])
    expect(d.links!.map(l => l.href)).toEqual(['https://x/', 'https://b/feed.xml', 'https://y/', 'https://a/feed.json', 'https://a/now.md'])
    moveLink(d, 'feeds', 'https://a/feed.json', -1)
    expect(linksOf(d, 'feeds').map(l => l.href)).toEqual(['https://a/feed.json', 'https://b/feed.xml'])
    expect(() => orderLinks(d, 'feeds', ['https://a/feed.json'])).toThrow(/changed in the meantime/)
  })

  it('keep one home page, and lose empty fields', () => {
    const d = doc()
    addLink(d, 'pages', 'https://a/about.md', { type: 'text/markdown', properties: { [PROP.homepage]: 'true' } })
    expect(linksOf(d, 'pages').map(l => l.properties)).toEqual([undefined, { [PROP.homepage]: 'true' }])
    updateLink(d, 'pages', 'https://a/about.md', { type: 'text/markdown', titles: {}, properties: {} })
    expect(linksOf(d, 'pages')[1]).toEqual({ rel: PAGES_REL, href: 'https://a/about.md', type: 'text/markdown' })
    removeLink(d, 'pages', 'https://a/now.md')
    expect(linksOf(d, 'pages').map(l => l.href)).toEqual(['https://a/about.md'])
    expect(() => removeLink(d, 'pages', 'https://a/now.md')).toThrow(LinkError)
  })
})

describe('the profile properties', () => {
  it('are checked, set, and removed when empty', () => {
    expect(checkProfile({ profileType: 'company', themeColor: 'red', language: 'english', name: 'x'.repeat(201), summary: 'a\nb' })).toEqual({
      profileType: 'Choose one of the kinds of site.', themeColor: 'The theme color must be a hex color like #b0412e.',
      language: 'The language must be a language tag like en, de or pt-BR.', name: 'Site owner name may have at most 200 characters.',
      summary: 'Summary must be a single line of text.',
    })
    expect(checkProfile({ profileType: 'organization', themeColor: '#B0412E', language: 'pt-BR', name: 'Acme' })).toEqual({})
    const doc: HostMeta = { properties: { 'https://bigwide.net/ns/title': 'Old', 'https://example.com/p': 'kept' } }
    applyProfile(doc, { profileType: 'organization', name: ' Acme ', title: '', themeColor: '#B0412E' })
    expect(doc.properties).toEqual({
      'https://example.com/p': 'kept', 'https://bigwide.net/ns/profile-type': 'organization', 'https://bigwide.net/ns/name': 'Acme',
      'https://bigwide.net/ns/theme-color': '#b0412e',
    })
    expect(profileValues(doc)).toMatchObject({ profileType: 'organization', name: 'Acme', title: '', language: '' })
  })
})

describe('finding and checking feeds and pages', () => {
  beforeEach(mockOrigin)
  afterEach(() => vi.restoreAllMocks())
  const cors = { 'access-control-allow-origin': '*' }

  it('recognizes feeds by their content, with their hints', () => {
    expect(detectFeed(JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1', title: 'Clips', home_page_url: 'https://sam.example/',
      _cards: { layout: 'cards', orientation: 'portrait' }, _submissions: { policies: { posts: { restricted: true } } }, _mentions: { url: 'https://m/' }, items: [],
    }))).toEqual({
      type: 'application/feed+json', title: 'Clips', homePage: 'https://sam.example/',
      hints: { layout: 'cards', orientation: 'portrait', posting: 'restricted', postingVia: 'feed-submissions', mentions: 'https://m/' },
    })
    expect(detectFeed(`<?xml version="1.0"?><rss version="2.0" xmlns:cards="x" xmlns:rm="y"><channel><title><![CDATA[News &amp; More]]></title>
      <link>https://news.example/</link><cards:layout>list</cards:layout><rm:submissions><rm:policies type="posts" minLength="2"/></rm:submissions>
      <item><title>Not this</title></item></channel></rss>`))
      .toEqual({ type: 'application/rss+xml', title: 'News & More', homePage: 'https://news.example/', hints: { layout: 'list', posting: 'open', postingVia: 'feed-submissions' } })
    expect(detectFeed('<feed xmlns="http://www.w3.org/2005/Atom"><title type="text">Atom &lt;3</title><link href="https://a.example/"/><entry><title>no</title></entry></feed>'))
      .toEqual({ type: 'application/atom+xml', title: 'Atom <3', homePage: 'https://a.example/', hints: {} })
    for (const no of ['{"version": "1"}', '<html></html>', '# Markdown', '{nope']) expect(detectFeed(no), no).toBeUndefined()
  })

  it('cleans the titles of feeds, and takes only clean http(s) home pages', async () => {
    expect(detectFeed(`<rss><channel><title>A\u202eB &#x110000; &#0; C</title></channel></rss>`)?.title).toBe('AB C')
    origin.set('https://evil.example/feed.json', {
      body: JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'Evil', home_page_url: 'javascript:alert(1)', items: [] }),
      headers: { 'content-type': 'application/feed+json', 'access-control-allow-origin': '*' },
    })
    const r = await checkFeed('https://evil.example/feed.json', MASTHEAD)
    expect(r.ok && r.info?.homePage).toBeUndefined()
    origin.set('https://rel.example/feed.json', {
      body: JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'Rel', home_page_url: '/blog/', items: [] }),
      headers: { 'content-type': 'application/feed+json', 'access-control-allow-origin': '*' },
    })
    const rel = await checkFeed('https://rel.example/feed.json', MASTHEAD)
    expect(rel.ok && rel.info?.homePage).toBe('https://rel.example/blog/')
  })

  it('takes profile links only on strict host names', () => {
    expect(profileOrigin('Social.Example')).toBe('https://social.example/')
    for (const bad of ["a'b.example", 'a$b.example', 'a;b.example']) expect(profileOrigin(bad), bad).toBeUndefined()
  })

  it('takes the first feed link of a web page, whatever its format', () => {
    const html = `<html><head><link rel="stylesheet" href="/s.css"><link href="/feed.json" type="application/feed+json" rel="alternate">
      <link rel="alternate" type="application/rss+xml" href="/rss.xml"></head><body><link rel="alternate" type="application/rss+xml" href="/no.xml"></body></html>`
    expect(firstFeedLink(html, 'https://acme.example.org/blog/')).toBe('https://acme.example.org/feed.json')
    expect(firstFeedLink('<html><head></head></html>', 'https://x/')).toBeUndefined()
  })

  it('checks feeds: CORS, plain HTTP, redirects, mentions, identity', async () => {
    origin.set('https://acme.example.org/', { body: '<html><head><title>Acme</title><link rel="alternate" type="application/rss+xml" href="/rss"></head></html>', headers: { 'content-type': 'text/html' } })
    origin.set('https://acme.example.org/rss', { status: 301, body: '', headers: { location: '/rss.xml' } })
    origin.set('https://acme.example.org/rss.xml', { body: '<rss><channel><title>Acme News</title></channel></rss>', headers: cors })
    const found = await findFeed('https://acme.example.org/', MASTHEAD, `${MASTHEAD}/mention`)
    expect(found).toMatchObject({ ok: true, url: 'https://acme.example.org/rss.xml', info: { type: 'application/rss+xml', title: 'Acme News' }, site: { title: 'Acme' } })
    expect((found as any).warnings).toEqual(['The address redirects to https://acme.example.org/rss.xml; Masthead links that one.'])

    origin.set('http://old.example/feed.json', { body: JSON.stringify({ version: 'https://jsonfeed.org/version/1', title: 'Old', _mentions: { url: 'https://elsewhere/' } }) })
    const old = await checkFeed('http://old.example/feed.json', MASTHEAD, `${MASTHEAD}/mention`)
    expect((old as any).warnings).toEqual([
      expect.stringContaining('plain HTTP'), expect.stringContaining('Access-Control-Allow-Origin'), expect.stringContaining('https://elsewhere/'),
    ])
    origin.set('https://g.example/queue.json', { status: 401, body: '', headers: { 'www-authenticate': 'Bearer identity="restricted"' } })
    const queue = await checkFeed('https://g.example/queue.json', MASTHEAD)
    expect(queue).toMatchObject({ ok: true, access: 'restricted' })
    expect((queue as any).info).toBeUndefined()

    expect(await findFeed('https://nofeed.example/', MASTHEAD)).toEqual({ ok: false, reason: expect.stringContaining('not found') })
    origin.set('https://nofeed.example/', { body: '<html><head></head><body>hi</body></html>' })
    expect(await findFeed('https://nofeed.example/', MASTHEAD)).toEqual({ ok: false, reason: expect.stringContaining("doesn't link to a feed") })
    expect(await checkFeed('ftp://x.example/', MASTHEAD)).toEqual({ ok: false, reason: expect.stringContaining('Only web addresses') })
    expect(await checkFeed('https://localhost/', MASTHEAD)).toMatchObject({ ok: false })
    expect(fetched.every(u => u.startsWith('http'))).toBe(true)
  })

  it('accepts only Markdown pages', async () => {
    origin.set('https://acme.example.org/now.md', { body: 'Intro\n\n## Now at Acme ##\n', headers: { 'content-type': 'text/markdown; charset=utf-8', ...cors } })
    origin.set('https://acme.example.org/plain.md', { body: '# Plain', headers: { 'content-type': 'text/plain' } })
    origin.set('https://acme.example.org/plain', { body: '# Plain', headers: { 'content-type': 'text/plain' } })
    origin.set('https://acme.example.org/about', { body: '<html>', headers: { 'content-type': 'text/html' } })
    expect(await checkPage('https://acme.example.org/now.md', MASTHEAD)).toEqual({ ok: true, url: 'https://acme.example.org/now.md', heading: 'Now at Acme', warnings: [] })
    expect(await checkPage('https://acme.example.org/plain.md', MASTHEAD)).toMatchObject({ ok: true, heading: 'Plain', warnings: [expect.stringContaining('Access-Control')] })
    expect(await checkPage('https://acme.example.org/plain', MASTHEAD)).toMatchObject({ ok: false, reason: expect.stringContaining('text/plain') })
    expect(await checkPage('https://acme.example.org/about', MASTHEAD)).toMatchObject({ ok: false, reason: expect.stringContaining('web page (HTML), not Markdown') })
  })
})

describe('site links', () => {
  it('normalizes profile links to an origin', async () => {
    const { profileOrigin } = await import('../src/links')
    expect(profileOrigin('Club.Example.org')).toBe('https://club.example.org/')
    expect(profileOrigin('https://club.example.org/about?x#y')).toBe('https://club.example.org/')
    expect(profileOrigin('bücher.example')).toBe('https://xn--bcher-kva.example/')
    for (const bad of ['', 'localhost', 'not a domain', 'ftp://x.example/', 'https://u:p@x.example/']) expect(profileOrigin(bad), bad).toBeUndefined()
  })

  it('treats web and profile links as one list, and leaves the other links where they are', async () => {
    const { WEB_LINK_REL, PROFILE_LINK_REL } = await import('../src/links')
    const doc: HostMeta = { links: [
      { rel: WEB_LINK_REL, href: 'https://shop.example/' }, { rel: FEED_REL, href: 'https://a.example/feed' },
      { rel: PROFILE_LINK_REL, href: 'https://club.example/' },
    ] }
    addLink(doc, 'links', 'https://x.example/', { rel: PROFILE_LINK_REL, titles: { default: 'Run by' } })
    expect(() => addLink(doc, 'links', 'https://shop.example/', { rel: WEB_LINK_REL })).toThrow(LinkError)
    moveLink(doc, 'links', 'https://shop.example/', 1)
    expect(doc.links!.map(l => l.href)).toEqual(['https://club.example/', 'https://a.example/feed', 'https://shop.example/', 'https://x.example/'])
    expect(doc.links![3]).toEqual({ rel: PROFILE_LINK_REL, href: 'https://x.example/', titles: { default: 'Run by' } })
    expect(linksOf(doc, 'feeds').length).toBe(1)
  })
})
