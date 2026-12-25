/**
 * Put an image with transparency on a white ground.
 *
 * The JPEG encoder of `Bun.Image` drops alpha and does not blend, so a soft
 * shadow becomes solid black, and dark text on it cannot be read. `Bun.Image`
 * has no blend operation. So this module reads the pixels from the PNG that
 * `Bun.Image` writes, which has 8-bit RGBA pixels and no interlace.
 *
 * @module media/white-ground
 */

import { deflateSync, inflateSync } from "node:zlib"

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(data.length + 12)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, "latin1")
  out.set(data, 8)
  out.writeUInt32BE(Bun.hash.crc32(out.subarray(4, data.length + 8)), data.length + 8)
  return out
}

/** The nearest of the three neighbors, as in the PNG specification (filter 4). */
function paeth(left: number, up: number, corner: number): number {
  const guess = left + up - corner
  const a = Math.abs(guess - left)
  const b = Math.abs(guess - up)
  const c = Math.abs(guess - corner)
  if (a <= b && a <= c) return left
  return b <= c ? up : corner
}

/** Undo the filter of each row, in place. Each row starts with its filter byte. */
function undoFilters(rows: Uint8Array, stride: number): void {
  for (let row = 0; row < rows.length; row += stride) {
    const filter = rows[row]!
    if (filter === 0) continue
    for (let i = row + 1; i < row + stride; i++) {
      const left = i - row > 4 ? rows[i - 4]! : 0
      const up = row > 0 ? rows[i - stride]! : 0
      const corner = i - row > 4 && row > 0 ? rows[i - stride - 4]! : 0
      const guess =
        filter === 1
          ? left
          : filter === 2
            ? up
            : filter === 3
              ? (left + up) >> 1
              : paeth(left, up, corner)
      rows[i] = rows[i]! + guess
    }
  }
}

/** The filtered rows of an RGBA PNG, or `null` for each other form of PNG. */
function rgbaRows(png: Uint8Array): { rows: Uint8Array; width: number; height: number } | null {
  const view = Buffer.from(png.buffer, png.byteOffset, png.byteLength)
  // Bit depth 8, color type 6, no interlace.
  if (view.length < 33 || view[24] !== 8 || view[25] !== 6 || view[28] !== 0) return null
  const data: Buffer[] = []
  for (let at = 8; at + 8 <= view.length; ) {
    const end = at + 8 + view.readUInt32BE(at)
    if (view.toString("latin1", at + 4, at + 8) === "IDAT") data.push(view.subarray(at + 8, end))
    at = end + 4
  }
  const width = view.readUInt32BE(16)
  const height = view.readUInt32BE(20)
  const rows = inflateSync(Buffer.concat(data))
  return rows.length === height * (width * 4 + 1) ? { rows, width, height } : null
}

/** An image on a white ground. */
export interface WhiteGround {
  /** An RGB PNG with no compression, for the next encoder. */
  png: Uint8Array
  /** The part of the pixels that were not opaque, from 0 to 1. */
  share: number
}

/**
 * Blend an image with white.
 *
 * @param png - A PNG that `Bun.Image` made.
 * @returns `null` when each pixel is opaque, or when the PNG does not have the
 *   form above.
 */
export function onWhite(png: Uint8Array): WhiteGround | null {
  try {
    const image = rgbaRows(png)
    if (!image) return null
    const { rows, width, height } = image
    const stride = width * 4 + 1
    undoFilters(rows, stride)
    const out = Buffer.alloc(height * (width * 3 + 1))
    let clear = 0
    let to = 0
    for (let row = 0; row < rows.length; row += stride) {
      to++ // The filter byte 0.
      for (let i = row + 1; i < row + stride; i += 4) {
        const alpha = rows[i + 3]!
        if (alpha !== 255) clear++
        const white = 255 * (255 - alpha)
        out[to++] = Math.round((rows[i]! * alpha + white) / 255)
        out[to++] = Math.round((rows[i + 1]! * alpha + white) / 255)
        out[to++] = Math.round((rows[i + 2]! * alpha + white) / 255)
      }
    }
    if (clear === 0) return null
    const head = Buffer.alloc(13)
    head.writeUInt32BE(width, 0)
    head.writeUInt32BE(height, 4)
    head[8] = 8
    head[9] = 2
    const body = chunk("IDAT", deflateSync(out, { level: 0 }))
    const parts = [SIGNATURE, chunk("IHDR", head), body, chunk("IEND", Buffer.alloc(0))]
    return { png: Buffer.concat(parts), share: clear / (width * height) }
  } catch {
    return null
  }
}
