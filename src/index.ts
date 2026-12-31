import { HttpError, json } from 'pups-core'
import { ConfigError, type Env, type Settings, settings, site } from './env'
import { importFiles, login, logout, overview, recover, setup } from './editor'
import { account, confirmOptionsRoute } from './editor/account'
import { backup } from './editor/backup'
import { blogroll } from './editor/blogroll'
import { contact } from './editor/contact'
import { history, historyVersion } from './editor/history'
import { feeds, pages } from './editor/links'
import { confirmEmail, mentionEndpoint, mentions } from './editor/mentions'
import { invite, people } from './editor/people'
import { preview } from './editor/preview'
import { imageOriginal, images } from './editor/images'
import { profile } from './editor/profile'
import { siteLinks } from './editor/sitelinks'
import { image, SITE_FILES, siteFile } from './files'
import { probeFeed } from './relay'
import { errorPage } from './pages'

export { Site } from './site'

const HSTS = 'max-age=31536000'

/**
 * Two hosts: on the website's domain, Masthead answers only for the four files its routes cover, and passes anything
 * else on to the origin; the Masthead host has the editor and the images.
 */
async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url)
  const host = url.host.toLowerCase()
  let s: Settings
  try {
    s = settings(env)
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    return new Response(`Masthead is not configured: ${e.message}`, { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }

  if (host == s.siteHost) {
    const key = SITE_FILES[url.pathname]
    // Routes broader than the four files reach the origin unchanged.
    return key ? siteFile(req, key, env) : fetch(req)
  }
  if (host != s.mastheadHost) return errorPage(s, 'Unknown host', `This Masthead answers for ${s.mastheadHost}.`, 404)
  if (url.protocol != 'https:' && !s.allowHttp) {
    if (req.method == 'GET' || req.method == 'HEAD') return Response.redirect(`https://${url.host}${url.pathname}${url.search}`, 301)
    return json({ error: 'https_required', message: 'Masthead works only over HTTPS' }, 403)
  }

  const img = /^\/images\/([^/]+)$/.exec(url.pathname)
  if (img) return image(req, img[1], env)
  const probe = /^\/probe\/([\w-]{16,64})$/.exec(url.pathname)
  if (probe) return await site(env).isProbe(probe[1]!) ? probeFeed(s) : errorPage(s, 'Not found', 'This probe has expired.', 404)
  switch (url.pathname) {
    case '/': return overview(req, s, env)
    case '/setup': return setup(req, s, env)
    case '/recover': return recover(req, s, env)
    case '/login': return login(req, s, env)
    case '/logout': return logout(req, s, env)
    case '/import': return importFiles(req, s, env)
    case '/profile': return profile(req, s, env)
    case '/contact': return contact(req, s, env)
    case '/feeds': return feeds(req, s, env)
    case '/pages': return pages(req, s, env)
    case '/links': return siteLinks(req, s, env)
    case '/images': return images(req, s, env)
    case '/image-original': return imageOriginal(req, s, env)
    case '/blogroll': return blogroll(req, s, env)
    case '/mention': return mentionEndpoint(req, s, env)
    case '/mentions': return mentions(req, s, env)
    case '/confirm-email': return confirmEmail(req, s, env)
    case '/people': return people(req, s, env)
    case '/invite': return invite(req, s, env)
    case '/account': return account(req, s, env)
    case '/confirm-options': return confirmOptionsRoute(req, s, env)
    case '/backup': return backup(req, s, env)
    case '/history': return history(req, s, env)
    case '/history/version': return historyVersion(req, s, env)
    case '/preview': return preview(req, s, env)
    // /assets/* (stylesheet and script) are static assets from public/.
  }
  return errorPage(s, 'Not found', 'This page does not exist.', 404)
}

export default {
  async fetch(req, env): Promise<Response> {
    let res: Response
    try {
      res = await route(req, env)
    } catch (e) {
      if (e instanceof HttpError) res = e.response()
      else {
        console.error(e)
        res = json({ error: 'server_error', message: 'Internal server error' }, 500)
      }
    }
    // Only on the Masthead host: responses on the website's domain, the origin's above all, stay as they are.
    const url = new URL(req.url)
    if (url.protocol == 'https:' && url.host.toLowerCase() == env.MASTHEAD_HOST?.trim().toLowerCase() && !res.headers.has('strict-transport-security')) {
      res = new Response(res.body, res)
      res.headers.set('Strict-Transport-Security', HSTS)
    }
    return res
  },
} satisfies ExportedHandler<Env>
