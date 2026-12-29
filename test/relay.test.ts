import { runDurableObjectAlarm } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { INBOX_PATH, type Job, mentionEndpoint, MENTION_REL, processQueue, type Receiver, type Status } from 'pups-inbox'
import type { Authenticator } from 'pups-core/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { site } from '../src/env'
import { call, fetched, form, handlers, MASTHEAD, mockOrigin, origin, RP_ID, setupAdmin, SITE } from './helpers'

/** Relaying mentions to Big Wide accounts (Mentions "Forwarded mentions"). */

const ALICE = 'alice.example.net'
const ALICE_ENDPOINT = `https://${ALICE}/pups/mention`
const BOB = 'https://bob.example/feed.json'

beforeEach(async () => {
  mockOrigin()
  await site(env).setSetting('next_check', String(Date.now() + 1e10))
  origin.set(`https://${ALICE}/.well-known/host-meta.json`, { headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ links: [{ rel: MENTION_REL, href: ALICE_ENDPOINT }] }) })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const webmention = (fields: Record<string, string>) => call('/mention', { method: 'POST', body: new URLSearchParams(fields) })
const work = () => runDurableObjectAlarm(site(env))

/** Alice's endpoint, answering every request with `status` (and recording the forms it got). */
function endpoint(status = 202, error?: string) {
  const got: URLSearchParams[] = []
  handlers.set(ALICE_ENDPOINT, async req => {
    got.push(new URLSearchParams(await req.text()))
    return Response.json(error ? { error, message: 'no' } : { message: 'Accepted' }, { status })
  })
  return got
}

/** Alice as a confirmed recipient of all mentions. */
async function alice() {
  const db = site(env)
  const { id } = await db.addRecipient('x', 'account', ALICE, `@${ALICE}`, { confirmed: true }) as { id: string }
  await db.addRule('x', { condition: 'all', recipients: [id] }, 'rule')
  return id
}

describe('relaying', () => {
  it('forwards every webmention with via, without fetching the source', async () => {
    const got = endpoint()
    await alice()
    for (let i = 0; i < 2; i++) {
      expect((await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })).status).toBe(202)
      await work()
    }
    expect(got.map(f => Object.fromEntries(f))).toEqual(Array(2).fill({ source: `${BOB}#p1`, target: `${SITE}/`, via: `${SITE}/` }))
    expect(fetched.filter(u => u.startsWith(BOB))).toEqual([])
    const [entry] = await site(env).mentionLog()
    expect(entry).toMatchObject({ result: 'Relayed to one account', deliveries: [{ event: 'relay', status: 'sent' }] })
  })

  it('stops after 403 sender_not_allowed, until a probe succeeds again', async () => {
    const got = endpoint(403, 'sender_not_allowed')
    const id = await alice()
    await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })
    await work()
    expect(got).toHaveLength(1)
    const r = (await site(env).recipients()).find(r => r.id == id)!
    expect([r.confirmed, r.failing?.reason]).toEqual([false, expect.stringContaining("doesn't accept mentions forwarded by acme.example.org")])
    await webmention({ source: `${BOB}#p2`, target: `${SITE}/` })
    await work()
    expect(got).toHaveLength(1)

    // The daily check probes it again; once Alice allows the site, relaying resumes.
    endpoint(202)
    await site(env).setSetting('next_check', '1')
    await work()
    expect((await site(env).recipients()).find(r => r.id == id)!.confirmed).toBe(true)
    const again = endpoint(202)
    await webmention({ source: `${BOB}#p3`, target: `${SITE}/` })
    await work()
    expect(again.map(f => f.get('source'))).toEqual([`${BOB}#p3`])
  })

  it('retries network errors and 5xx, and looks up the endpoint again', async () => {
    const got = endpoint(503)
    await alice()
    await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })
    await work()
    endpoint(202)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 61_000)
    const before = fetched.filter(u => u.endsWith('host-meta.json')).length
    await work()
    expect(fetched.filter(u => u.endsWith('host-meta.json')).length).toBe(before + 1)
    expect(got).toHaveLength(1)
    expect((await site(env).mentionLog())[0]!.deliveries).toMatchObject([{ event: 'relay', status: 'sent', tries: 2 }])
  })
})

