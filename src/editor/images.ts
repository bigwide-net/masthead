import { readLimited } from 'pups-core'
import type { Env, Settings } from '../env'
import { readHostMeta, updateHostMeta } from '../hostmeta'
import { field, HttpError, json, methodNotAllowed, readForm, seeOther } from '../http'
import { isSlot, LIMITS, parseCrop, removeImage, SLOTS, type Slot, storedImage, storeImage } from '../images'
import { escapeHtml as h, actionButton, extLink, jsonScript, page, status } from '../pages'
import { AVATAR_SHAPES, avatarShape, type AvatarShape, isAvatarShape, setAvatarShape } from '../profile'
import { doneMessage, signedIn, type Ctx } from './common'

/**
 * /images: the avatar and the banner. Choosing an image opens the cropper (client/cropper.ts), which sends the cropped
 * image and the original here with `fetch`; "Change crop" opens it again with the stored original. The avatar's shape
 * (Site Profiles) is chosen next to it: the cropper's frame and the previews follow the choice, and the cropper sends
 * it with a new image; "Save the shape" changes it alone.
 */

const SHAPE_TEXT: Record<AvatarShape, string> = {
  circle: 'Circle: cut to a circle, e.g. for a photo of a person',
  rounded: 'Rounded: a square with rounded corners (the default)',
  square: 'As it is: square, without rounding, e.g. for a logo with a transparent background',
}

const shapeForm = (shape: AvatarShape) => `<form method="post" action="/images">
<input type="hidden" name="action" value="shape">
<fieldset>
<legend>Shape</legend>
<p><small>How readers show the avatar. With a circle or rounded corners, keep what matters away from the corners.</small></p>
${AVATAR_SHAPES.map(v => `<p><label><input type="radio" name="shape" value="${v}"${v == shape ? ' checked' : ''}> ${SHAPE_TEXT[v]}</label></p>`).join('\n')}
<p><button>Save the shape</button></p>
</fieldset>
</form>`

const MAX_UPLOAD = LIMITS.cropped + LIMITS.original + 64 * 1024

