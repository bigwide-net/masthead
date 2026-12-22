import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { history, readText, writeFile } from '../src/files'
import { HOST_META, readHostMeta } from '../src/hostmeta'
import { FEED_REL, PAGES_REL, PROP } from '../src/links'
import { call, form, hidden, MASTHEAD, mockOrigin, origin, setupAdmin, SITE } from './helpers'

const NS = 'https://bigwide.net/ns/'
const CORS = { 'access-control-allow-origin': '*' }

let cookie: string
beforeEach(async () => {
  mockOrigin()
  cookie = (await setupAdmin()).cookie
})
afterEach(() => vi.restoreAllMocks())

const get = (path: string) => call(path, { cookie })
const post = (path: string, fields: Record<string, string>) => call(path, { ...form(fields), cookie })
/** A POST with repeated fields. */
const postAll = (path: string, fields: [string, string][]) =>
  call(path, { method: 'POST', body: new URLSearchParams(fields), headers: { origin: MASTHEAD }, cookie })

const profileFields = async () => {
  const html = await (await get('/profile')).text()
  const shown = Object.fromEntries(['profileType', 'name', 'title', 'summary', 'themeColor', 'language'].map(k => [`shown_${k}`, hidden(html, `shown_${k}`)]))
  const values = Object.fromEntries(Object.entries(shown).map(([k, v]) => [k.slice(6), v]))
  return { html, base: { ...shown, ...values, about_etag: hidden(html, 'about_etag'), about: '' } }
}

describe('Profile', () => {
  it('explains name, title and summary with examples', async () => {
    const { html } = await profileFields()
    expect(html).toContain('<summary>Name, title or summary?</summary>')
    expect(html).toContain('<td>The Acme Daily</td>')
    expect(html).toContain('Who is behind the site')
  })

  it('writes the properties the member changed, and keeps changes others made meanwhile', async () => {
    const { base } = await profileFields()
    // Someone else sets the title after the page was loaded.
    await writeFile(env, HOST_META, JSON.stringify({ properties: { [`${NS}title`]: 'Theirs' }, links: [] }), { etag: null, by: 'x' })
    const res = await post('/profile', { ...base, name: 'Acme Inc.', themeColor: '#B0412E', profileType: 'organization' })
    expect(res.status).toBe(303)
    expect((await readHostMeta(env))!.doc.properties).toEqual({
      [`${NS}title`]: 'Theirs', [`${NS}name`]: 'Acme Inc.', [`${NS}theme-color`]: '#b0412e', [`${NS}profile-type`]: 'organization',
    })
  })

  it('refuses wrong values and saves nothing', async () => {
    const { base } = await profileFields()
    const res = await post('/profile', { ...base, themeColor: 'red', language: 'English' })
    const html = await res.text()
    expect(res.status).toBe(409)
    expect(html).toContain('hex color')
    expect(html).toContain('language tag')
    expect(await readHostMeta(env)).toBeUndefined()
  })

  it('edits the text of about.md and keeps its front matter', async () => {
    await writeFile(env, 'about.md', '---\nsummary: We make things\n---\n\nOld text\n', { etag: null, by: 'x' })
    const { html, base } = await profileFields()
    expect(html).toContain('Old text')
    expect(html).not.toContain('summary: We make things')
    expect((await post('/profile', { ...base, about: '# About\r\n\r\nNew text' })).status).toBe(303)
    expect((await readText(env, 'about.md'))!.text).toBe('---\nsummary: We make things\n---\n\n# About\n\nNew text\n')
  })

  it("doesn't overwrite an about.md that changed after the page was loaded", async () => {
    await writeFile(env, 'about.md', 'First\n', { etag: null, by: 'x' })
    const { base } = await profileFields()
    const cur = (await readText(env, 'about.md'))!
    await writeFile(env, 'about.md', 'Theirs\n', { etag: cur.etag, by: 'x' })
    const res = await post('/profile', { ...base, about: 'Mine' })
    expect(res.status).toBe(409)
    expect(await res.text()).toContain('Mine')
    expect((await readText(env, 'about.md'))!.text).toBe('Theirs\n')
  })
})

