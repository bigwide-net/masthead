import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { writeFile } from '../src/files'
import { HOST_META, readHostMeta } from '../src/hostmeta'
import { imageInfo } from '../src/imageinfo'
import { AVATAR, AVATAR_SHAPE, BANNER } from '../src/profile'
import { call, MASTHEAD, mockOrigin, setupAdmin } from './helpers'

const u32 = (n: number) => [n >>> 24, n >>> 16 & 255, n >>> 8 & 255, n & 255]
const le16 = (n: number) => [n & 255, n >> 8]
const le24 = (n: number) => [n & 255, n >> 8 & 255, n >> 16 & 255]
const ascii = (s: string) => [...s].map(c => c.charCodeAt(0))

/** The first bytes of images of a size: enough for the header checks, which never decode the pixels. */
const png = (w: number, h: number) => new Uint8Array([0x89, ...ascii('PNG\r\n\x1a\n'), 0, 0, 0, 13, ...ascii('IHDR'), ...u32(w), ...u32(h), 8, 6, 0, 0, 0, 0, 0, 0, 0])
const jpeg = (w: number, h: number) => new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0, 16, ...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
  0xff, 0xdb, 0, 4, 0, 0, // a table, skipped
  0xff, 0xc2, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
])
const riff = (chunk: string, body: number[]) => new Uint8Array([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...ascii(chunk), 0, 0, 0, 0, ...body, ...Array(16).fill(0)])
const vp8 = (w: number, h: number) => riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)])
const vp8l = (w: number, h: number) => {
  const bits = (w - 1) | (h - 1) << 14
  return riff('VP8L', [0x2f, bits & 255, bits >> 8 & 255, bits >> 16 & 255, bits >>> 24])
}
const vp8x = (w: number, h: number) => riff('VP8X', [0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)])

describe('image headers', () => {
  it('reads the type and size of PNG, JPEG and WebP', () => {
    expect(imageInfo(png(800, 600))).toEqual({ type: 'image/png', width: 800, height: 600 })
    expect(imageInfo(jpeg(2500, 500))).toEqual({ type: 'image/jpeg', width: 2500, height: 500 })
    expect(imageInfo(vp8(1024, 768))).toEqual({ type: 'image/webp', width: 1024, height: 768 })
    expect(imageInfo(vp8l(300, 200))).toEqual({ type: 'image/webp', width: 300, height: 200 })
    expect(imageInfo(vp8x(5000, 4000))).toEqual({ type: 'image/webp', width: 5000, height: 4000 })
  })

  it('refuses other files and broken headers', () => {
    for (const bad of [new Uint8Array(0), new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), png(0, 10), png(800, 600).slice(0, 20),
      new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]), new TextEncoder().encode('GIF89a\x10\x00\x10\x00')])
      expect(imageInfo(bad)).toBeUndefined()
  })
})

let cookie: string
beforeEach(async () => {
  cookie = (await setupAdmin()).cookie
})

interface Upload {
  slot?: string
  cropped?: Uint8Array
  original?: Uint8Array
  crop?: object
  shape?: string
}

const upload = (u: Upload) => {
  const form = new FormData()
  form.append('slot', u.slot ?? 'avatar')
  form.append('crop', JSON.stringify(u.crop ?? { sx: 200, sy: 0, sw: 1200, sh: 1200 }))
  if (u.cropped !== undefined) form.append('cropped', new Blob([u.cropped]), 'cropped')
  if (u.original) form.append('original', new Blob([u.original]), 'original')
  if (u.shape) form.append('shape', u.shape)
  return call('/images', { method: 'POST', body: form, headers: { origin: MASTHEAD }, cookie })
}

const keys = async (prefix: string) => (await env.FILES.list({ prefix })).objects.map(o => o.key).sort()
const property = async (p: string) => (await readHostMeta(env))?.doc.properties?.[p]

