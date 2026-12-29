import { HttpError, randomToken } from 'pups-core'
import type { Env, Settings } from './env'
import { readHostMeta, updateHostMeta } from './hostmeta'
import { imageInfo, type ImageInfo } from './imageinfo'
import { AVATAR, type AvatarShape, BANNER, setAvatarShape } from './profile'

/**
 * The profile images (Site Profiles `avatar` and `banner`). The browser crops them (client/cropper.ts) and sends both
 * the cropped image and the original, with the crop region, so the crop can be changed later. Masthead checks both from
 * their headers, stores them under new names, sets the property, and only then deletes the images it replaces: a
 * reader never sees a property that points to nothing.
 */

export type Slot = 'avatar' | 'banner'

export interface SlotSpec {
  property: string
  label: string
  /** Width / height. */
  ratio: number
  /** The size the browser makes. */
  width: number
  height: number
  /** The smallest cropped image accepted: Site Profiles' minimum. */
  minWidth: number
  /** The narrowest part of an original that may be cut out: a smaller one would be blurred when it is scaled up. */
  minSource: number
  /** Site Profiles' minimum width: the cropper warns when the chosen part is narrower, since it is scaled up. */
  recommended: number
}

export const SLOTS: Record<Slot, SlotSpec> = {
  avatar: { property: AVATAR, label: 'Avatar', ratio: 1, width: 800, height: 800, minWidth: 400, minSource: 400, recommended: 400 },
  banner: { property: BANNER, label: 'Banner', ratio: 5, width: 2500, height: 500, minWidth: 2500, minSource: 800, recommended: 2500 },
}

export const isSlot = (v: string): v is Slot => v == 'avatar' || v == 'banner'

export const LIMITS = { cropped: 5 * 1024 * 1024, original: 20 * 1024 * 1024, side: 12_000 }
/** Allowed deviation from the aspect ratio: rounding of the crop region. */
const RATIO_TOLERANCE = 0.02

export interface CropRegion {
  sx: number
  sy: number
  sw: number
  sh: number
}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }

const bad = (message: string) => new HttpError(400, 'invalid_image', message)
const ratioOk = (w: number, h: number, ratio: number) => Math.abs(w / h / ratio - 1) <= RATIO_TOLERANCE

/** Checks the cropped image: PNG or JPEG, of the slot's aspect ratio, large enough. Throws HttpError 400. */
export function checkCropped(spec: SlotSpec, bytes: Uint8Array): ImageInfo {
  if (bytes.length > LIMITS.cropped) throw bad(`The cropped image may have at most ${LIMITS.cropped / 1024 / 1024} MB.`)
  const info = imageInfo(bytes)
  if (!info || info.type == 'image/webp') throw bad('The cropped image must be a PNG or a JPEG.')
  if (!ratioOk(info.width, info.height, spec.ratio)) throw bad(`The ${spec.label.toLowerCase()} must be ${spec.ratio == 1 ? 'square' : `${spec.ratio}:1`}.`)
  if (info.width < spec.minWidth) throw bad(`The ${spec.label.toLowerCase()} must be at least ${spec.minWidth} × ${spec.minWidth / spec.ratio} pixels.`)
  if (info.width > LIMITS.side) throw bad('The cropped image is too large.')
  return info
}

/** Checks an original and the crop region in it. Throws HttpError 400. */
export function checkOriginal(spec: SlotSpec, bytes: Uint8Array, crop: CropRegion): ImageInfo {
  if (bytes.length > LIMITS.original) throw bad(`The image may have at most ${LIMITS.original / 1024 / 1024} MB.`)
  const info = imageInfo(bytes)
  if (!info) throw bad('The image must be a PNG, a JPEG or a WebP.')
  if (info.width > LIMITS.side || info.height > LIMITS.side) throw bad(`The image may have at most ${LIMITS.side} pixels on each side.`)
  checkCrop(spec, info, crop)
  return info
}

export function checkCrop(spec: SlotSpec, size: { width: number; height: number }, crop: CropRegion) {
  const { sx, sy, sw, sh } = crop
  if (![sx, sy, sw, sh].every(Number.isFinite) || sx < 0 || sy < 0 || sw <= 0 || sh <= 0 || sx + sw > size.width + 1 || sy + sh > size.height + 1)
    throw bad('The crop region is outside the image.')
  if (!ratioOk(sw, sh, spec.ratio)) throw bad('The crop region has the wrong aspect ratio.')
  if (sw < spec.minSource - 1)
    throw bad(`The chosen part of the image is ${Math.round(sw)} pixels wide; the ${spec.label.toLowerCase()} needs at least ${spec.minSource}, or it looks blurred. Choose a larger part, or a larger image.`)
}