describe('Contact', () => {
  it('writes a new contact.vcf of the organization', async () => {
    const html = await (await get('/contact')).text()
    const res = await post('/contact', {
      etag: hidden(html, 'etag'), name: '', org: 'Acme Inc.', email_value_0: 'info@acme.example.org', email_type_0: 'work',
      tel_value_0: '', tel_type_0: 'work', url_value_0: 'https://acme.example.org/', url_type_0: 'work', adr_city: '', adr_type: 'work',
    })
    expect(res.status).toBe(303)
    const vcf = (await readText(env, 'contact.vcf'))!.text
    expect(vcf).toContain('FN:Acme Inc.\r\n')
    expect(vcf).toContain('EMAIL;TYPE=work:info@acme.example.org\r\n')
    expect(vcf).toContain('KIND:org\r\n')
    expect(await (await get('/contact')).text()).toContain('info@acme.example.org')
  })

  it("doesn't overwrite a file that changed after the page was loaded", async () => {
    await writeFile(env, 'contact.vcf', 'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:A\r\nEND:VCARD\r\n', { etag: null, by: 'x' })
    const html = await (await get('/contact')).text()
    const cur = (await readText(env, 'contact.vcf'))!
    await writeFile(env, 'contact.vcf', 'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:B\r\nEND:VCARD\r\n', { etag: cur.etag, by: 'x' })
    const res = await post('/contact', { etag: hidden(html, 'etag'), name: 'C', org: '' })
    expect(res.status).toBe(409)
    expect((await readText(env, 'contact.vcf'))!.text).toContain('FN:B')
  })
})

const RSS = (extra = '') => `<?xml version="1.0"?><rss version="2.0" xmlns:cards="https://bigwide.net/ns/cards"><channel><title>Acme News</title><link>${SITE}/</link>${extra}</channel></rss>`

