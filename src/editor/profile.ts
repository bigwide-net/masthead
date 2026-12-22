import { ABOUT, joinAbout, splitAbout } from '../about'
import type { Env, Settings } from '../env'
import { Conflict, readText, writeFile } from '../files'
import { readHostMeta, updateHostMeta } from '../hostmeta'
import { field, methodNotAllowed, readForm, seeOther } from '../http'
import { escapeHtml as h, alert, page, select, status } from '../pages'
import { checkProfile, applyProfile, PROFILE_FIELDS, PROFILE_TYPES, profileValues, type ProfileValues } from '../profile'
import { doneMessage, signedIn, type Ctx } from './common'

/**
 * /profile: the site properties of host-meta.json and the text of about.md. The properties are changed field by field:
 * only what the member changed is written, so two people editing different fields don't overwrite each other. about.md
 * is written whole, if it is still the version the page showed.
 */

type Values = Record<(typeof PROFILE_FIELDS)[number]['key'], string>

interface FormState {
  values: Values
  /** The values the page showed, to find what the member changed. */
  shown: Values
  about: string
  aboutEtag: string
  errors?: Partial<Values>
  message?: string
  conflict?: string
}

const HINTS: Partial<Record<keyof Values, string>> = {
  name: 'Who is behind the site: a person or an organization, e.g. Jane Doe or Acme Inc.',
  title: "The site's own name, if it isn't the owner's, e.g. Jane's Notes or The Acme Daily. Readers show it as the profile's name. Leave it empty if the site goes by its owner's name.",
  summary: 'One line about the site, e.g. Notes on gardening and slow travel.',
  themeColor: 'A hex color like #b0412e, for readers that color the profile.',
  language: 'The main language of the site, e.g. en, de or pt-BR.',
}

/** Examples of name, title and summary, by kind of site. */
const EXAMPLES: [kind: string, name: string, title: string, summary: string][] = [
  ['A personal blog', 'Jane Doe', "Jane's Notes", 'Notes on gardening and slow travel.'],
  ['A person, no separate title', 'Jane Doe', '', 'Gardener and travel writer in Lisbon.'],
  ['A newspaper', 'Acme Media', 'The Acme Daily', 'News from the Acme valley, every morning.'],
  ["A company's website", 'Acme Inc.', '', 'We make garden tools that last.'],
  ["A club's forum", "Acme Hikers' Club", 'Acme Hiking Forum', 'Trails, tours and gear for hikers in the Acme valley.'],
]

const examples = `<details>
<summary>Name, title or summary?</summary>
<p>The <strong>name</strong> says who is behind the site, the <strong>title</strong> what the site itself is called. Readers show the title as the profile's name, and fall back to the name, then to the domain. A tagline or a description is neither: it goes into the <strong>summary</strong>.</p>
<table>
<thead><tr><th>Site</th><th>Name</th><th>Title</th><th>Summary</th></tr></thead>
<tbody>
${EXAMPLES.map(([kind, name, title, summary]) => `<tr><td>${h(kind)}</td><td>${h(name)}</td><td>${title ? h(title) : '<small>(empty)</small>'}</td><td>${h(summary)}</td></tr>`).join('\n')}
</tbody>
</table>
</details>`

