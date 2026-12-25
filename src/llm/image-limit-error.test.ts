import { describe, expect, it } from "bun:test"

import { type ImageLimitError, imageLimitError } from "./image-limit-error.ts"

const read = (text: string, status = 400): ImageLimitError | undefined =>
  imageLimitError(Object.assign(new Error(text), { status }))

const MANY =
  "messages.400.content.0.image.source.file_id: At least one of the image dimensions exceed max allowed size for many-image requests: 3000 pixels"

/** Each text, and the limit that it gives. No number: the text gives no clear value. */
const LIMITS: ReadonlyArray<readonly [string, ImageLimitError["kind"], number?]> = [
  // Sides.
  [MANY, "side", 3000],
  [
    `Provider API 400: {"type":"error","error":{"type":"invalid_request_error","message":"${MANY}","details":{"error_code":"image_dimensions_too_large","paths":["messages.400.content.0.content.1"],"max_side_length_pixels":3000}},"request_id":"req_x"}`,
    "side",
    3000,
  ],
  ["At least one of the image dimensions exceed max allowed size: 8000 pixels", "side", 8000],
  [
    "Image dimensions must be at least 8x8 pixels and no larger than 8000x8000 pixels",
    "side",
    8000,
  ],
  [
    "When more than 100 images are sent, image dimensions must not exceed 2000 pixels",
    "side",
    2000,
  ],
  ["image dimensions: at most 7680 pixels, got 700 pixels wide", "side", 7680],
  ["image dimensions for name-900-x must be at most 7680 pixels", "side", 7680],
  ["image width 9000 exceeds the maximum of 2048", "side", 2048],
  ["image width should be no more than 4096 pixels", "side", 4096],
  ["image height must be less than 4096 pixels", "side", 4096],
  ["image dimensions must be larger than 600 pixels and at most 8000 pixels", "side", 8000],
  ["image dimensions exceed the limit: 9000x600 pixels", "side", 9000],
  ["image dimensions exceed the maximum of 300 pixels", "side"],
  ["the image of 700 pixels has too large dimensions", "side"],
  ["Image resolution is too high", "side"],
  // Bytes.
  ["image exceeds 5 MB maximum: 6361548 bytes > 5242880 bytes", "bytes", 5_242_880],
  [
    "messages.0.content.0.image.source.base64: image exceeds 5 MB maximum: 6,361,548 bytes > 5,242,880 bytes",
    "bytes",
    5_242_880,
  ],
  ["image size must be at least 1 KB and at most 5 MB", "bytes", 5_000_000],
  ["Base64 image exceeds 10 MB limit", "bytes", 10_000_000],
  ["Base 64 image exceeds 10MiB limit", "bytes", 10_485_760],
  ["image larger than the current 5 MB limit", "bytes", 5_000_000],
  ["the image must not be larger than 5 MB", "bytes", 5_000_000],
  ["image size for name-7b exceeds the limit of 5 MB, got 900 KB", "bytes", 5_000_000],
  ["image size 6.5 MB exceeds the limit of 4.5 MB", "bytes", 4_500_000],
  ["image size exceeds the limit of 20", "bytes"],
  ["image size exceeds the limit of 20 KB", "bytes"],
  ["The image is too large", "bytes"],
  // Counts. The provider rule of core forbids real model names here.
  ["too many images: maximum allowed for model NAME-4.1 is 10, got 12", "count", 10],
  ["too many images: maximum allowed for model vendor-4-neon is 10, got 12", "count", 10],
  ["too many images: maximum allowed for Vendor 4 Neon is 10, got 12", "count", 10],
  ["too many images: maximum allowed for model abc-6-astra is 20", "count", 20],
  ["the num of image is larger than the limit: 20 (2013)", "count", 20],
  ["the request has more images than the limit of 12", "count", 12],
  ["Too many images in request: 101 > 100", "count", 100],
  ["Too much media: 0 document pages + 103 images > 100", "count", 100],
  ["Request contains 25 images, maximum 20", "count", 20],
  ["the request has 25 images, but the maximum is 20", "count", 20],
  ["At most 5 images are allowed per request", "count", 5],
  ["at most 5 images of 2 MB for each request, but 12 were sent", "count", 5],
  ["a request must have no more than 20 images", "count", 20],
  ["too many images: received 5, limit: 4", "count", 4],
  ["too many images: got 12", "count"],
  ["too many images: 12", "count"],
  ["too many images: the limit is 20, got 12", "count"],
]