describe('Feeds', () => {
  it('finds the first feed of a website, prefills its hints, and adds it', async () => {
    origin.set(`${SITE}/`, { headers: { 'content-type': 'text/html' }, body: `<html><head><title>Acme</title>
<link rel="alternate" type="application/rss+xml" href="/news.rss"><link rel="alternate" type="application/feed+json" href="/feed.json"></head></html>` })
    origin.set(`${SITE}/news.rss`, { headers: { 'content-type': 'application/rss+xml' }, body: RSS('<cards:layout>cards</cards:layout><cards:orientation>portrait</cards:orientation>') })
    const found = await post('/feeds', { action: 'find', url: `${SITE}/` })
    const html = await found.text()
    expect(found.status, html).toBe(200)
    expect(hidden(html, 'href')).toBe(`${SITE}/news.rss`)
    expect(html).toContain('value="Acme News"')
    expect(html).toMatch(/<option value="cards" selected>/)
    expect(html).toMatch(/<option value="portrait" selected>/)
    expect(html).toContain('Access-Control-Allow-Origin')

    const added = await post('/feeds', { action: 'add', href: `${SITE}/news.rss`, title: 'Acme News', titles_other: 'de: Acme Nachrichten', type: 'application/rss+xml',
      access: '', posting: '', posting_via: '', layout: 'cards', orientation: 'portrait' })
    expect(added.status).toBe(303)
    expect((await readHostMeta(env))!.doc.links).toEqual([{
      rel: FEED_REL, href: `${SITE}/news.rss`, type: 'application/rss+xml', titles: { default: 'Acme News', de: 'Acme Nachrichten' },
      properties: { [PROP.layout]: 'cards', [PROP.orientation]: 'portrait' },
    }])
    // The fresh check is on the list: only the CORS warning.
    expect(await (await get('/feeds')).text()).toContain('1 warning')
  })

  it('treats omitted layout as list and still warns for cards', async () => {
    const links = ['list', 'cards'].map(layout => {
      const href = `${SITE}/${layout}.rss`
      origin.set(href, { headers: { 'content-type': 'application/rss+xml', ...CORS }, body: RSS() })
      return { rel: FEED_REL, href, properties: { [PROP.layout]: layout } }
    })
    await writeFile(env, HOST_META, JSON.stringify({ links }), { etag: null, by: 'x' })
    expect((await post('/feeds', { action: 'check' })).status).toBe(303)
    const html = await (await get('/feeds')).text()
    expect(html).toContain('✓ OK')
    expect(html).not.toContain('layout “list”')
    expect(html).toContain('The link says layout “cards”')
  })

  it('omits stale list warnings from saved checks on both feed screens', async () => {
    const { site } = await import('../src/env')
    const href = `${SITE}/news.rss`
    await writeFile(env, HOST_META, JSON.stringify({ links: [{ rel: FEED_REL, href }] }), { etag: null, by: 'x' })
    await site(env).saveLinkChecks([{ kind: 'feeds', href, checkedAt: Date.now(), ok: true, warnings: [
      "The link says layout “list”, but the feed doesn't say so itself.", 'Other warning',
    ] }], false)
    const list = await (await get('/feeds')).text()
    expect(list).toContain('1 warning, checked')
    for (const html of [list, await (await post('/feeds', { action: 'edit', href })).text()]) {
      expect(html).not.toContain('layout “list”')
      expect(html).toContain('Other warning')
    }
  })

  it('warns where the link properties disagree with the feed', async () => {
    origin.set(`${SITE}/news.rss`, { headers: { 'content-type': 'application/rss+xml', ...CORS }, body: RSS('<cards:layout>cards</cards:layout>') })
    await writeFile(env, HOST_META, JSON.stringify({ links: [{ rel: FEED_REL, href: `${SITE}/news.rss`, properties: { [PROP.layout]: 'list' } }] }), { etag: null, by: 'x' })
    expect((await post('/feeds', { action: 'check' })).status).toBe(303)
    expect(await (await get('/feeds')).text()).toContain('The feed says layout “cards”, but its link doesn')
  })

  it('keeps link properties it does not edit, and changes the order only', async () => {
    const links = [
      { rel: FEED_REL, href: `${SITE}/a.rss`, properties: { 'https://example.com/x': 'y' } },
      { rel: 'https://example.com/other', href: 'https://example.com/' },
      { rel: FEED_REL, href: `${SITE}/b.rss` },
    ]
    await writeFile(env, HOST_META, JSON.stringify({ links }), { etag: null, by: 'x' })
    expect((await post('/feeds', { action: 'save', href: `${SITE}/a.rss`, title: 'A', type: '', access: 'restricted', posting: '', posting_via: '', layout: '', orientation: '' })).status).toBe(303)
    expect((await postAll('/feeds', [['action', 'order'], ['href', `${SITE}/b.rss`], ['href', `${SITE}/a.rss`]])).status).toBe(303)
    expect((await readHostMeta(env))!.doc.links).toEqual([
      links[2], links[1],
      { rel: FEED_REL, href: `${SITE}/a.rss`, titles: { default: 'A' }, properties: { 'https://example.com/x': 'y', [PROP.access]: 'restricted' } },
    ])
    expect((await post('/feeds', { action: 'remove', href: `${SITE}/b.rss` })).status).toBe(303)
    expect((await readHostMeta(env))!.doc.links!.map(l => l.href)).toEqual(['https://example.com/', `${SITE}/a.rss`])
  })

  it('sets the posting mechanism with submissions, and drops the default layout and an orientation without cards', async () => {
    await writeFile(env, HOST_META, JSON.stringify({ links: [{ rel: FEED_REL, href: `${SITE}/a.rss`, properties: { [PROP.layout]: 'list' } }] }), { etag: null, by: 'x' })
    expect((await post('/feeds', { action: 'save', href: `${SITE}/a.rss`, title: 'A', type: '', access: '', posting: 'open', layout: 'list', orientation: 'portrait' })).status).toBe(303)
    expect((await readHostMeta(env))!.doc.links![0]!.properties).toEqual({ [PROP.posting]: 'open', [PROP.postingVia]: 'feed-submissions' })
  })

  it('refuses an order that no longer matches the links', async () => {
    await writeFile(env, HOST_META, JSON.stringify({ links: [{ rel: FEED_REL, href: `${SITE}/a.rss` }] }), { etag: null, by: 'x' })
    const res = await postAll('/feeds', [['action', 'order'], ['href', `${SITE}/gone.rss`]])
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('Reload the page')
  })
})

describe('Pages', () => {
  it('adds a Markdown page, with its heading as the title', async () => {
    origin.set(`${SITE}/join.md`, { headers: { 'content-type': 'text/markdown', ...CORS }, body: '# Join us\n\nText' })
    const html = await (await post('/pages', { action: 'find', url: `${SITE}/join.md` })).text()
    expect(html).toContain('value="Join us"')
    expect((await post('/pages', { action: 'add', href: `${SITE}/join.md`, title: 'Join us', homepage: 'true' })).status).toBe(303)
    expect((await readHostMeta(env))!.doc.links).toEqual([{
      rel: PAGES_REL, href: `${SITE}/join.md`, type: 'text/markdown', titles: { default: 'Join us' }, properties: { [PROP.homepage]: 'true' },
    }])
  })

  it('refuses HTML, with an explanation', async () => {
    origin.set(`${SITE}/join`, { headers: { 'content-type': 'text/html' }, body: '<html><h1>Join us</h1></html>' })
    const res = await post('/pages', { action: 'find', url: `${SITE}/join` })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('not Markdown')
    expect(await readHostMeta(env)).toBeUndefined()
  })
})

