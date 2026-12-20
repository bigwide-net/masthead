/** Ported from Downread (frontend/src/utils/image-crop.test.ts). */
import { describe, expect, test } from 'vitest'
import { centerCrop, croppedImageType, moveCrop, resizeCrop, square } from '../client/crop-math'

test('cuts the centered square out of wide, tall and square images', () => {
  expect(centerCrop(800, 600, 1)).toEqual({ sx: 100, sy: 0, sw: 600, sh: 600 })
  expect(centerCrop(600, 801, 1)).toEqual({ sx: 0, sy: 101, sw: 600, sh: 600 })
  expect(centerCrop(512, 512, 1)).toEqual({ sx: 0, sy: 0, sw: 512, sh: 512 })
})

test('cuts a 3:1 banner out of photos taller or wider than that', () => {
  // A 4:3 photo: full width, the middle third of the height.
  expect(centerCrop(1200, 900, 3)).toEqual({ sx: 0, sy: 250, sw: 1200, sh: 400 })
  // A panorama wider than 3:1: full height, the middle of the width.
  expect(centerCrop(4000, 1000, 3)).toEqual({ sx: 500, sy: 0, sw: 3000, sh: 1000 })
})

test('cuts a 5:1 banner (Masthead) out of a 4:3 photo', () => {
  expect(centerCrop(2000, 1500, 5)).toEqual({ sx: 0, sy: 550, sw: 2000, sh: 400 })
})

test('photos stay JPEG; everything else, and every favicon, is PNG', () => {
  expect(croppedImageType('image/jpeg', square(512))).toBe('image/jpeg')
  expect(croppedImageType('image/jpeg', { width: 1500, height: 500 })).toBe('image/jpeg')
  expect(croppedImageType('image/jpeg', square(192))).toBe('image/png')
  expect(croppedImageType('image/png', square(512))).toBe('image/png')
  expect(croppedImageType('image/svg+xml', square(512))).toBe('image/png')
})

describe('the crop tool', () => {
  // A 1000 × 600 image with a 200 × 200 square at (100, 100).
  const square200 = { sx: 100, sy: 100, sw: 200, sh: 200 }

  test('moves the region, but not out of the image', () => {
    expect(moveCrop(square200, 50, -30, 1000, 600)).toEqual({ sx: 150, sy: 70, sw: 200, sh: 200 })
    expect(moveCrop(square200, -500, 900, 1000, 600)).toEqual({ sx: 0, sy: 400, sw: 200, sh: 200 })
  })

  test('resizes from a corner, the opposite one staying, within the image', () => {
    expect(resizeCrop(square200, 300, 1, 1000, 600, 'nw')).toEqual({ sx: 100, sy: 100, sw: 300, sh: 300 })
    expect(resizeCrop(square200, 900, 1, 1000, 600, 'nw')).toEqual({ sx: 100, sy: 100, sw: 500, sh: 500 })
    expect(resizeCrop(square200, 900, 1, 1000, 600, 'se')).toEqual({ sx: 0, sy: 0, sw: 300, sh: 300 })
    expect(resizeCrop(square200, 5, 1, 1000, 600, 'ne', 32)).toEqual({ sx: 268, sy: 100, sw: 32, sh: 32 })
  })

  test("keeps a banner's aspect ratio", () => {
    const banner = { sx: 0, sy: 0, sw: 300, sh: 100 }
    expect(resizeCrop(banner, 600, 3, 1000, 600, 'nw')).toEqual({ sx: 0, sy: 0, sw: 600, sh: 200 })
    expect(resizeCrop(banner, 5000, 3, 1000, 600, 'nw')).toEqual({ sx: 0, sy: 0, sw: 1000, sh: 1000 / 3 })
  })

  test("resizes around its center (the keyboard's + and -), shifted back into the image at an edge", () => {
    expect(resizeCrop(square200, 100, 1, 1000, 600, 'center')).toEqual({ sx: 150, sy: 150, sw: 100, sh: 100 })
    expect(resizeCrop({ sx: 0, sy: 0, sw: 200, sh: 200 }, 400, 1, 1000, 600, 'center')).toEqual({ sx: 0, sy: 0, sw: 400, sh: 400 })
    expect(resizeCrop(square200, 2000, 1, 1000, 600, 'center')).toEqual({ sx: 0, sy: 0, sw: 600, sh: 600 })
  })
})
