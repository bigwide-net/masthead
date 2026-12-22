// Ported unchanged from Downread (frontend/src/utils/image-crop.ts), without the canvas part, which is in cropper.ts:
// the crop region of an image the user picked, moved and resized within the image, keeping the target's aspect ratio.

/** A target size in pixels. */
export interface ImageSize {
  width: number;
  height: number;
}

/** The part of an image that is cut out, in the image's own pixels. */
export interface CropRegion {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/** The largest centered part of an image `width` × `height` with the aspect ratio `ratio`
 *  (width / height): where to cut it out. */
export function centerCrop(width: number, height: number, ratio: number): CropRegion {
  const sw = Math.min(width, height * ratio), sh = sw / ratio;
  return { sx: Math.round((width - sw) / 2), sy: Math.round((height - sh) / 2), sw: Math.round(sw), sh: Math.round(sh) };
}

/** The type an image is written as: JPEG for photos (smaller), else PNG (keeps transparency).
 *  Small images (favicons, up to 192 px) are always PNG. */
export const croppedImageType = (sourceType: string, size: ImageSize) =>
  sourceType == 'image/jpeg' && size.width > 192 ? 'image/jpeg' : 'image/png';

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);

/** `region` moved by `dx`, `dy`, kept inside the image `width` × `height`. */
export function moveCrop(region: CropRegion, dx: number, dy: number, width: number, height: number): CropRegion {
  return { ...region, sx: clamp(region.sx + dx, 0, width - region.sw), sy: clamp(region.sy + dy, 0, height - region.sh) };
}

/** The corner of a crop region that stays in place while it is resized (the one opposite the dragged corner), or its center. */
export type CropAnchor = 'nw' | 'ne' | 'sw' | 'se' | 'center';

/**
 * `region` resized to the width `sw` (its height follows the aspect ratio `ratio`), with `anchor` in place, kept
 * inside the image `width` × `height` and at least `minWidth` wide (where the image allows).
 */
export function resizeCrop(region: CropRegion, sw: number, ratio: number, width: number, height: number, anchor: CropAnchor, minWidth = 32): CropRegion {
  const largest = Math.min(width, height * ratio);
  if (anchor == 'center') {
    const w = clamp(sw, Math.min(minWidth, largest), largest), h = w / ratio;
    const resized = { sx: region.sx + (region.sw - w) / 2, sy: region.sy + (region.sh - h) / 2, sw: w, sh: h };
    return moveCrop(resized, 0, 0, width, height);
  }
  const west = anchor == 'nw' || anchor == 'sw', north = anchor == 'nw' || anchor == 'ne';
  // The fixed corner, and how far the region may grow from it.
  const ax = west ? region.sx : region.sx + region.sw, ay = north ? region.sy : region.sy + region.sh;
  const max = Math.min(west ? width - ax : ax, (north ? height - ay : ay) * ratio);
  const w = clamp(sw, Math.min(minWidth, max), max), h = w / ratio;
  return { sx: west ? ax : ax - w, sy: north ? ay : ay - h, sw: w, sh: h };
}

/** An image `width` × `height` with a border of `fraction` of its longer side on each side: the size of the padded
 *  image and where the image goes, scaled down if needed to stay within `maxSide` and `maxArea`. */
export function paddedSize(width: number, height: number, fraction: number, maxSide = 12_000, maxArea = 16_000_000) {
  const pad = fraction * Math.max(width, height), w = width + 2 * pad, h = height + 2 * pad
  const scale = Math.min(1, maxSide / w, maxSide / h, Math.sqrt(maxArea / (w * h)))
  return { width: Math.round(w * scale), height: Math.round(h * scale), x: Math.round(pad * scale), y: Math.round(pad * scale), scale }
}

/** A square of `side` pixels. */
export const square = (side: number): ImageSize => ({ width: side, height: side });

/** The aspect ratio (width / height) of an SVG from its root's attributes: the viewBox, else width and height in the
 *  same unit. Undefined if they don't say. */
export function svgRatio(width: string | null, height: string | null, viewBox: string | null): number | undefined {
  const box = viewBox?.trim().split(/[\s,]+/).map(Number)
  if (box?.length == 4 && box[2]! > 0 && box[3]! > 0) return box[2]! / box[3]!
  const length = (v: string | null) => /^\s*([\d.]+(?:e[+-]?\d+)?)\s*(px|pt|pc|mm|cm|in|)\s*$/i.exec(v ?? '')
  const w = length(width), h = length(height)
  // A number without a unit is in pixels.
  const unit = (m: RegExpExecArray) => m[2]!.toLowerCase() || 'px'
  if (w && h && unit(w) == unit(h) && Number(w[1]) > 0 && Number(h[1]) > 0) return Number(w[1]) / Number(h[1])
}

/** The size an SVG of aspect ratio `aspect` is drawn at, so that the largest part of the target's `ratio` is
 *  `cropWidth` wide, within the browsers' canvas limits. */
export function rasterSize(aspect: number, ratio: number, cropWidth: number, maxSide = 8192, maxArea = 16_000_000): ImageSize {
  let width = aspect >= ratio ? cropWidth / ratio * aspect : cropWidth, height = width / aspect
  const shrink = Math.min(1, maxSide / width, maxSide / height, Math.sqrt(maxArea / (width * height)))
  width *= shrink
  height *= shrink
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) }
}
