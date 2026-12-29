import { ABOUT, splitAbout } from '../about'
import type { Env, Settings } from '../env'
import { readText } from '../files'
import { readHostMeta } from '../hostmeta'
import { methodNotAllowed } from '../http'
import { linksOf, linkTitle, PROP } from '../links'
import { blogroll, parseOpml } from '../opml'
import { escapeHtml as h, extLink, jsonScript, page, profileHead } from '../pages'
import { profileValues } from '../profile'
import { contactForm, parseVcard } from '../vcard'
import { signedIn } from './common'
import { shownLink } from './sitelinks'
import { CONTACT } from './contact'
import { FOLLOWING } from './blogroll'

/**
 * /preview: the profile as a reader shows it, from the files Masthead stores, so a change shows before anyone fetches
 * it. Feeds that need an identity are marked: pages for visitors leave them out (Site Profiles).
 */

export const preview = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, undefined, async c => {
  if (req.method != 'GET' && req.method != 'HEAD') return methodNotAllowed('GET').response()
  const hm = await readHostMeta(env)
  const p = profileValues(hm?.doc)
  const details = [p.profileType ? '' : 'Person (not set)', p.language, p.themeColor && 'Theme color ' + p.themeColor].filter(Boolean)
  const about = await readText(env, ABOUT)
  const vcf = await readText(env, CONTACT)
  const card = vcf ? contactForm(parseVcard(vcf.text)) : undefined
  const opml = await readText(env, FOLLOWING)
  let roll: ReturnType<typeof blogroll> = []
  try {
    roll = opml ? blogroll(parseOpml(opml.text)) : []
  } catch { /* shown as missing */ }
  const feeds = hm ? linksOf(hm.doc, 'feeds') : []
  const pages = hm ? linksOf(hm.doc, 'pages') : []
  // Site Profiles "Notes for readers": only http(s) links, and perhaps only the first 20.
  const siteLinks = hm ? linksOf(hm.doc, 'links').filter(l => /^https?:\/\//i.test(l.href as string)) : []
  const contactItems = card ? [
    ...card.emails.map(e => `<li><a href="mailto:${h(e.value)}">${h(e.value)}</a></li>`),
    ...card.phones.map(e => `<li>${h(e.value)}</li>`),
    ...card.urls.map(e => `<li>${extLink(e.value)}</li>`),
    ...[card.address.street, [card.address.code, card.address.locality].filter(Boolean).join(' '), card.address.country].some(Boolean)
      ? [`<li>${[card.address.street, [card.address.code, card.address.locality].filter(Boolean).join(' '), card.address.region, card.address.country].filter(Boolean).map(h).join(', ')}</li>`] : [],
  ] : []

  return page(s, 'Preview', `<h1>Preview</h1>
<article aria-label="SocialSpec Profile">
${profileHead(s, hm?.doc)}
<div class="profile-body">
${p.summary ? `<p>${h(p.summary)}</p>` : ''}
${siteLinks.length ? `<ul aria-label="Links">${siteLinks.slice(0, 20).map(l => `<li>${shownLink(l)}</li>`).join('')}</ul>` : ''}
${details.length ? `<small>${details.map(h).join(' · ')}</small>` : ''}
<section>
<h3>Feeds</h3>
${feeds.length ? `<ul>${feeds.map(l => `<li>${extLink(l.href as string, linkTitle(l))}${l.properties?.[PROP.access] ? ` <small>(${h(l.properties[PROP.access]!)}: not shown to visitors)</small>` : ''}</li>`).join('')}</ul>` : '<p>No feeds.</p>'}
</section>
<section>
<h3>Pages</h3>
${pages.length ? `<ul>${pages.map(l => `<li>${extLink(l.href as string, linkTitle(l))}${l.properties?.[PROP.homepage] ? ' <small>(home page)</small>' : ''}${l.properties?.[PROP.hidden] ? ' <small>(hidden)</small>' : ''}</li>`).join('')}</ul>` : '<p>No pages.</p>'}
</section>
<section>
<h3>About</h3>
${about && splitAbout(about.text).markdown ? `${jsonScript('about-markdown', splitAbout(about.text).markdown)}
<div data-markdown-from="about-markdown" data-base="${h(s.siteOrigin)}/.well-known/about.md"><noscript><pre>${h(splitAbout(about.text).markdown)}</pre></noscript></div>` : '<p>No about page.</p>'}
</section>
<section>
<h3>Contact</h3>
${contactItems.length ? `${card!.name ? `<p>${h(card!.name)}${card!.org && card!.org != card!.name ? `, ${h(card!.org)}` : ''}</p>` : ''}<ul>${contactItems.join('')}</ul>` : '<p>No contact data.</p>'}
</section>
<section>
<h3>Blog roll</h3>
${roll.length ? `<ul>${roll.map(e => `<li>${extLink(e.siteUrl ?? e.feedUrl!, e.title)}</li>`).join('')}</ul>` : '<p>The blog roll is empty.</p>'}
</section>
</div>
</article>`, { member: c.member, current: '/preview' })
})
