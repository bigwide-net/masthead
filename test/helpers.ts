import { env } from 'cloudflare:workers'
import { Authenticator } from 'pups-core/testing'
import { expect, vi } from 'vitest'
import worker from '../src/index'

export const SITE = 'https://acme.example.org'
export const MASTHEAD = 'https://masthead.acme.example.org'
export const RP_ID = 'acme.example.org'

let envOverride: object | undefined
/** Runs every following call() with these variables added; without, with the configured environment. */
export const useVars = (vars?: Record<string, unknown>) => envOverride = vars && { ...env, ...vars }

/** Calls the Worker. Paths without a host go to the Masthead host. */
export function call(path: string, init: RequestInit & { cookie?: string } = {}): Promise<Response> {
  const { cookie, ...rest } = init
  const headers = new Headers(rest.headers)
  if (cookie) headers.set('cookie', cookie)
  return worker.fetch(new Request(path.startsWith('http') ? path : MASTHEAD + path, { ...rest, headers, redirect: 'manual' }) as any,
    (envOverride ?? env) as any)
}

export const form = (fields: Record<string, string>) => ({
  method: 'POST', body: new URLSearchParams(fields), headers: { origin: MASTHEAD },
})

/** What the website (the origin) serves, by URL; everything else is 404. Records every fetch. */
export const origin = new Map<string, { status?: number; headers?: Record<string, string>; body: string }>()
export const fetched: string[] = []
/** Servers that answer requests themselves, by URL, e.g. a recipient's mention endpoint. */
export const handlers = new Map<string, (req: Request) => Promise<Response>>()
/** Every request with a body (e.g. to webhooks): URL and body. */
export const posted: { url: string; body: string }[] = []

export function mockOrigin() {
  origin.clear()
  fetched.length = 0
  posted.length = 0
  handlers.clear()
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input == 'string' ? input : input instanceof URL ? input.href : input.url
    fetched.push(url)
    if (typeof init?.body == 'string') posted.push({ url, body: init.body })
    const handler = handlers.get(url)
    if (handler) return handler(new Request(url, init))
    const doc = origin.get(url)
    return doc ? new Response(doc.body, { status: doc.status ?? 200, headers: doc.headers }) : new Response('not found on the origin', { status: 404 })
  })
}

/** A value from the page: the JSON of a script element, or a hidden field. */
export const scriptJson = (html: string, id: string) =>
  JSON.parse(new RegExp(`<script type="application/json" id="${id}">(.*?)</script>`, 's').exec(html)![1]!)
export const hidden = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)![1]!
  .replace(/&(quot|#39|lt|gt|amp);/g, (_, e) => ({ quot: '"', '#39': "'", lt: '<', gt: '>', amp: '&' })[e as string]!)

/** The cookie a response sets, as a request would send it. */
export const sessionCookie = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!

/** Runs the setup: the first admin with a passkey on a software authenticator. Returns their session and authenticator. */
export async function setupAdmin(name = 'Ada') {
  const secretPage = await call('/setup', form({ step: 'secret', secret: 'test-bootstrap-secret', name }))
  const html = await secretPage.text()
  expect(secretPage.status, html).toBe(200)
  const authenticator = new Authenticator(MASTHEAD)
  const registration = await authenticator.create(scriptJson(html, 'passkey-create-options'))
  const done = await call('/setup', form({ step: 'passkey', setup: hidden(html, 'setup'), passkey_registration: registration }))
  expect(done.status, await done.clone().text()).toBe(303)
  expect(done.headers.get('location')).toBe('/?welcome')
  return { cookie: sessionCookie(done), authenticator }
}

/** Signs in with an authenticator. Returns the response of the sign-in. */
export async function signIn(authenticator: Authenticator) {
  const page = await (await call('/login')).text()
  const assertion = await authenticator.get(scriptJson(page, 'passkey-get-options'), RP_ID)
  return call('/login', form({ passkey: assertion }))
}
