import { readLimited } from 'pups-core'
import type { Env, Settings } from '../env'
import { readHostMeta } from '../hostmeta'
import { field, HttpError, json, methodNotAllowed, readForm, seeOther } from '../http'
import { isSlot, LIMITS, parseCrop, removeImage, SLOTS, type Slot, storedImage, storeImage } from '../images'
import { escapeHtml as h, actionButton, extLink, jsonScript, page, status } from '../pages'
import { doneMessage, signedIn, type Ctx } from './common'

/**
 * /images: the avatar and the banner. Choosing an image opens the cropper (client/cropper.ts), which sends the cropped
 * image and the original here with `fetch`; "Change crop" opens it again with the stored original.
 */

const MAX_UPLOAD = LIMITS.cropped + LIMITS.original + 64 * 1024

async function imagesPage(c: Ctx, message?: string): Promise<Response> {
  const props = (await readHostMeta(c.env))?.doc.properties ?? {}
  const sections = await Promise.all((Object.keys(SLOTS) as Slot[]).map(async slot => {
    const spec = SLOTS[slot]
    const url = props[spec.property]
    const stored = await storedImage(c.s, c.env, url)
    const shown = typeof url == 'string' && /^https:\/\//.test(url)
    return `<section data-image-slot="${slot}" data-ratio="${spec.ratio}" data-width="${spec.width}" data-height="${spec.height}" data-min-source="${spec.minSource}" data-recommended="${spec.recommended}"${slot == 'avatar' ? ' data-round' : ''}>
<h2>${spec.label}</h2>
<p><small>${slot == 'avatar'
      ? `Square, shown round by many readers. Masthead makes it ${spec.width} × ${spec.height} pixels.`
      : `A wide strip of 5:1 above the profile, with the avatar over its lower left. Masthead makes it ${spec.width} × ${spec.height} pixels.`}</small></p>
${shown ? `<p data-image-current><img src="${h(url as string)}" alt="The current ${spec.label.toLowerCase()}" width="${slot == 'avatar' ? 160 : 500}" height="${slot == 'avatar' ? 160 : 100}"></p>`
      : url ? `<p>The ${spec.label.toLowerCase()} is ${extLink(String(url))}, which isn't an https address readers can load.</p>` : `<p>No ${spec.label.toLowerCase()} yet.</p>`}
${stored?.original ? jsonScript(`${slot}-original`, { url: `/image-original?slot=${slot}`, crop: stored.original.crop }) : ''}
<p><label>Choose an image <input type="file" accept="image/png,image/jpeg,image/webp" data-image-pick></label></p>
${stored?.original ? `<p><button type="button" data-image-recrop>Change the crop</button></p>` : ''}
${url ? actionButton('/images', 'remove', `Remove the ${spec.label.toLowerCase()}`, { slot }) : ''}
<noscript><p>Choosing and cropping an image needs JavaScript.</p></noscript>
</section>`
  }))
  return page(c.s, 'Images', `<h1>Images</h1>
<p>PNG, JPEG or WebP, at most ${LIMITS.original / 1024 / 1024} MB. You choose the part of the image in the next step; Masthead keeps the original, so you can change the crop later.</p>
${status(message)}
${sections.join('\n')}
<dialog data-cropper aria-labelledby="cropper-title">
<h2 id="cropper-title">Crop the image</h2>
<p>Drag the frame to choose the part of the image, and its corners to resize it. With the keyboard: the arrow keys move it, + and − resize it.</p>
<div data-crop-stage></div>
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
  const url = await storeImage(c.s, c.env, { slot, cropped, crop: parseCrop(String(form.get('crop') ?? '')), original: await bytes('original') }, c.member.id)
  return json({ url })
}

export const images = (req: Request, s: Settings, env: Env) => signedIn(req, s, env, 'profile', async c => {
  if (req.method == 'GET' || req.method == 'HEAD') return imagesPage(c, doneMessage(c.url, { saved: 'Saved.', removed: 'Removed.' }))
  if (req.method != 'POST') return methodNotAllowed('GET, POST').response()
  if (req.headers.get('content-type')?.startsWith('multipart/form-data')) return upload(c)
  const form = await readForm(req)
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
