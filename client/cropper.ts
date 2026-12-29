// The image cropper of the Images page, without a framework, following Downread's ImageCropDialog: the image with a
// frame of the target's aspect ratio, at first the largest centered one. Dragging the frame moves it, dragging a corner
// resizes it (pointer events, so touch works too); the arrow keys move it (with Shift in bigger steps), + and −
// resize it. The cropped image is drawn on a canvas and sent with the original and the crop region.
//
// An SVG is drawn into a transparent PNG first, large enough for the target, and that PNG is the original: Masthead
// never stores or serves SVG. Transparency stays: PNG and WebP originals are cropped into PNGs.
//
// The range `data-crop-padding` adds a transparent border around the image (e.g. so a square logo fits the round
// avatar). The cropper shows a canvas preview, redrawn as the range moves; on "Use the image", the image is drawn into
// a larger transparent PNG at full size, which is then the new original.
//
// The page has a `<section data-image-slot>` per image (data-ratio, data-width, data-height, data-min-source,
// and for the avatar its shape radios `name=shape`), with a file input `data-image-pick`, and, if Masthead has the original, a `data-image-recrop` button and
// the JSON script `#<slot>-original` ({url, crop}). The dialog is `<dialog data-cropper>`.

import { centerCrop, croppedImageType, type CropAnchor, type CropRegion, type ImageSize, moveCrop, paddedSize, rasterSize, resizeCrop, svgRatio } from './crop-math'

/** Which corner a handle is, and the corner that stays when it's dragged. */
const HANDLES: [CropAnchor, CropAnchor][] = [['nw', 'se'], ['ne', 'sw'], ['sw', 'ne'], ['se', 'nw']]

type Drag = { kind: 'move' } | { kind: 'resize'; handle: CropAnchor; anchor: CropAnchor }

interface Target {
  slot: string
  ratio: number
  size: ImageSize
  minSource: number
  recommended: number
  /** The avatar's shape, as chosen on the page when the cropper opens; undefined for the banner. */
  shape: () => string | undefined
}

const checkedShape = (section: Element | null) => section?.querySelector<HTMLInputElement>('input[name=shape]:checked')?.value

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('This file isn\'t an image the browser can read.'))
    image.src = url
  })
}

const SVG_NS = 'http://www.w3.org/2000/svg'
/** The largest original Masthead takes (LIMITS.original in src/images.ts). */
const MAX_ORIGINAL = 20 * 1024 * 1024

const isSvg = (file: Blob) => file.type == 'image/svg+xml' || file instanceof File && /\.svgz?$/i.test(file.name)

const pngOf = (canvas: HTMLCanvasElement) => new Promise<Blob>((resolve, reject) =>
  canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('The image couldn\'t be drawn.')), 'image/png'))

