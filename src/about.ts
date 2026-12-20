/**
 * about.md (AboutSpec): Markdown with an optional front matter block. The Profile page edits only the Markdown; the
 * front matter stays exactly as it is. The same split as socialspec's `splitAbout` and `joinAbout` (lib/socialspec).
 */

export const ABOUT = 'about.md'

const FRONT_MATTER = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/

/** The front matter block, verbatim with its delimiters and a final line break, and the Markdown after it. */
export function splitAbout(text: string): { frontMatter: string; markdown: string } {
  const md = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  const m = FRONT_MATTER.exec(md)
  return { frontMatter: m ? m[0].replace(/\n?$/, '\n') : '', markdown: (m ? md.slice(m[0].length) : md).trim() }
}

/**
 * The file from its parts. Markdown that starts like a front matter block, in a file without one, gets an empty line
 * first, so that it stays Markdown: the Profile page can't make front matter.
 */
export function joinAbout(frontMatter: string, markdown: string): string {
  const md = markdown.trim().replace(/\r\n?/g, '\n')
  const guard = !frontMatter && FRONT_MATTER.test(md) ? '\n' : ''
  return (frontMatter && md ? frontMatter + '\n' : frontMatter) + (md ? guard + md + '\n' : '')
}