describe('profile images', () => {
  it('stores the cropped image and the original, and sets the property', async () => {
    const res = await upload({ cropped: png(800, 800), original: jpeg(1600, 1200) })
    expect(res.status, await res.clone().text()).toBe(200)
    const { url } = await res.json() as { url: string }
    expect(url).toMatch(new RegExp(`^${MASTHEAD}/images/avatar-[\\w-]+\\.png$`))
    expect(await property(AVATAR)).toBe(url)
    expect((await keys('originals/'))[0]).toMatch(/^originals\/avatar-[\w-]+\.jpg$/)

    const served = await call(url)
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('image/png')
    expect(served.headers.get('cache-control')).toContain('immutable')
    expect(served.headers.get('access-control-allow-origin')).toBe('*')

    const page = await (await call('/images', { cookie })).text()
    expect(page).toContain(`src="${url}"`)
    expect(page).toContain('data-image-recrop')
    const original = await call('/image-original?slot=avatar', { cookie })
    expect(new Uint8Array(await original.arrayBuffer())).toEqual(jpeg(1600, 1200))
    expect((await call('/image-original?slot=avatar')).status).toBe(303)
  })

  it('refuses a wrong aspect ratio, a small image, a crop outside the image, and other files', async () => {
    const cases: [Upload, string][] = [
      [{ cropped: png(800, 600), original: png(1600, 1200) }, 'square'],
      [{ slot: 'banner', cropped: png(800, 800), original: png(3000, 1000), crop: { sx: 0, sy: 0, sw: 3000, sh: 600 } }, '5:1'],
      [{ cropped: png(300, 300), original: png(1600, 1200) }, 'at least 400'],
      [{ slot: 'banner', cropped: png(1500, 300), original: png(3000, 1000), crop: { sx: 0, sy: 0, sw: 3000, sh: 600 } }, 'at least 2500'],
      [{ cropped: png(800, 800), original: png(350, 350), crop: { sx: 0, sy: 0, sw: 350, sh: 350 } }, 'blurred'],
      [{ slot: 'banner', cropped: png(2500, 500), original: png(700, 140), crop: { sx: 0, sy: 0, sw: 700, sh: 140 } }, 'blurred'],
      [{ cropped: png(800, 800), original: png(1000, 1000), crop: { sx: 500, sy: 0, sw: 800, sh: 800 } }, 'outside'],
      [{ cropped: png(800, 800), original: png(1600, 1200), crop: { sx: 0, sy: 0, sw: 1000, sh: 800 } }, 'aspect ratio'],
      [{ cropped: new TextEncoder().encode('<svg/>'), original: png(1600, 1200) }, 'PNG or a JPEG'],
      [{ cropped: vp8(800, 800), original: png(1600, 1200) }, 'PNG or a JPEG'],
      [{ cropped: png(800, 800), original: new TextEncoder().encode('GIF89a') }, 'PNG, a JPEG or a WebP'],
      [{ cropped: png(800, 800) }, 'no original'],
    ]
    for (const [u, message] of cases) {
      const res = await upload(u)
      expect(res.status, message).toBe(400)
      expect((await res.json() as { message: string }).message, message).toContain(message)
    }
    expect(await keys('images/')).toEqual([])
    expect(await keys('originals/')).toEqual([])
    expect(await readHostMeta(env)).toBeUndefined()
  })

  it('deletes the image it replaces only after the property changed', async () => {
    const first = (await (await upload({ cropped: png(800, 800), original: png(1600, 1200) })).json() as { url: string }).url
    const [firstOriginal] = await keys('originals/')

    // A new crop of the same original: the original stays, the old image goes.
    const recrop = await upload({ cropped: jpeg(800, 800), crop: { sx: 0, sy: 0, sw: 1000, sh: 1000 } })
    expect(recrop.status, await recrop.clone().text()).toBe(200)
    const second = (await recrop.json() as { url: string }).url
    expect(await property(AVATAR)).toBe(second)
    expect(await keys('images/')).toEqual([`images/${second.split('/').pop()}`])
    expect(await keys('originals/')).toEqual([firstOriginal])
    expect(first).not.toBe(second)

    // While host-meta.json is broken, the property can't change: nothing is deleted, and the new files are removed.
    const good = (await env.FILES.get(HOST_META))!
    const goodText = await good.text()
    await writeFile(env, HOST_META, '{broken', { etag: good.httpEtag, by: 'x' })
    expect((await upload({ cropped: png(800, 800), original: png(2000, 2000), crop: { sx: 0, sy: 0, sw: 2000, sh: 2000 } })).status).toBe(409)
    expect(await keys('images/')).toEqual([`images/${second.split('/').pop()}`])
    expect(await keys('originals/')).toEqual([firstOriginal])

    // A new original replaces both.
    const fixed = (await env.FILES.head(HOST_META))!
    await writeFile(env, HOST_META, goodText, { etag: fixed.httpEtag, by: 'x' })
    const third = (await (await upload({ cropped: png(800, 800), original: png(2000, 2000), crop: { sx: 0, sy: 0, sw: 2000, sh: 2000 } })).json() as { url: string }).url
    expect(await keys('images/')).toEqual([`images/${third.split('/').pop()}`])
    expect((await keys('originals/')).length).toBe(1)
    expect(await keys('originals/')).not.toEqual([firstOriginal])
  })

  it('removes the property, then the image and its original', async () => {
    await upload({ slot: 'banner', cropped: jpeg(2500, 500), original: jpeg(3000, 2000), crop: { sx: 0, sy: 700, sw: 3000, sh: 600 } })
    expect(await property(BANNER)).toBeDefined()
    const res = await call('/images', { method: 'POST', body: new URLSearchParams({ action: 'remove', slot: 'banner' }), headers: { origin: MASTHEAD }, cookie })
    expect(res.status).toBe(303)
    expect(await property(BANNER)).toBeUndefined()
    expect(await keys('images/')).toEqual([])
    expect(await keys('originals/')).toEqual([])
  })

  it('leaves an image elsewhere alone when it replaces it', async () => {
    await writeFile(env, HOST_META, JSON.stringify({ properties: { [AVATAR]: 'https://cdn.example/a.png' } }), { etag: null, by: 'x' })
    expect((await upload({ cropped: png(800, 800), original: png(1600, 1200) })).status).toBe(200)
    expect(await property(AVATAR)).toMatch(/^https:\/\/masthead\.acme\.example\.org\/images\//)
  })
})

describe('avatar shape', () => {
  // The overview reads the site's files from the origin.
  beforeEach(mockOrigin)
  const saveShape = (shape: string) =>
    call('/images', { method: 'POST', body: new URLSearchParams({ action: 'shape', shape }), headers: { origin: MASTHEAD }, cookie })

  it('saves the shape, and removes it for the default', async () => {
    expect((await saveShape('circle')).status).toBe(303)
    expect(await property(AVATAR_SHAPE)).toBe('circle')
    expect(await (await call('/images', { cookie })).text()).toContain('value="circle" checked')
    expect((await saveShape('rounded')).status).toBe(303)
    expect(await property(AVATAR_SHAPE)).toBeUndefined()
    expect(await (await call('/images', { cookie })).text()).toContain('value="rounded" checked')
    expect((await saveShape('hexagon')).status).toBe(400)
  })

  it('sets the shape chosen with a new avatar, and shows it in the profile', async () => {
    expect((await upload({ cropped: png(800, 800), original: png(1600, 1200), shape: 'square' })).status).toBe(200)
    expect(await property(AVATAR_SHAPE)).toBe('square')
    expect(await (await call('/', { cookie })).text()).toMatch(/<img class="avatar" data-shape="square"/)
  })

  it('treats an unknown shape as rounded', async () => {
    await writeFile(env, HOST_META, JSON.stringify({ properties: { [AVATAR]: 'https://cdn.example/a.png', [AVATAR_SHAPE]: 'Hexagon' } }), { etag: null, by: 'x' })
    expect(await (await call('/', { cookie })).text()).toContain('data-shape="rounded"')
  })
})