function profilePage(c: Ctx, f: FormState): Response {
  const input = (key: keyof Values) => {
    const def = PROFILE_FIELDS.find(p => p.key == key)!
    const err = f.errors?.[key]
    const control = key == 'profileType'
      ? select(key, f.values[key], [['', 'Not set (readers assume a person)'], ...PROFILE_TYPES.map(t => [t, t[0]!.toUpperCase() + t.slice(1)] as [string, string])])
      : key == 'summary'
        ? `<textarea name="${key}" rows="2" maxlength="${def.max}">${h(f.values[key])}</textarea>`
        : `<input name="${key}" value="${h(f.values[key])}" maxlength="${def.max}"${key == 'themeColor' ? ' placeholder="#b0412e"' : key == 'language' ? ' placeholder="en"' : ''}>`
    return `<p><label>${h(def.label)} ${control}</label>${HINTS[key] ? `<br><small>${h(HINTS[key])}</small>` : ''}${err ? `<br><strong role="alert">${h(err)}</strong>` : ''}</p>
<input type="hidden" name="shown_${key}" value="${h(f.shown[key])}">`
  }
  return page(c.s, 'Profile', `<h1>Profile</h1>
${status(f.message)}
${f.errors && Object.keys(f.errors).length ? alert('Some values are not right. Nothing was saved.') : ''}
${alert(f.conflict)}
<form method="post" action="/profile">
<fieldset>
<legend>Site properties (host-meta.json)</legend>
${examples}
${PROFILE_FIELDS.map(p => input(p.key)).join('\n')}
<p><small>The avatar and the banner are set on the <a href="/images">Images</a> page. Empty fields are removed, so readers use their defaults.</small></p>
</fieldset>
<fieldset>
<legend>About page (about.md)</legend>
<input type="hidden" name="about_etag" value="${h(f.aboutEtag)}">
<p><label>Markdown <textarea name="about" rows="16" data-markdown-preview="about-preview">${h(f.about)}</textarea></label></p>
<p><small>Front matter at the top of the file stays as it is. Relative links resolve against ${h(c.s.siteOrigin)}/.well-known/.</small></p>
<section aria-label="Preview of the about page">
<h2>Preview</h2>
<div id="about-preview" data-base="${h(c.s.siteOrigin)}/.well-known/about.md"><noscript><p>The preview needs JavaScript.</p></noscript></div>
</section>
</fieldset>
<p><button>Save</button></p>
</form>`, { member: c.member, current: '/profile', status: f.errors || f.conflict ? 409 : 200 })
}

async function current(env: Env) {
  const hm = await readHostMeta(env)
  const about = await readText(env, ABOUT)
  return { values: profileValues(hm?.doc), about: about ? splitAbout(about.text).markdown : '', aboutEtag: about?.etag ?? '' }
}

export const profile = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'profile', async c => {
  if (req.method == 'GET' || req.method == 'HEAD') {
    const cur = await current(env)
    return profilePage(c, { ...cur, shown: cur.values, message: doneMessage(c.url, { saved: 'Saved.', unchanged: 'Nothing changed.' }) })
  }
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  const form = await readForm(req)
  const values = Object.fromEntries(PROFILE_FIELDS.map(p => [p.key, field(form, p.key)])) as Values
  const shown = Object.fromEntries(PROFILE_FIELDS.map(p => [p.key, field(form, `shown_${p.key}`)])) as Values
  const about = String(form.get('about') ?? '')
  const aboutEtag = field(form, 'about_etag')
  const errors = checkProfile(values)
  if (Object.keys(errors).length) return profilePage(c, { values, shown, about, aboutEtag, errors })

  const changed: ProfileValues = {}
  for (const p of PROFILE_FIELDS) if (values[p.key] != shown[p.key]) changed[p.key] = values[p.key]
  let saved = false
  if (Object.keys(changed).length) {
    await updateHostMeta(env, doc => applyProfile(doc, changed), c.member.id)
    saved = true
  }

  const stored = await readText(env, ABOUT)
  const old = stored ? splitAbout(stored.text) : { frontMatter: '', markdown: '' }
  if (old.markdown != about.replace(/\r\n?/g, '\n').trim()) {
    try {
      if ((stored?.etag ?? '') != aboutEtag) throw new Conflict()
      await writeFile(env, ABOUT, joinAbout(old.frontMatter, about), { etag: stored?.etag ?? null, by: c.member.id })
      saved = true
    } catch (e) {
      if (!(e instanceof Conflict)) throw e
      const cur = await current(env)
      return profilePage(c, {
        values: cur.values, shown: cur.values, about, aboutEtag: cur.aboutEtag,
        conflict: `${saved ? 'The site properties were saved, but about' : 'About'}.md was changed by someone else in the meantime, so your text wasn't saved. It is below; the current text is at ${s.siteOrigin}/.well-known/about.md. Merge them and save again.`,
      })
    }
  }
  return seeOther(saved ? '/profile?done=saved' : '/profile?done=unchanged')
})