describe('the probe', () => {
  it('serves an empty feed for 10 minutes', async () => {
    await site(env).addProbe('k3x9k3x9k3x9k3x9')
    const res = await call('/probe/k3x9k3x9k3x9k3x9')
    expect([res.status, res.headers.get('content-type'), (await res.json() as { items: unknown[] }).items]).toEqual([200, 'application/feed+json', []])
    expect((await call('/probe/unknownunknown00')).status).toBe(404)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1000)
    expect((await call('/probe/k3x9k3x9k3x9k3x9')).status).toBe(404)
  })
})

// --- The Mentions page --------------------------------------------------------------------------------

interface Who { cookie: string; authenticator: Authenticator }

async function post(who: Who, fields: Record<string, string>) {
  const options = await (await call('/confirm-options', { ...form({}), cookie: who.cookie })).json()
  return call('/mentions', { ...form({ ...fields, confirm: await who.authenticator.get(options, RP_ID) }), cookie: who.cookie })
}

describe('adding a Big Wide account', () => {
  it('tests it with a probe first', async () => {
    const admin = await setupAdmin()
    const got = endpoint(202)
    expect((await post(admin, { action: 'add-account', account: '@Alice.Example.net' })).status).toBe(303)
    expect(Object.fromEntries(got[0]!)).toEqual({ source: expect.stringMatching(new RegExp(`^${MASTHEAD}/probe/[\\w-]{22}$`)), target: `${SITE}/`, via: `${SITE}/` })
    // The probe URL serves an empty feed while the recipient checks it.
    expect((await call(got[0]!.get('source')!.slice(MASTHEAD.length))).status).toBe(200)
    expect((await site(env).recipients()).map(r => [r.kind, r.address, r.confirmed])).toEqual([['account', ALICE, true]])
  })

  it('explains each failure, and can add the account anyway, not confirmed', async () => {
    const admin = await setupAdmin()
    endpoint(403, 'sender_not_allowed')
    const refused = await (await post(admin, { action: 'add-account', account: ALICE })).text()
    expect(refused).toContain(`${ALICE} doesn&#39;t accept mentions forwarded by acme.example.org yet`)
    expect(refused).toContain(`Add @${ALICE} anyway`)
    endpoint(400)
    expect(await (await post(admin, { action: 'add-account', account: ALICE })).text()).toContain('doesn&#39;t support forwarded mentions')
    origin.delete(`https://${ALICE}/.well-known/host-meta.json`)
    expect(await (await post(admin, { action: 'add-account', account: ALICE })).text()).toContain('has no mention endpoint')
    expect(await site(env).recipients()).toEqual([])

    expect((await post(admin, { action: 'add-account-anyway', account: ALICE })).status).toBe(303)
    const [r] = await site(env).recipients()
    expect([r!.kind, r!.confirmed]).toEqual(['account', false])
    expect(await (await call('/mentions', { cookie: admin.cookie })).text()).toContain('Not confirmed')
  })

  it("refuses the site itself and things that aren't domains", async () => {
    const admin = await setupAdmin()
    for (const account of ['acme.example.org', 'alice', 'alice.example.net:8443', 'https://user@alice.example.net/'])
      expect((await post(admin, { action: 'add-account', account })).status, account).toBe(400)
  })
})

// --- End to end: Masthead → a PUPS receiver -----------------------------------------------------------