describe('Blog roll', () => {
  it('adds a site by its address, with the title of its feed, and removes it', async () => {
    origin.set('https://friends.example/', { headers: { 'content-type': 'text/html' }, body: '<html><head><title>Friends</title><link rel="alternate" type="application/atom+xml" href="/atom.xml"></head></html>' })
    origin.set('https://friends.example/atom.xml', { headers: { 'content-type': 'application/atom+xml' }, body: '<feed xmlns="http://www.w3.org/2005/Atom"><title>Friends Blog</title></feed>' })
    expect((await post('/blogroll', { action: 'add', url: 'https://friends.example/', title: '' })).status).toBe(303)
    const opml = (await readText(env, 'following.opml'))!.text
    expect(opml).toContain('xmlUrl="https://friends.example/atom.xml"')
    expect(opml).toContain('htmlUrl="https://friends.example/"')
    expect(opml).toContain('title="Friends Blog"')
    const html = await (await get('/blogroll')).text()
    expect(html).toContain('Friends Blog')
    expect((await post('/blogroll', { action: 'remove', id: '0', url: 'https://friends.example/atom.xml' })).status).toBe(303)
    expect((await readText(env, 'following.opml'))!.text).not.toContain('friends.example')
  })

  it('shows why an address has no feed', async () => {
    origin.set('https://plain.example/', { headers: { 'content-type': 'text/html' }, body: '<html><head><title>Plain</title></head></html>' })
    const res = await post('/blogroll', { action: 'add', url: 'https://plain.example/', title: '' })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('link to a feed')
  })
})

describe('History', () => {
  it('restores a version as a new one, and keeps the history', async () => {
    const e1 = await writeFile(env, 'about.md', 'One\n', { etag: null, by: 'x' })
    await writeFile(env, 'about.md', 'Two\n', { etag: e1, by: 'x' })
    const [v] = await history(env, 'about.md')
    const page = await (await get('/history')).text()
    expect(page).toContain(`key=${encodeURIComponent(v!.key)}`)
    expect(await (await get(`/history/version?key=${encodeURIComponent(v!.key)}`)).text()).toContain('One')
    expect((await post('/history', { action: 'restore', version: v!.key })).status).toBe(303)
    expect((await readText(env, 'about.md'))!.text).toBe('One\n')
    expect((await history(env, 'about.md')).length).toBe(2)
  })

  it('refuses keys that are not versions of the four files', async () => {
    await writeFile(env, 'about.md', 'One\n', { etag: null, by: 'x' })
    for (const version of ['about.md', 'history/../about.md', 'history/secret/000000000000001-abc'])
      expect((await post('/history', { action: 'restore', version })).status).toBe(400)
    expect((await get('/history/version?key=about.md')).status).toBe(404)
  })

  it('leads to the History page when host-meta.json is broken', async () => {
    await writeFile(env, HOST_META, '{nope', { etag: null, by: 'x' })
    const res = await get('/feeds')
    expect(res.status).toBe(409)
    expect(await res.text()).toContain('href="/history"')
  })
})

describe('Preview', () => {
  it('shares the saved profile head with Overview and keeps the full text in Preview', async () => {
    await writeFile(env, HOST_META, JSON.stringify({ properties: {
      [`${NS}title`]: 'News & Notes', [`${NS}name`]: 'Ada', [`${NS}profile-type`]: 'publication',
      [`${NS}avatar`]: `${SITE}/avatar.png`, [`${NS}banner`]: `${SITE}/cover.jpg`, [`${NS}summary`]: 'Weekly stories',
    } }), { etag: null, by: 'x' })
    const home = await (await get('/')).text()
    const preview = await (await get('/preview')).text()
    expect(home).toContain('SocialSpec Profile')
    for (const html of [home, preview]) {
      expect(html).toContain(`src="${SITE}/avatar.png"`)
      expect(html).toContain(`src="${SITE}/cover.jpg"`)
      expect(html).toContain('<h2>News &amp; Notes</h2>')
      expect(html).toContain('Ada · @acme.example.org')
      expect(html).toContain('publication</span>')
    }
    expect(home).not.toContain('Weekly stories')
    expect(preview).toContain('Weekly stories')
  })

  it('keeps the overview usable when profile metadata is broken', async () => {
    await writeFile(env, HOST_META, '{broken', { etag: null, by: 'x' })
    const home = await get('/')
    expect(home.status).toBe(200)
    expect(await home.text()).toContain('<h2>acme.example.org</h2>')
  })

  it('shows the stored profile, and links only web addresses', async () => {
    await writeFile(env, HOST_META, JSON.stringify({
      properties: { [`${NS}name`]: 'Acme <Inc>' },
      links: [{ rel: FEED_REL, href: 'javascript:alert(1)', titles: { default: 'Evil' } }, { rel: FEED_REL, href: `${SITE}/a.rss`, properties: { [PROP.access]: 'restricted' } }],
    }), { etag: null, by: 'x' })
    await writeFile(env, 'about.md', '# Hello', { etag: null, by: 'x' })
    const html = await (await get('/preview')).text()
    expect(html).toContain('Acme &lt;Inc&gt;')
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('not shown to visitors')
    expect(html).toContain('"# Hello"')
  })
})

