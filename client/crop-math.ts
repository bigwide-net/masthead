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

/** A square of `side` pixels. */
export const square = (side: number): ImageSize => ({ width: side, height: side });
