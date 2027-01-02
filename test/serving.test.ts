import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeFile } from '../src/files'
import { call, fetched, MASTHEAD, mockOrigin, origin, SITE } from './helpers'

beforeEach(mockOrigin)
afterEach(() => vi.restoreAllMocks())

describe('the files on the website', () => {
  it('are 404 while Masthead has no copy, with CORS, and never fetched from the origin', async () => {
    origin.set(`${SITE}/.well-known/following.opml`, { body: '<opml/>' })
    for (const key of ['host-meta.json', 'about.md', 'contact.vcf', 'following.opml'])
      for (const method of ['GET', 'HEAD']) {
        const res = await call(`${SITE}/.well-known/${key}`, { method })
        expect([res.status, res.headers.get('access-control-allow-origin')], `${method} ${key}`).toEqual([404, '*'])
      }
    expect((await call(`${SITE}/.well-known/following.opml`, { method: 'OPTIONS' })).status).toBe(204)
    expect(fetched).toEqual([])
  })

  it('come from R2 once Masthead has a copy, as data, with CORS and ETags', async () => {
    await writeFile(env, 'host-meta.json', '{"links":[]}\n', { etag: null, by: 'test' })
    const res = await call(`${SITE}/.well-known/host-meta.json`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('{"links":[]}\n')
    expect(Object.fromEntries(['content-type', 'x-content-type-options', 'content-security-policy', 'access-control-allow-origin', 'cache-control']
      .map(h => [h, res.headers.get(h)]))).toEqual({
      'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox',
      'access-control-allow-origin': '*', 'cache-control': 'no-cache',
    })
    const etag = res.headers.get('etag')!
    expect(etag).toMatch(/^"/)
    expect(fetched).toEqual([])

    const head = await call(`${SITE}/.well-known/host-meta.json`, { method: 'HEAD' })
    expect([head.status, head.headers.get('etag'), head.headers.get('content-length')]).toEqual([200, etag, '13'])
    const cached = await call(`${SITE}/.well-known/host-meta.json`, { headers: { 'if-none-match': etag } })
    expect(cached.status).toBe(304)
    const pre = await call(`${SITE}/.well-known/host-meta.json`, { method: 'OPTIONS' })
    expect([pre.status, pre.headers.get('access-control-allow-origin')]).toEqual([204, '*'])
    const post = await call(`${SITE}/.well-known/host-meta.json`, { method: 'POST', body: '{}' })
    expect([post.status, post.headers.get('allow'), post.headers.get('access-control-allow-origin')]).toEqual([405, 'GET, HEAD, OPTIONS', '*'])
    expect((await call(`${SITE}/.well-known/host-meta.json`, { headers: { 'service-worker': 'script' } })).status).toBe(403)
    expect(fetched).toEqual([])
  })

  it('serve each file with the type of its extension', async () => {
    for (const [key, type] of [['about.md', 'text/markdown'], ['contact.vcf', 'text/vcard'], ['following.opml', 'text/x-opml']]) {
      await writeFile(env, key, 'x', { etag: null, by: 'test' })
      expect((await call(`${SITE}/.well-known/${key}`)).headers.get('content-type')).toBe(`${type}; charset=utf-8`)
    }
  })

  it('leave every other path of the website to the origin', async () => {
    origin.set(`${SITE}/`, { body: '<h1>Acme</h1>', headers: { 'content-type': 'text/html' } })
    const res = await call(`${SITE}/`)
    expect([res.status, await res.text()]).toEqual([200, '<h1>Acme</h1>'])
    expect((await call(`${SITE}/.well-known/security.txt`)).status).toBe(404)
    expect(fetched).toEqual([`${SITE}/`, `${SITE}/.well-known/security.txt`])
  })
})

describe('the Masthead host', () => {
  it('serves profile images, and nothing else from /images/', async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47])
    await env.FILES.put('images/avatar-k3x9.png', png)
    await env.FILES.put('images/x.svg', '<svg/>')
    await env.FILES.put('images/notes.md', '# hi')
    const res = await call('/images/avatar-k3x9.png')
    expect([res.status, res.headers.get('content-type'), res.headers.get('content-security-policy'), res.headers.get('access-control-allow-origin')])
      .toEqual([200, 'image/png', 'sandbox', '*'])
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png)
    for (const path of ['/images/x.svg', '/images/notes.md', '/images/missing.png', '/images/..png', '/images/.hidden.png'])
      expect((await call(path)).status, path).toBe(404)
  })

  it('answers only over HTTPS, with HSTS', async () => {
    const res = await call('http://masthead.acme.example.org/login')
    expect([res.status, res.headers.get('location')]).toEqual([301, `${MASTHEAD}/login`])
    expect((await call('/login')).headers.get('strict-transport-security')).toBe('max-age=31536000')
  })

  it('refuses other hosts', async () => {
    expect((await call('https://other.example/')).status).toBe(404)
    expect(fetched).toEqual([])
  })
})