describe('Navigation', () => {
  it('needs a session on every editor page', async () => {
    for (const path of ['/profile', '/contact', '/feeds', '/pages', '/blogroll', '/history', '/preview']) {
      const res = await call(path)
      expect(res.status, path).toBe(303)
      expect(res.headers.get('location')).toBe('/login')
    }
  })
})

describe('Daily check', () => {
  it('runs from the alarm, records every link, and comes back a day later', async () => {
    const { runDurableObjectAlarm } = await import('cloudflare:test')
    const { site } = await import('../src/env')
    origin.set(`${SITE}/join.md`, { headers: { 'content-type': 'text/html' }, body: '<html></html>' })
    await writeFile(env, HOST_META, JSON.stringify({ links: [{ rel: PAGES_REL, href: `${SITE}/join.md` }] }), { etag: null, by: 'x' })
    await get('/') // the overview starts the alarm
    const stub = site(env)
    expect(await runDurableObjectAlarm(stub)).toBe(true)
    const [check] = await stub.linkChecks()
    expect(check).toMatchObject({ kind: 'pages', href: `${SITE}/join.md`, ok: false })
    expect(check!.reason).toContain('not Markdown')
    expect(await (await get('/pages')).text()).toContain('not Markdown')
    expect(await runDurableObjectAlarm(stub)).toBe(true)
  })
})

describe('Links', () => {
  it('adds web and profile links, normalizes them, and refuses duplicates and own feeds', async () => {
    const { WEB_LINK_REL, PROFILE_LINK_REL } = await import('../src/links')
    await writeFile(env, HOST_META, JSON.stringify({ links: [{ rel: FEED_REL, href: `${SITE}/feed.json` }] }), { etag: null, by: 'x' })
    expect((await post('/links', { action: 'add', rel: WEB_LINK_REL, href: 'https://shop.example.com', title: 'My shop', titles_other: '' })).status).toBe(303)
    expect((await post('/links', { action: 'add', rel: PROFILE_LINK_REL, href: 'TwoWaves.example/about', title: 'Editor at', titles_other: 'de: Redakteur bei' })).status).toBe(303)
    expect((await readHostMeta(env))!.doc.links!.slice(1)).toEqual([
      { rel: WEB_LINK_REL, href: 'https://shop.example.com/', type: 'text/html', titles: { default: 'My shop' } },
      { rel: PROFILE_LINK_REL, href: 'https://twowaves.example/', titles: { default: 'Editor at', de: 'Redakteur bei' } },
    ])
    for (const [rel, href, message] of [
      [PROFILE_LINK_REL, 'https://twowaves.example/', 'listed already'],
      [WEB_LINK_REL, `${SITE}/feed.json`, 'feeds or pages'],
      [PROFILE_LINK_REL, 'acme.example.org', 'own domain'],
      [WEB_LINK_REL, 'javascript:alert(1)', 'https://'],
    ]) {
      const res = await post('/links', { action: 'add', rel: rel!, href: href!, title: '', titles_other: '' })
      expect(res.status, href).toBe(400)
      expect(await res.text(), href).toContain(message)
    }
    const list = await (await get('/links')).text()
    expect(list).toContain('Editor at: <a href="https://twowaves.example/">twowaves.example</a>')
    expect(await (await get('/preview')).text()).toContain('<a href="https://shop.example.com/">My shop</a>')
    expect((await postAll('/links', [['action', 'order'], ['href', 'https://twowaves.example/'], ['href', 'https://shop.example.com/']])).status).toBe(303)
    expect((await readHostMeta(env))!.doc.links!.map(l => l.href)).toEqual([`${SITE}/feed.json`, 'https://twowaves.example/', 'https://shop.example.com/'])
    expect((await post('/links', { action: 'save', rel: WEB_LINK_REL, href: 'https://shop.example.com/', title: 'Shop', titles_other: '' })).status).toBe(303)
    expect(linkTitleOf((await readHostMeta(env))!.doc.links![2]!)).toBe('Shop')
  })
})

const linkTitleOf = (l: { titles?: Record<string, string> }) => l.titles?.default
