import type { HostMeta } from './hostmeta'

/**
 * The site properties of Site Profiles that the Profile page edits. All are optional strings; an empty field removes
 * the property, so that readers fall back to their own defaults. The images (`avatar`, `banner`) are set by the Images
 * page.
 */

const NS = 'https://bigwide.net/ns/'
export const PROFILE_TYPES = ['person', 'publication', 'organization', 'forum', 'app'] as const

export interface PropertyField {
  key: 'profileType' | 'name' | 'title' | 'summary' | 'themeColor' | 'language'
  uri: string
  label: string
  max: number
  /** Returns an error message for a value that isn't allowed. */
  check?: (v: string) => string | undefined
}

const COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i
/** BCP 47 in practice: a language, optionally script, region and variants. */
export const LANGUAGE = /^[a-z]{2,3}(-[a-z]{4})?(-([a-z]{2}|\d{3}))?(-([a-z\d]{5,8}|\d[a-z\d]{3}))*$/i

export const PROFILE_FIELDS: PropertyField[] = [
  { key: 'profileType', uri: `${NS}profile-type`, label: 'Kind of site', max: 20,
    check: v => (PROFILE_TYPES as readonly string[]).includes(v) ? undefined : 'Choose one of the kinds of site.' },
  { key: 'name', uri: `${NS}name`, label: 'Site owner name', max: 200 },
  { key: 'title', uri: `${NS}title`, label: 'Site title', max: 200 },
  { key: 'summary', uri: `${NS}summary`, label: 'Summary', max: 300 },
  { key: 'themeColor', uri: `${NS}theme-color`, label: 'Theme color', max: 7,
    check: v => COLOR.test(v) ? undefined : 'The theme color must be a hex color like #b0412e.' },
  { key: 'language', uri: `${NS}language`, label: 'Language', max: 35,
    check: v => LANGUAGE.test(v) ? undefined : 'The language must be a language tag like en, de or pt-BR.' },
]

export const AVATAR = `${NS}avatar`
/** How readers show the avatar (Site Profiles, Avatar shape). `rounded` is the default and isn't stored. */
export const AVATAR_SHAPE = `${NS}avatar-shape`
export const AVATAR_SHAPES = ['circle', 'rounded', 'square'] as const
export type AvatarShape = typeof AVATAR_SHAPES[number]
export const isAvatarShape = (v: unknown): v is AvatarShape => (AVATAR_SHAPES as readonly unknown[]).includes(v)

/** The avatar's shape as readers see it: an unknown or missing value is `rounded`. */
export function avatarShape(doc: HostMeta | undefined): AvatarShape {
  const v = doc?.properties?.[AVATAR_SHAPE]?.toLowerCase()
  return isAvatarShape(v) ? v : 'rounded'
}

/** Sets the shape in the properties; the default removes it. */
export function setAvatarShape(props: Record<string, string | null>, shape: AvatarShape) {
  if (shape == 'rounded') delete props[AVATAR_SHAPE]
  else props[AVATAR_SHAPE] = shape
}
export const BANNER = `${NS}banner`

export type ProfileValues = Partial<Record<PropertyField['key'], string>>

/** The current values, as strings ('' for missing ones). */
export function profileValues(doc: HostMeta | undefined): Record<PropertyField['key'], string> {
  return Object.fromEntries(PROFILE_FIELDS.map(f => {
    const v = doc?.properties?.[f.uri]
    return [f.key, typeof v == 'string' ? v : '']
  })) as Record<PropertyField['key'], string>
}

export const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/** Checks the values of the form. Returns the errors, by field; none if all are fine. */
export function checkProfile(values: ProfileValues): Partial<Record<PropertyField['key'], string>> {
  const errors: Partial<Record<PropertyField['key'], string>> = {}
  for (const f of PROFILE_FIELDS) {
    const v = values[f.key]?.trim() ?? ''
    if (!v) continue
    if (v.length > f.max) errors[f.key] = `${f.label} may have at most ${f.max} characters.`
    else if (CONTROL.test(v)) errors[f.key] = `${f.label} must be a single line of text.`
    else {
      const e = f.check?.(v)
      if (e) errors[f.key] = e
    }
  }
  return errors
}

/** Sets the properties in the document; empty values remove them. The values must have been checked. */
export function applyProfile(doc: HostMeta, values: ProfileValues) {
  const props = doc.properties ??= {}
  for (const f of PROFILE_FIELDS) {
    if (!(f.key in values)) continue
    const v = values[f.key]!.trim()
    if (v) props[f.uri] = f.key == 'themeColor' ? v.toLowerCase() : v
    else delete props[f.uri]
  }
  if (!Object.keys(props).length) delete doc.properties
}