async function imagesPage(c: Ctx, message?: string): Promise<Response> {
  const doc = (await readHostMeta(c.env))?.doc
  const props = doc?.properties ?? {}
  const sections = await Promise.all((Object.keys(SLOTS) as Slot[]).map(async slot => {
    const spec = SLOTS[slot]
    const url = props[spec.property]
    const stored = await storedImage(c.s, c.env, url)
    const shown = typeof url == 'string' && /^https:\/\//.test(url)
    return `<section data-image-slot="${slot}" data-ratio="${spec.ratio}" data-width="${spec.width}" data-height="${spec.height}" data-min-source="${spec.minSource}" data-recommended="${spec.recommended}">
<h2>${spec.label}</h2>
<p><small>${slot == 'avatar'
      ? `Square. Masthead makes it ${spec.width} × ${spec.height} pixels; readers show it in the shape you choose below.`
      : `A wide strip of 5:1 above the profile, with the avatar over its lower left. Masthead makes it ${spec.width} × ${spec.height} pixels.`}</small></p>
${shown ? `<p data-image-current><img src="${h(url as string)}" alt="The current ${spec.label.toLowerCase()}" width="${slot == 'avatar' ? 160 : 500}" height="${slot == 'avatar' ? 160 : 100}"></p>`
      : url ? `<p>The ${spec.label.toLowerCase()} is ${extLink(String(url))}, which isn't an https address readers can load.</p>` : `<p>No ${spec.label.toLowerCase()} yet.</p>`}
${stored?.original ? jsonScript(`${slot}-original`, { url: `/image-original?slot=${slot}`, crop: stored.original.crop }) : ''}
<p><label>Choose an image <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml,.svg" data-image-pick></label></p>
${stored?.original ? `<p><button type="button" data-image-recrop>Change the crop</button></p>` : ''}
${url ? actionButton('/images', 'remove', `Remove the ${spec.label.toLowerCase()}`, { slot }) : ''}
${slot == 'avatar' ? shapeForm(avatarShape(doc)) : ''}
<noscript><p>Choosing and cropping an image needs JavaScript.</p></noscript>
</section>`
  }))
  return page(c.s, 'Images', `<h1>Images</h1>
<p>PNG, JPEG, WebP or SVG, at most ${LIMITS.original / 1024 / 1024} MB. Transparent parts stay transparent; Masthead turns an SVG into a PNG. You choose the part of the image in the next step; Masthead keeps the original, so you can change the crop later.</p>
${status(message)}
${sections.join('\n')}
<dialog data-cropper aria-labelledby="cropper-title">
<h2 id="cropper-title">Crop the image</h2>
<p>Drag the frame to choose the part of the image, and its corners to resize it. With the keyboard: the arrow keys move it, + and − resize it.</p>
<div data-crop-stage></div>
<p><label>Transparent border <input type="range" min="0" max="50" step="1" value="0" data-crop-padding> <output data-crop-padding-value>0%</output></label><br><small>Adds space around the image, e.g. so that a square logo fits into a round avatar (about 21%).</small></p>
<p data-crop-note role="status" hidden></p>
<p data-crop-error role="alert" hidden></p>
<p><button type="button" data-crop-cancel>Cancel</button> <button type="button" data-crop-confirm>Use the image</button></p>
</dialog>`, { member: c.member, current: '/images' })
}

/** The upload from the cropper: multipart, answered with JSON. */
async function upload(c: Ctx): Promise<Response> {
  if (Number(c.req.headers.get('content-length')) > MAX_UPLOAD) throw new HttpError(413, 'too_large', 'The image is too large.')
  const body = await readLimited(c.req.body, MAX_UPLOAD)
  if (!body) throw new HttpError(413, 'too_large', 'The image is too large.')
  const form = await new Response(body, { headers: { 'content-type': c.req.headers.get('content-type') ?? '' } }).formData()
    .catch(() => { throw new HttpError(400, 'invalid_request', 'The upload could not be read.') })
  const slot = String(form.get('slot') ?? '')
  if (!isSlot(slot)) throw new HttpError(400, 'invalid_request', 'Avatar or banner?')
  const bytes = async (name: string) => {
    const f = form.get(name)
    return f && typeof f != 'string' ? new Uint8Array(await f.arrayBuffer()) : undefined
  }
  const cropped = await bytes('cropped')
  if (!cropped) throw new HttpError(400, 'invalid_request', 'The cropped image is missing.')
  const shape = form.get('shape')
  const url = await storeImage(c.s, c.env, {
    slot, cropped, crop: parseCrop(String(form.get('crop') ?? '')), original: await bytes('original'), shape: isAvatarShape(shape) ? shape : undefined,
  }, c.member.id)
  return json({ url })
}

export const images = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'profile', async c => {
  if (req.method == 'GET' || req.method == 'HEAD') return imagesPage(c, doneMessage(c.url, { saved: 'Saved.', removed: 'Removed.', shape: 'The shape is saved.' }))
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  if (req.headers.get('content-type')?.startsWith('multipart/form-data')) return upload(c)
  const form = await readForm(req)
  if (field(form, 'action') == 'shape') {
    const shape = field(form, 'shape')
    if (!isAvatarShape(shape)) throw new HttpError(400, 'invalid_request', 'Choose one of the shapes.')
    await updateHostMeta(env, doc => setAvatarShape(doc.properties ??= {}, shape), c.member.id)
    return seeOther('/images?done=shape')
  }
  const slot = field(form, 'slot')
  if (field(form, 'action') != 'remove' || !isSlot(slot)) throw new HttpError(400, 'invalid_request', 'Unknown action')
  await removeImage(s, env, slot, c.member.id)
  return seeOther('/images?done=removed')
})

/** /image-original?slot=…: the original of the current image, for "Change the crop". Members only. */
export const imageOriginal = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'profile', async c => {
  if (req.method != 'GET') return methodNotAllowed('GET').response()
  const slot = c.url.searchParams.get('slot') ?? ''
  const stored = isSlot(slot) ? await storedImage(s, env, (await readHostMeta(env))?.doc.properties?.[SLOTS[slot].property]) : undefined
  const obj = stored?.original && await env.FILES.get(stored.original.key)
  if (!obj) throw new HttpError(404, 'not_found', 'There is no original')
  return new Response(obj.body, {
    headers: { 'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
  })
})