/** The SVG `blob` drawn into a transparent PNG, so that the largest part of the target's shape is twice its width. */
async function rasterizeSvg(blob: Blob, target: Target): Promise<Blob> {
  let text = await blob.text()
  // SVG copied out of HTML often lacks its namespace, which a standalone file needs.
  if (!text.includes(SVG_NS)) text = text.replace(/<svg\b/, `<svg xmlns="${SVG_NS}"`)
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml')
  const svg = doc.documentElement
  if (doc.querySelector('parsererror') || svg.namespaceURI != SVG_NS || svg.localName != 'svg') throw new Error('This file isn\'t an SVG the browser can read.')
  const w = svg.getAttribute('width'), h = svg.getAttribute('height')
  const aspect = svgRatio(w, h, svg.getAttribute('viewBox'))
  if (!aspect) throw new Error('This SVG has no size of its own: give it a viewBox, or a width and a height.')
  // Without a viewBox, a larger width and height would only show more of the canvas: the viewBox makes it scale.
  if (!svg.hasAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${parseFloat(w!)} ${parseFloat(h!)}`)
  const size = rasterSize(aspect, target.ratio, 2 * target.size.width)
  svg.setAttribute('width', String(size.width))
  svg.setAttribute('height', String(size.height))
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml' }))
  try {
    const image = await loadImage(url)
    const canvas = document.createElement('canvas')
    canvas.width = size.width
    canvas.height = size.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('The SVG can\'t be drawn in this browser.')
    context.drawImage(image, 0, 0, size.width, size.height)
    const png = await pngOf(canvas)
    if (png.size > MAX_ORIGINAL) throw new Error('This SVG makes too large an image. Simplify it, or export it as a PNG.')
    return png
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** The longest side of the preview the cropper shows: enough for a wide screen at twice the pixel density. */
const PREVIEW_SIDE = 2048

/** Draws `image` with a transparent border of `fraction` of its longer side on each side into `canvas`, at most
 *  `maxSide` pixels on its longer side (the preview), else at full size. Returns the full size, which crop regions use. */
function drawPadded(canvas: HTMLCanvasElement, image: HTMLImageElement, fraction: number, maxSide = Infinity): ImageSize {
  const p = paddedSize(image.naturalWidth, image.naturalHeight, fraction)
  const k = Math.min(1, maxSide / Math.max(p.width, p.height))
  canvas.width = Math.round(p.width * k)
  canvas.height = Math.round(p.height * k)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('The image can\'t be drawn in this browser.')
  context.imageSmoothingQuality = 'high'
  context.drawImage(image, p.x * k, p.y * k, image.naturalWidth * p.scale * k, image.naturalHeight * p.scale * k)
  return { width: p.width, height: p.height }
}

/** The part `region` of the image, scaled to `size` (from Downread's croppedImages). */
async function croppedImage(image: CanvasImageSource, sourceType: string, size: ImageSize, region: CropRegion): Promise<Blob> {
  const canvas = document.createElement('canvas')
  canvas.width = size.width
  canvas.height = size.height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('The image can\'t be scaled in this browser.')
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(image, region.sx, region.sy, region.sw, region.sh, 0, 0, size.width, size.height)
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('The image couldn\'t be scaled.')), croppedImageType(sourceType, size), 0.9))
}

const el = (name: string, attrs: Record<string, string> = {}) => {
  const e = document.createElement(name)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v)
  return e
}

/** Opens the cropper for `blob`. `original`: the blob is to be sent as the new original (not for a new crop). */
async function crop(dialog: HTMLDialogElement, target: Target, blob: Blob, start: CropRegion | undefined, original: boolean) {
  const stage = dialog.querySelector<HTMLElement>('[data-crop-stage]')!
  const error = dialog.querySelector<HTMLElement>('[data-crop-error]')!
  const confirm = dialog.querySelector<HTMLButtonElement>('[data-crop-confirm]')!
  const note = dialog.querySelector<HTMLElement>('[data-crop-note]')!
  const showError = (message?: string) => {
    error.hidden = !message
    error.textContent = message ?? ''
  }
  showError()
  stage.replaceChildren()
  if (isSvg(blob)) try {
    blob = await rasterizeSvg(blob, target)
  } catch (e) {
    return alert((e as Error).message)
  }
  const url = URL.createObjectURL(blob)
  let source: HTMLImageElement
  try {
    source = await loadImage(url)
  } catch (e) {
    URL.revokeObjectURL(url)
    return alert((e as Error).message)
  }
  const { naturalWidth: width0, naturalHeight: height0 } = source
  if (!width0 || !height0) return alert('This image has no size of its own. Choose a PNG, JPEG, WebP or SVG.')
  if (Math.min(width0, height0 * target.ratio) < target.minSource)
    return alert(`This image is too small: the ${target.slot} needs a part at least ${target.minSource} pixels wide.`)

  // The image as shown: a preview, redrawn with the border while the range moves. Crop regions are in the pixels of
  // the full-size image, `width` × `height`.
  const view = el('canvas', { 'data-crop-image': '' }) as HTMLCanvasElement
  let fraction = 0
  let { width, height } = drawPadded(view, source, fraction, PREVIEW_SIDE)
  const box = el('div', { 'data-crop-box': '', tabindex: '0', role: 'group', 'aria-label': 'Image section: arrow keys move it, + and − resize it' })
  const shape = target.shape()
  if (shape) box.setAttribute('data-shape', shape)
  // The banner shows the avatar where readers put it.
  const avatar = target.slot == 'banner' && document.querySelector<HTMLImageElement>('[data-image-slot=avatar] [data-image-current] img')
  if (avatar) box.append(el('img', { src: avatar.src, alt: '', 'data-crop-avatar': '', 'data-shape': checkedShape(avatar.closest('[data-image-slot]')) ?? 'rounded' }))
  for (const [handle, anchor] of HANDLES) {
    const span = el('span', { 'data-crop-handle': handle })
    span.addEventListener('pointerdown', e => pointerDown(e, { kind: 'resize', handle, anchor }))
    box.append(span)
  }
  stage.append(view, box)

  let region = start ?? centerCrop(width, height, target.ratio)
  let scale = 1
  const draw = () => {
    scale = view.clientWidth / width || 1
    Object.assign(box.style, { left: `${region.sx * scale}px`, top: `${region.sy * scale}px`, width: `${region.sw * scale}px`, height: `${region.sh * scale}px` })
    // Below Site Profiles' minimum the part is scaled up: allowed, but it looks softer.
    note.hidden = region.sw >= target.recommended - 1
    note.textContent = note.hidden ? '' : `The chosen part is ${Math.round(region.sw)} pixels wide and will be scaled up to ${target.size.width}; readers expect at least ${target.recommended}, so it may look soft.`
  }
  const observer = new ResizeObserver(draw)
  observer.observe(view)

  const padding = dialog.querySelector<HTMLInputElement>('[data-crop-padding]')
  const paddingValue = dialog.querySelector<HTMLOutputElement>('[data-crop-padding-value]')
  if (padding) {
    padding.disabled = target.slot !== 'avatar'
    padding.closest('p')!.hidden = padding.disabled
    padding.value = '0'
    if (paddingValue) paddingValue.value = '0%'
    padding.oninput = padding.disabled ? null : () => {
      fraction = Number(padding.value) / 100
      if (paddingValue) paddingValue.value = `${padding.value}%`
      ;({ width, height } = drawPadded(view, source, fraction, PREVIEW_SIDE))
      region = !fraction && start || centerCrop(width, height, target.ratio)
      draw()
    }
  }

  let drag: { drag: Drag; x: number; y: number; start: CropRegion } | undefined
  const pointerDown = (e: PointerEvent, d: Drag) => {
    e.preventDefault()
    e.stopPropagation()
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    drag = { drag: d, x: e.clientX, y: e.clientY, start: region }
  }
  box.addEventListener('pointerdown', e => pointerDown(e, { kind: 'move' }))
  const pointerMove = (e: PointerEvent) => {
    if (!drag) return
    const dx = (e.clientX - drag.x) / scale, dy = (e.clientY - drag.y) / scale
    const s = drag.start
    if (drag.drag.kind == 'move') region = moveCrop(s, dx, dy, width, height)
    else {
      // The dragged corner follows the pointer: the new width is the larger of its horizontal and vertical reach.
      const { handle, anchor } = drag.drag
      const west = handle == 'nw' || handle == 'sw', north = handle == 'nw' || handle == 'ne'
      region = resizeCrop(s, s.sw + Math.max(west ? -dx : dx, (north ? -dy : dy) * target.ratio), target.ratio, width, height, anchor, target.minSource)
    }
    draw()
  }
  const pointerUp = () => drag = undefined
  stage.addEventListener('pointermove', pointerMove)
  stage.addEventListener('pointerup', pointerUp)
  stage.addEventListener('pointercancel', pointerUp)
  box.addEventListener('keydown', e => {
    const step = (e.shiftKey ? 0.1 : 0.02) * Math.min(width, height)
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
    const resize = e.key == '+' || e.key == '=' ? 1.1 : e.key == '-' || e.key == '−' ? 1 / 1.1 : 0
    if (!moves[e.key] && !resize) return
    e.preventDefault()
    region = moves[e.key] ? moveCrop(region, ...moves[e.key]!, width, height)
      : resizeCrop(region, region.sw * resize, target.ratio, width, height, 'center', target.minSource)
    draw()
  })

  const close = () => {
    observer.disconnect()
    stage.removeEventListener('pointermove', pointerMove)
    stage.removeEventListener('pointerup', pointerUp)
    stage.removeEventListener('pointercancel', pointerUp)
    URL.revokeObjectURL(url)
    stage.replaceChildren()
  }
  dialog.addEventListener('close', () => {
    close()
    note.hidden = true
  }, { once: true })
  confirm.onclick = async () => {
    confirm.disabled = true
    showError()
    try {
      const form = new FormData()
      form.append('slot', target.slot)
      form.append('crop', JSON.stringify(region))
      if (shape) form.append('shape', shape)
      if (fraction) {
        // With a border, the padded image at full size is the new original.
        const full = document.createElement('canvas')
        drawPadded(full, source, fraction)
        const png = await pngOf(full)
        if (png.size > MAX_ORIGINAL) throw new Error('With this border, the image would be too large. Choose a smaller image.')
        form.append('cropped', await croppedImage(full, 'image/png', target.size, region), 'cropped')
        form.append('original', png, 'original')
      } else {
        form.append('cropped', await croppedImage(source, blob.type, target.size, region), 'cropped')
        if (original) form.append('original', blob, 'original')
      }
      const res = await fetch('/images', { method: 'POST', body: form, credentials: 'same-origin' })
      if (!res.ok) throw new Error((await res.json().catch(() => undefined))?.message ?? `The upload failed (HTTP ${res.status}).`)
      location.href = '/images?done=saved'
    } catch (e) {
      showError((e as Error).message)
      confirm.disabled = false
    }
  }
  dialog.showModal()
  draw()
  box.focus()
}

export function initCropper() {
  const dialog = document.querySelector<HTMLDialogElement>('dialog[data-cropper]')
  if (!dialog) return
  dialog.querySelector('[data-crop-cancel]')?.addEventListener('click', () => dialog.close())
  for (const section of document.querySelectorAll<HTMLElement>('[data-image-slot]')) {
    const d = section.dataset
    const target: Target = {
      slot: d.imageSlot!, ratio: Number(d.ratio), size: { width: Number(d.width), height: Number(d.height) },
      minSource: Number(d.minSource), recommended: Number(d.recommended),
      shape: () => checkedShape(section),
    }
    const pick = section.querySelector<HTMLInputElement>('[data-image-pick]')
    pick?.addEventListener('change', () => {
      const file = pick.files?.[0]
      pick.value = ''
      if (file) crop(dialog, target, file, undefined, true)
    })
    section.querySelector('[data-image-recrop]')?.addEventListener('click', async () => {
      const info = JSON.parse(document.getElementById(`${target.slot}-original`)?.textContent ?? 'null') as { url: string; crop: CropRegion } | null
      if (!info) return
      const res = await fetch(info.url, { credentials: 'same-origin' })
      if (!res.ok) return alert('The original can\'t be loaded. Choose the image again.')
      crop(dialog, target, await res.blob(), info.crop, false)
    })
  }
}