/** Each text that starts no recovery, with its status. */
const OTHER: ReadonlyArray<readonly [string, number?]> = [
  ["image dimensions must be larger than 10 pixels"],
  ["image dimensions must be at least 10 pixels"],
  ["image is too small: the minimum is 8 pixels"],
  ["image width must not be less than 600 pixels"],
  [
    "<400> InvalidParameter: The image length and width do not meet the model restrictions. [height:8 or width:8 must be larger than 10]",
  ],
  ["context_length_exceeded: the images use the maximum context"],
  ["prompt is too long: 210000 tokens > 200000 maximum, with images"],
  ["rate limit: too many images per minute, maximum 5"],
  ["image dimensions exceed the maximum: 3000 pixels", 429],
  ["image dimensions exceed the maximum: 3000 pixels", 500],
  ["invalid api key: image limit exceeded"],
  ["thinking blocks cannot be modified. The image limit is exceeded"],
  ["This text route does not support image input"],
  ["messages.4.content.0.image.source: the field exceeds the maximum length"],
  ["invalid request"],
  // Known gap: no word of this text names a side, a size or a count.
  [
    "largest length of image is smaller than 7000, and the smallest length of image is larger than 400",
  ],
]

describe("imageLimitError", () => {
  for (const [text, kind, value] of LIMITS) {
    it(`${kind} ${value ?? "with no value"}: ${text.slice(0, 90)}`, () => {
      expect(read(text)).toEqual(value === undefined ? { kind } : { kind, value })
    })
  }

  for (const [text, status] of OTHER) {
    it(`no recovery: ${text.slice(0, 90)} (${status ?? 400})`, () => {
      expect(read(text, status)).toBeUndefined()
    })
  }

  it("reads a text of 100,000 characters in less than 50 ms", () => {
    const n = 100_000
    const long = [
      `image size exceeds limit, got${" ".repeat(n)}x`,
      ...["1", "1,", "1 ", "1x", "1.", ">", "> ", "limit ", "image ", "a-", "a.", "\t", "got "].map(
        (part) => `image size exceeds limit ${part.repeat(n / part.length)}x`,
      ),
      "image exceeds the limit of 1 MB, ".repeat(n / 33),
    ]
    for (const text of long) {
      const start = performance.now()
      read(text)
      expect(performance.now() - start, text.slice(0, 40)).toBeLessThan(50)
    }
  })

  it("random texts: never a value under the floor or over the sent count", () => {
    // A fixed seed: a failure gives the same text again.
    let seed = 7
    const random = (max: number): number => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % max
    }
    const numbers = [1, 4, 8, 10, 12, 20, 64, 100, 400, 700, 2000, 3000, 8000, 5_242_880]
    const parts = [
      "image",
      "images",
      "too many images",
      "image dimensions",
      "image size",
      "number of images",
      "exceeds",
      "exceeds the limit of",
      "at most",
      "at least",
      "larger than",
      "must be larger than",
      "no larger than",
      "smaller than",
      "more than",
      "maximum",
      "maximum:",
      "minimum",
      "limit",
      "limit:",
      "is",
      "of",
      "for model NAME-4.1",
      "Base64",
      ">",
      "and",
      "(2013)",
      "wide",
      "#",
      "# pixels",
      "#x# pixels",
      "# images",
      "# bytes",
      "# KB",
      "# MB",
      "#MB",
    ] // prettier-ignore
    for (let i = 0; i < 20_000; i++) {
      const words = Array.from({ length: 3 + random(9) }, () =>
        (parts[random(parts.length)] ?? "").replaceAll("#", () =>
          String(numbers[random(numbers.length)]),
        ),
      )
      const sent = 1 + random(120)
      words.splice(random(words.length + 1), 0, `, got ${sent},`)
      const text = words.join([" ", ", ", ". "][random(3)])
      const found = read(text)
      if (found?.value === undefined) continue
      if (found.kind === "side") expect(found.value, text).toBeGreaterThanOrEqual(512)
      if (found.kind === "bytes") expect(found.value, text).toBeGreaterThanOrEqual(100_000)
      if (found.kind === "count") expect(found.value, text).toBeLessThanOrEqual(sent)
    }
  })
})
