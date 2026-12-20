/**
 * The type and pixel size of an image, from its first bytes: PNG, JPEG and WebP. The server checks uploads with it,
 * without decoding them: what the browser says about a file is not trusted.
 */

export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp'

export interface ImageInfo {
  type: ImageType
  width: number
  height: number
}

const ascii = (b: Uint8Array, at: number, s: string) => [...s].every((c, i) => b[at + i] == c.charCodeAt(0))

function png(b: Uint8Array, v: DataView): ImageInfo | undefined {
  // Signature, then the IHDR chunk: length, "IHDR", width, height.
  if (b.length < 24 || !ascii(b, 12, 'IHDR')) return
  return { type: 'image/png', width: v.getUint32(16), height: v.getUint32(20) }
}

/** Start-of-frame markers: every SOFn except DHT (C4), JPG (C8) and DAC (CC). */
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

function jpeg(b: Uint8Array, v: DataView): ImageInfo | undefined {
  let i = 2
  while (i + 9 < b.length) {
    if (b[i] != 0xff) return
    const marker = b[i + 1]!
    // Fill bytes, and markers without a length.
    if (marker == 0xff) { i++; continue }
    if (marker == 0xd8 || marker == 0x01 || marker >= 0xd0 && marker <= 0xd7) { i += 2; continue }
    if (marker == 0xd9 || marker == 0xda) return
    const length = v.getUint16(i + 2)
    if (SOF.has(marker)) return { type: 'image/jpeg', height: v.getUint16(i + 5), width: v.getUint16(i + 7) }
    i += 2 + length
  }
}

function webp(b: Uint8Array, v: DataView): ImageInfo | undefined {
  if (b.length < 30 || !ascii(b, 8, 'WEBP')) return
  if (ascii(b, 12, 'VP8 ')) {
    // Key frame start code, then 14-bit width and height.
    if (b[23] != 0x9d || b[24] != 0x01 || b[25] != 0x2a) return
    return { type: 'image/webp', width: v.getUint16(26, true) & 0x3fff, height: v.getUint16(28, true) & 0x3fff }
  }
  if (ascii(b, 12, 'VP8L')) {
    if (b[20] != 0x2f) return
    const bits = v.getUint32(21, true)
    return { type: 'image/webp', width: (bits & 0x3fff) + 1, height: (bits >> 14 & 0x3fff) + 1 }
  }
  if (ascii(b, 12, 'VP8X')) {
    const u24 = (at: number) => b[at]! | b[at + 1]! << 8 | b[at + 2]! << 16
    return { type: 'image/webp', width: u24(24) + 1, height: u24(27) + 1 }
  }
}

/** The type and size of an image, or undefined if it is none of the three, or its header is broken. */
export function imageInfo(bytes: Uint8Array): ImageInfo | undefined {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const info = bytes[0] == 0x89 && ascii(bytes, 1, 'PNG\r\n\x1a\n') ? png(bytes, v)
    : bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff ? jpeg(bytes, v)
    : ascii(bytes, 0, 'RIFF') ? webp(bytes, v) : undefined
  return info && info.width && info.height ? info : undefined
}