/** Parses the crop region from the form. Throws HttpError 400. */
export function parseCrop(json: string): CropRegion {
  try {
    const c = JSON.parse(json)
    const region = { sx: Number(c.sx), sy: Number(c.sy), sw: Number(c.sw), sh: Number(c.sh) }
    if (Object.values(region).every(Number.isFinite)) return region
  } catch { /* below */ }
  throw bad('The crop region is missing.')
}

/** The R2 key of an image URL that Masthead serves; undefined for a URL elsewhere (e.g. one imported with host-meta.json). */
export function storedKey(s: Settings, url: unknown): string | undefined {
  const prefix = `${s.mastheadOrigin}/images/`
  if (typeof url != 'string' || !url.startsWith(prefix)) return
  const name = url.slice(prefix.length)
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) ? `images/${name}` : undefined
}

export interface StoredImage {
  key: string
  url: string
  /** The original it was cut from, and where. Undefined for an image without one. */
  original?: { key: string; crop: CropRegion }
}

/** What R2 knows about the image a property points to. */
export async function storedImage(s: Settings, env: Env, url: unknown): Promise<StoredImage | undefined> {
  const key = storedKey(s, url)
  const obj = key && await env.FILES.head(key)
  if (!obj) return
  const m = obj.customMetadata ?? {}
  let crop: CropRegion | undefined
  try {
    crop = m.crop ? parseCrop(m.crop) : undefined
  } catch { /* no crop */ }
  return { key, url: url as string, original: m.original && crop ? { key: m.original, crop } : undefined }
}

export interface Upload {
  slot: Slot
  cropped: Uint8Array
  crop: CropRegion
  /** A new original; without it, the crop is changed and the current original stays. */
  original?: Uint8Array
  /** For the avatar: the shape chosen with it, set in the same change of host-meta.json. */
  shape?: AvatarShape
}

/**
 * Stores an image and sets the property. The old image, and its original if it is replaced, are deleted after the
 * property changed. Returns the new image's URL. Throws HttpError 400 for an image that isn't accepted.
 */
export async function storeImage(s: Settings, env: Env, u: Upload, by: string): Promise<string> {
  const spec = SLOTS[u.slot]
  const cropped = checkCropped(spec, u.cropped)
  // The current image, as the page saw it, for a new crop of its original.
  const current = await storedImage(s, env, (await readHostMeta(env))?.doc.properties?.[spec.property])
  let originalKey: string
  const written: string[] = []
  if (u.original) {
    const info = checkOriginal(spec, u.original, u.crop)
    originalKey = `originals/${u.slot}-${randomToken(9)}.${EXT[info.type]}`
    await env.FILES.put(originalKey, u.original, { httpMetadata: { contentType: info.type }, customMetadata: { by } })
    written.push(originalKey)
  } else {
    if (!current?.original) throw bad('There is no original to crop again. Choose the image again.')
    // The header is at the start; metadata in front of a JPEG frame can take some room.
    const obj = await env.FILES.get(current.original.key, { range: { offset: 0, length: 256 * 1024 } })
    const info = obj && imageInfo(new Uint8Array(await obj.arrayBuffer()))
    if (!info) throw bad('The original is gone. Choose the image again.')
    checkCrop(spec, info, u.crop)
    originalKey = current.original.key
  }

  const name = `${u.slot}-${randomToken(9)}.${EXT[cropped.type]}`
  await env.FILES.put(`images/${name}`, u.cropped, {
    httpMetadata: { contentType: cropped.type }, customMetadata: { by, original: originalKey, crop: JSON.stringify(u.crop) },
  })
  written.push(`images/${name}`)
  const url = `${s.mastheadOrigin}/images/${name}`

  let replaced: unknown
  try {
    await updateHostMeta(env, doc => {
      const props = doc.properties ??= {}
      replaced = props[spec.property]
      props[spec.property] = url
      if (u.slot == 'avatar' && u.shape) setAvatarShape(props, u.shape)
    }, by)
  } catch (e) {
    await env.FILES.delete(written)
    throw e
  }
  await deleteImage(s, env, replaced, originalKey)
  return url
}

/** Deletes an image Masthead serves, and its original unless it is `keepOriginal`. */
async function deleteImage(s: Settings, env: Env, url: unknown, keepOriginal?: string) {
  const old = await storedImage(s, env, url)
  if (!old) return
  await env.FILES.delete([old.key, ...old.original && old.original.key != keepOriginal ? [old.original.key] : []])
}

/** Removes the property, then the image and its original. */
export async function removeImage(s: Settings, env: Env, slot: Slot, by: string) {
  let replaced: unknown
  await updateHostMeta(env, doc => {
    replaced = doc.properties?.[SLOTS[slot].property]
    if (!doc.properties) return
    delete doc.properties[SLOTS[slot].property]
    if (!Object.keys(doc.properties).length) delete doc.properties
  }, by)
  await deleteImage(s, env, replaced)
}
