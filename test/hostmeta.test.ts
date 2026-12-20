import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { Conflict, HISTORY_KEEP, history, modifyText, readText, writeFile } from '../src/files'
import { HOST_META, InvalidHostMeta, readHostMeta, updateHostMeta } from '../src/hostmeta'

const FEED = 'https://bigwide.net/ns/feed'

describe('host-meta.json', () => {
  it('is created when it is changed for the first time', async () => {
    expect(await readHostMeta(env)).toBeUndefined()
    await updateHostMeta(env, doc => doc.links!.push({ rel: FEED, href: 'https://acme.example.org/feed.json' }), 'm1')
    expect((await readHostMeta(env))!.doc).toEqual({ links: [{ rel: FEED, href: 'https://acme.example.org/feed.json' }] })
  })

  it('keeps everything a change does not touch', async () => {
    const original = {
      subject: 'acct:acme', aliases: ['https://acme.example.org/'], 'x-extra': { a: 1 },
      properties: { 'https://example.com/p': 'v' },
      links: [{ rel: 'https://example.com/rel', href: 'https://example.com/', 'x-field': true, properties: { 'https://example.com/lp': null } }],
    }
    await writeFile(env, HOST_META, JSON.stringify(original), { etag: null, by: 'm1' })
    await updateHostMeta(env, doc => doc.properties!['https://bigwide.net/ns/title'] = 'Acme', 'm1')
    expect((await readHostMeta(env))!.doc).toEqual({ ...original, properties: { ...original.properties, 'https://bigwide.net/ns/title': 'Acme' } })
  })

  it("isn't changed while it is invalid", async () => {
    for (const bad of ['{nope', '[]', '{"links": {}}', '{"links": [{"href": "x"}]}', '{"properties": []}']) {
      await env.FILES.delete(HOST_META)
      await writeFile(env, HOST_META, bad, { etag: null, by: 'm1' })
      await expect(updateHostMeta(env, () => {}, 'm1'), bad).rejects.toBeInstanceOf(InvalidHostMeta)
      expect((await readText(env, HOST_META))!.text).toBe(bad)
    }
  })

  it('loses no change made concurrently', async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) =>
      updateHostMeta(env, doc => doc.links!.push({ rel: FEED, href: `https://acme.example.org/${i}.json` }), 'm1')))
    const hrefs = (await readHostMeta(env))!.doc.links!.map(l => l.href).sort()
    expect(hrefs).toEqual(Array.from({ length: 8 }, (_, i) => `https://acme.example.org/${i}.json`).sort())
  })
})

describe('writing files', () => {
  it('needs the current ETag, or none for a new file', async () => {
    const etag = await writeFile(env, 'about.md', 'one', { etag: null, by: 'm1' })
    await expect(writeFile(env, 'about.md', 'two', { etag: null, by: 'm1' })).rejects.toBeInstanceOf(Conflict)
    await expect(writeFile(env, 'about.md', 'two', { etag: '"stale"', by: 'm1' })).rejects.toBeInstanceOf(Conflict)
    await writeFile(env, 'about.md', 'two', { etag, by: 'm2' })
    expect((await readText(env, 'about.md'))!.text).toBe('two')
    await expect(writeFile(env, 'about.html', 'x', { etag: null, by: 'm1' })).rejects.toMatchObject({ status: 415 })
  })

  it('keeps the earlier versions, with who wrote them, up to the limit', async () => {
    await modifyText(env, 'about.md', () => 'v0', 'm1')
    await modifyText(env, 'about.md', () => 'v1', 'm2')
    let versions = await history(env, 'about.md')
    expect(versions).toHaveLength(1)
    expect(versions[0]!.by).toBe('m1')
    expect(await (await env.FILES.get(versions[0]!.key))!.text()).toBe('v0')

    for (let i = 2; i < HISTORY_KEEP + 5; i++) await modifyText(env, 'about.md', () => `v${i}`, 'm1')
    versions = await history(env, 'about.md')
    expect(versions).toHaveLength(HISTORY_KEEP)
    // The newest first: the version before the current one.
    expect(await (await env.FILES.get(versions[0]!.key))!.text()).toBe(`v${HISTORY_KEEP + 3}`)
  })
})