/** Alice's PUPS receiver: pups-inbox, as pups-cloudflare runs it, with storage in memory and the mocked network. */
function aliceReceiver(senders = ['acme.example.org']) {
  const files = new Map<string, string>()
  const jobs = new Map<string, Job>()
  const statuses = new Map<string, Status>()
  const r: Receiver = {
    base: `https://${ALICE}`, ownerHost: ALICE, me: `https://${ALICE}/`, mentions: true, comments: false, maxUploadBytes: 1 << 20, key: 'k'.repeat(32),
    now: () => Date.now(),
    inbox: {
      read: async () => ({ text: files.get(INBOX_PATH), version: files.get(INBOX_PATH) }),
      write: async (text, version) => files.get(INBOX_PATH) === version && !!files.set(INBOX_PATH, text),
    },
    feeds: { ownerPath: () => undefined, readOwnerFile: async () => undefined, fetch: (i, init) => fetch(i, init), isOwnEndpoint: url => url.startsWith(ALICE_ENDPOINT) },
    queue: {
      get: async k => jobs.get(k),
      put: async (k, j) => void jobs.set(k, j),
      delete: async k => void jobs.delete(k),
      count: async p => [...jobs.keys()].filter(k => !p || k.startsWith(p)).length,
      oldest: async () => {
        const [first] = [...jobs].sort((a, b) => a[1].receivedAt - b[1].receivedAt)
        return first && { key: first[0], job: first[1] }
      },
    },
    statuses: { put: async (id, s) => void statuses.set(id, s), get: async id => statuses.get(id) },
    senders: async () => senders,
    log: () => {},
  }
  handlers.set(ALICE_ENDPOINT, req => mentionEndpoint(req, r) as Promise<Response>)
  return { r, inbox: () => JSON.parse(files.get(INBOX_PATH) ?? '{"items":[]}').items as any[], jobs }
}

const feed = (items: unknown[]) => ({ headers: { 'content-type': 'application/feed+json' },
  body: JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'Bob', items }) })
const bobPost = (text: string) => ({ id: 'p1', url: 'https://bob.example/p1', authors: [{ name: 'Bob' }], content_text: text })

describe('end to end', () => {
  it('a mention, its edit and its delete reach the inbox; a forged one does not', async () => {
    const alice_ = aliceReceiver()
    const admin = await setupAdmin()
    // Added through the editor: the probe reaches the real receiver, which accepts it and verifies nothing.
    expect((await post(admin, { action: 'add-account', account: ALICE })).status).toBe(303)
    const { id } = (await site(env).recipients())[0]!
    await site(env).addRule('x', { condition: 'all', recipients: [id] }, 'rule')
    await processQueue(alice_.r)
    expect(alice_.inbox()).toEqual([])

    const send = async () => {
      expect((await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })).status).toBe(202)
      await work()
      await processQueue(alice_.r)
    }
    origin.set(BOB, feed([bobPost('Congratulations to @acme.example.org!')]))
    await send()
    expect(alice_.inbox().map(i => [i._inbox.type, i._inbox.via, i.content_html.includes('Congratulations to @acme.example.org!')]))
      .toEqual([['mention', `${SITE}/`, true]])

    origin.set(BOB, feed([bobPost('Congratulations to @acme.example.org, the best!')]))
    await send()
    expect(alice_.inbox().map(i => i.content_html.includes('the best!'))).toEqual([true])

    origin.set(BOB, { status: 410, body: 'gone' })
    await send()
    expect(alice_.inbox()).toEqual([])

    // Forged: the source doesn't name @acme.example.org. Masthead relays it anyway; Alice's receiver drops it.
    origin.set('https://mallory.example/feed.json', feed([{ id: 'm1', content_text: 'Buy now @alice.example.net' }]))
    await webmention({ source: 'https://mallory.example/feed.json#m1', target: `${SITE}/` })
    await work()
    await processQueue(alice_.r)
    expect(alice_.inbox()).toEqual([])
  })

  it('a receiver without the site in its list refuses at once, and Masthead stops', async () => {
    const alice_ = aliceReceiver(['other.example'])
    const id = await alice()
    origin.set(BOB, feed([bobPost('Hi @acme.example.org')]))
    await webmention({ source: `${BOB}#p1`, target: `${SITE}/` })
    await work()
    expect(alice_.jobs.size).toBe(0)
    expect((await site(env).recipients()).find(r => r.id == id)!.confirmed).toBe(false)
  })
})
