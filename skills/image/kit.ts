/**
 * Image kit: read a PNG, change it, write a PNG. Node built-ins only, so it
 * loads from any directory.
 *
 *   const kit = await import("<this directory>/kit.ts");
 *   const image = kit.readPng("/abs/in.png");
 *   kit.writePng("/abs/out.png", kit.resize(kit.cropSquare(image), 256));
 *
 * An image is `{ width, height, data }`: 8-bit RGBA, row by row from the top
 * left, four bytes a pixel, alpha not premultiplied. Every operation returns
 * a new image and leaves its input alone. Positions and sizes are in pixels.
 *
 * Reads and writes PNG only. `info()` also measures JPEG, WebP and GIF.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { deflateSync, inflateSync } from "node:zlib";

export interface Image {
  width: number;
  height: number;
  /** RGBA, 8 bits a channel, `width * height * 4` bytes. */
  data: Uint8Array;
}

/** Red, green, blue and (optional, default 255) alpha, each 0 to 255. */
export type Color = readonly [number, number, number, number?];

/** Largest image the kit will hold: 64 million pixels is 256 MB of RGBA. */
export const MAX_PIXELS = 64_000_000;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const clamp = (value: number, low: number, high: number): number =>
  value < low ? low : value > high ? high : value;

function checkSize(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    throw new Error(
      `image size must be whole numbers of at least 1, got ${width}x${height}`,
    );
  }
  if (width * height > MAX_PIXELS) {
    throw new Error(
      `image of ${width}x${height} is over the ${MAX_PIXELS} pixel limit`,
    );
  }
}

/** A new image filled with one color (transparent when none is given). */
export function create(
  width: number,
  height: number,
  fill: Color = [0, 0, 0, 0],
): Image {
  checkSize(width, height);
  const data = new Uint8Array(width * height * 4);
  const [r, g, b, a = 255] = fill;
  if (r || g || b || a) {
    for (let i = 0; i < data.length; i += 4) {
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = a;
    }
  }
  return { width, height, data };
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function chunk(type: string, body: Uint8Array): Buffer {
  const out = Buffer.alloc(body.length + 12);
  out.writeUInt32BE(body.length, 0);
  out.write(type, 4, "latin1");
  out.set(body, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < body.length + 8; i++) {
    crc = CRC_TABLE[(crc ^ out[i]) & 0xff] ^ (crc >>> 8);
  }
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 8);
  return out;
}

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/** Channels per pixel for each PNG color type. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Decode PNG bytes. Interlaced files are not supported. */
export function decodePng(bytes: Uint8Array): Image {
  const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (file.length < 8 || !file.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("not a PNG file (use info() to see what it is)");
  }
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = -1;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const compressed: Buffer[] = [];
  for (let at = 8; at + 12 <= file.length;) {
    const length = file.readUInt32BE(at);
    const type = file.toString("latin1", at + 4, at + 8);
    const body = file.subarray(at + 8, at + 8 + length);
    if (body.length < length) throw new Error("PNG file is cut short");
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      colorType = body[9];
      if (body[12] !== 0) {
        throw new Error(
          "interlaced PNG files are not supported; save it without interlacing",
        );
      }
    } else if (type === "PLTE") palette = body;
    else if (type === "tRNS") transparency = body;
    else if (type === "IDAT") compressed.push(body);
    else if (type === "IEND") break;
    at += length + 12;
  }
  const channels = CHANNELS[colorType];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth)) {
    throw new Error("PNG header is missing or not understood");
  }
  checkSize(width, height);
  if (colorType === 3 && !palette) throw new Error("PNG palette is missing");

  const bitsPerPixel = channels * depth;
  const step = Math.max(1, bitsPerPixel >> 3);
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const expected = (rowBytes + 1) * height;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(compressed), {
      maxOutputLength: expected + 64,
    });
  } catch {
    throw new Error("PNG pixel data is damaged");
  }
  if (raw.length < expected) throw new Error("PNG pixel data is cut short");

  // Undo the per-row filters in place.
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    const row = y * (rowBytes + 1) + 1;
    const up = row - (rowBytes + 1);
    for (let x = 0; x < rowBytes; x++) {
      const left = x >= step ? raw[row + x - step] : 0;
      const above = y > 0 ? raw[up + x] : 0;
      const corner = y > 0 && x >= step ? raw[up + x - step] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = above;
      else if (filter === 3) add = (left + above) >> 1;
      else if (filter === 4) add = paeth(left, above, corner);
      else if (filter !== 0) throw new Error("PNG pixel data is damaged");
      raw[row + x] = (raw[row + x] + add) & 0xff;
    }
  }

  const data = new Uint8Array(width * height * 4);
  const max = (1 << depth) - 1;
  const to8 = (value: number): number =>
    depth === 8
      ? value
      : depth === 16
        ? value >> 8
        : Math.round((value * 255) / max);
  // A grey or RGB file may name one color as fully transparent.
  const key =
    transparency && colorType === 0 && transparency.length >= 2
      ? [transparency.readUInt16BE(0)]
      : transparency && colorType === 2 && transparency.length >= 6
        ? [0, 2, 4].map((offset) => transparency.readUInt16BE(offset))
        : undefined;
  for (let y = 0; y < height; y++) {
    const row = y * (rowBytes + 1) + 1;
    const sample = (index: number): number => {
      if (depth === 8) return raw[row + index];
      if (depth === 16) return raw.readUInt16BE(row + index * 2);
      const bit = index * depth;
      return (raw[row + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
    };
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      const at = x * channels;
      if (colorType === 3) {
        const index = sample(at);
        data[out] = palette![index * 3] ?? 0;
        data[out + 1] = palette![index * 3 + 1] ?? 0;
        data[out + 2] = palette![index * 3 + 2] ?? 0;
        data[out + 3] = transparency?.[index] ?? 255;
      } else if (colorType === 0 || colorType === 4) {
        const grey = sample(at);
        data[out] = data[out + 1] = data[out + 2] = to8(grey);
        data[out + 3] =
          colorType === 4 ? to8(sample(at + 1)) : key?.[0] === grey ? 0 : 255;
      } else {
        const r = sample(at);
        const g = sample(at + 1);
        const b = sample(at + 2);
        data[out] = to8(r);
        data[out + 1] = to8(g);
        data[out + 2] = to8(b);
        data[out + 3] =
          colorType === 6
            ? to8(sample(at + 3))
            : key && key[0] === r && key[1] === g && key[2] === b
              ? 0
              : 255;
      }
    }
  }
  return { width, height, data };
}

/** Encode as PNG: RGB when every pixel is opaque, RGBA otherwise. */
export function encodePng(image: Image): Buffer {
  const { width, height, data } = image;
  checkSize(width, height);
  if (data.length !== width * height * 4) {
    throw new Error("image data does not match its width and height");
  }
  let opaque = true;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] !== 255) {
      opaque = false;
      break;
    }
  }
  const channels = opaque ? 3 : 4;
  const rowBytes = width * channels;
  const raw = Buffer.alloc((rowBytes + 1) * height);
  const current = new Uint8Array(rowBytes);
  let previous = new Uint8Array(rowBytes);
  const candidate = new Uint8Array(rowBytes);
  const best = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * 4;
      for (let c = 0; c < channels; c++) {
        current[x * channels + c] = data[from + c];
      }
    }
    // Try each filter and keep the one with the smallest total, the usual
    // rule of thumb for which row will compress best.
    let bestFilter = 0;
    let bestScore = Infinity;
    for (let filter = 0; filter < 5; filter++) {
      let score = 0;
      for (let x = 0; x < rowBytes; x++) {
        const left = x >= channels ? current[x - channels] : 0;
        const above = previous[x];
        const corner = x >= channels ? previous[x - channels] : 0;
        const predicted =
          filter === 0
            ? 0
            : filter === 1
              ? left
              : filter === 2
                ? above
                : filter === 3
                  ? (left + above) >> 1
                  : paeth(left, above, corner);
        const value = (current[x] - predicted) & 0xff;
        candidate[x] = value;
        score += value < 128 ? value : 256 - value;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = filter;
        best.set(candidate);
      }
    }
    raw[y * (rowBytes + 1)] = bestFilter;
    raw.set(best, y * (rowBytes + 1) + 1);
    previous = Uint8Array.from(current);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = opaque ? 2 : 6;
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}

/** Read a PNG file. */
export function readPng(path: string): Image {
  return decodePng(readFileSync(path));
}

/** Write a PNG file and return its path. */
export function writePng(path: string, image: Image): string {
  writeFileSync(path, encodePng(image));
  return path;
}

export interface ImageInfo {
  format: "png" | "jpeg" | "webp" | "gif";
  width: number;
  height: number;
  /** File size in bytes. */
  bytes: number;
}

/** Format and pixel size of a PNG, JPEG, WebP or GIF file, without decoding it. */
export function info(path: string): ImageInfo {
  const file = readFileSync(path);
  const found = (
    format: ImageInfo["format"],
    width: number,
    height: number,
  ): ImageInfo => ({ format, width, height, bytes: file.length });
  if (file.length >= 24 && file.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return found("png", file.readUInt32BE(16), file.readUInt32BE(20));
  }
  const tag = file.toString("latin1", 0, 12);
  if (
    file.length >= 10 &&
    (tag.startsWith("GIF87a") || tag.startsWith("GIF89a"))
  ) {
    return found("gif", file.readUInt16LE(6), file.readUInt16LE(8));
  }
  if (file.length >= 30 && tag.startsWith("RIFF") && tag.endsWith("WEBP")) {
    const kind = file.toString("latin1", 12, 16);
    if (kind === "VP8X") {
      return found(
        "webp",
        file.readUIntLE(24, 3) + 1,
        file.readUIntLE(27, 3) + 1,
      );
    }
    if (kind === "VP8L") {
      const bits = file.readUInt32LE(21);
      return found("webp", (bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (kind === "VP8 ") {
      return found(
        "webp",
        file.readUInt16LE(26) & 0x3fff,
        file.readUInt16LE(28) & 0x3fff,
      );
    }
  }
  if (file.length >= 4 && file[0] === 0xff && file[1] === 0xd8) {
    for (let at = 2; at + 9 < file.length;) {
      if (file[at] !== 0xff) {
        at += 1;
        continue;
      }
      const marker = file[at + 1];
      // A frame header (SOF0 to SOF15, leaving out the three that are not).
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        return found(
          "jpeg",
          file.readUInt16BE(at + 7),
          file.readUInt16BE(at + 5),
        );
      }
      // Markers with no length field.
      if (
        marker === 0xff ||
        marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd8)
      ) {
        at += marker === 0xff ? 1 : 2;
        continue;
      }
      at += 2 + file.readUInt16BE(at + 2);
    }
  }
  throw new Error(
    `not a PNG, JPEG, WebP or GIF image, or its header is damaged: ${path}`,
  );
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

/** The rectangle `width` x `height` whose top left corner is at (`x`, `y`). */
export function crop(
  image: Image,
  x: number,
  y: number,
  width: number,
  height: number,
): Image {
  const left = Math.round(x);
  const top = Math.round(y);
  const w = Math.round(width);
  const h = Math.round(height);
  if (
    left < 0 ||
    top < 0 ||
    w < 1 ||
    h < 1 ||
    left + w > image.width ||
    top + h > image.height
  ) {
    throw new Error(
      `crop ${w}x${h} at (${left}, ${top}) does not fit inside ${image.width}x${image.height}`,
    );
  }
  const out = create(w, h);
  for (let row = 0; row < h; row++) {
    const from = ((top + row) * image.width + left) * 4;
    out.data.set(image.data.subarray(from, from + w * 4), row * w * 4);
  }
  return out;
}

/** The largest centered square. */
export function cropSquare(image: Image): Image {
  const side = Math.min(image.width, image.height);
  return crop(
    image,
    Math.floor((image.width - side) / 2),
    Math.floor((image.height - side) / 2),
    side,
    side,
  );
}

/** Which source pixels, with what weights, make each output pixel on one axis. */
function axisWeights(
  from: number,
  to: number,
): Array<{ start: number; weights: number[] }> {
  const ratio = from / to;
  const out: Array<{ start: number; weights: number[] }> = [];
  for (let i = 0; i < to; i++) {
    if (ratio > 1) {
      // Shrinking: average the source pixels the output pixel covers.
      const low = i * ratio;
      const high = Math.min(from, (i + 1) * ratio);
      const start = Math.floor(low);
      const end = Math.max(start + 1, Math.min(from, Math.ceil(high)));
      const weights: number[] = [];
      let total = 0;
      for (let s = start; s < end; s++) {
        const weight = Math.max(0, Math.min(high, s + 1) - Math.max(low, s));
        weights.push(weight);
        total += weight;
      }
      out.push({
        start,
        weights: weights.map((w) =>
          total > 0 ? w / total : 1 / weights.length,
        ),
      });
    } else {
      // Growing (or the same size): blend the two nearest source pixels.
      const center = (i + 0.5) * ratio - 0.5;
      const low = Math.floor(center);
      const first = clamp(low, 0, from - 1);
      const second = clamp(low + 1, 0, from - 1);
      const t = center - low;
      out.push(
        first === second
          ? { start: first, weights: [1] }
          : { start: first, weights: [1 - t, t] },
      );
    }
  }
  return out;
}

/** RGBA bytes to floats with color multiplied by alpha, so edges do not darken. */
function premultiply(image: Image): Float32Array {
  const out = new Float32Array(image.data.length);
  for (let i = 0; i < out.length; i += 4) {
    const alpha = image.data[i + 3] / 255;
    out[i] = image.data[i] * alpha;
    out[i + 1] = image.data[i + 1] * alpha;
    out[i + 2] = image.data[i + 2] * alpha;
    out[i + 3] = image.data[i + 3];
  }
  return out;
}

function unpremultiply(
  pixels: Float32Array,
  width: number,
  height: number,
): Image {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = pixels[i + 3];
    if (alpha <= 0) continue;
    const scale = 255 / alpha;
    data[i] = clamp(Math.round(pixels[i] * scale), 0, 255);
    data[i + 1] = clamp(Math.round(pixels[i + 1] * scale), 0, 255);
    data[i + 2] = clamp(Math.round(pixels[i + 2] * scale), 0, 255);
    data[i + 3] = clamp(Math.round(alpha), 0, 255);
  }
  return { width, height, data };
}

/**
 * Resize to `width` x `height`. Leave `height` out to keep the proportions.
 * Shrinking averages pixels; growing blends between them.
 */
export function resize(image: Image, width: number, height?: number): Image {
  const w = Math.round(width);
  const h =
    height === undefined
      ? Math.max(1, Math.round((image.height * w) / image.width))
      : Math.round(height);
  checkSize(w, h);
  const source = premultiply(image);
  const across = axisWeights(image.width, w);
  const middle = new Float32Array(w * image.height * 4);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < w; x++) {
      const { start, weights } = across[x];
      const out = (y * w + x) * 4;
      for (let k = 0; k < weights.length; k++) {
        const from = (y * image.width + start + k) * 4;
        const weight = weights[k];
        middle[out] += source[from] * weight;
        middle[out + 1] += source[from + 1] * weight;
        middle[out + 2] += source[from + 2] * weight;
        middle[out + 3] += source[from + 3] * weight;
      }
    }
  }
  const down = axisWeights(image.height, h);
  const result = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const { start, weights } = down[y];
    for (let k = 0; k < weights.length; k++) {
      const weight = weights[k];
      const from = (start + k) * w * 4;
      const out = y * w * 4;
      for (let i = 0; i < w * 4; i++)
        result[out + i] += middle[from + i] * weight;
    }
  }
  return unpremultiply(result, w, h);
}

/** Mirror left to right ("horizontal") or top to bottom ("vertical"). */
export function flip(
  image: Image,
  direction: "horizontal" | "vertical",
): Image {
  if (direction !== "horizontal" && direction !== "vertical") {
    throw new Error('flip direction must be "horizontal" or "vertical"');
  }
  const { width, height } = image;
  const out = create(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const fromX = direction === "horizontal" ? width - 1 - x : x;
      const fromY = direction === "vertical" ? height - 1 - y : y;
      const from = (fromY * width + fromX) * 4;
      out.data.set(image.data.subarray(from, from + 4), (y * width + x) * 4);
    }
  }
  return out;
}

/** Turn clockwise by `turns` quarter turns (negative turns go the other way). */
export function rotate90(image: Image, turns = 1): Image {
  if (!Number.isInteger(turns)) throw new Error("turns must be a whole number");
  const quarter = ((turns % 4) + 4) % 4;
  const { width, height } = image;
  const swapped = quarter % 2 === 1;
  const out = create(swapped ? height : width, swapped ? width : height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const toX =
        quarter === 0
          ? x
          : quarter === 1
            ? height - 1 - y
            : quarter === 2
              ? width - 1 - x
              : y;
      const toY =
        quarter === 0
          ? y
          : quarter === 1
            ? x
            : quarter === 2
              ? height - 1 - y
              : width - 1 - x;
      const from = (y * width + x) * 4;
      out.data.set(
        image.data.subarray(from, from + 4),
        (toY * out.width + toX) * 4,
      );
    }
  }
  return out;
}

/** Add a border: one number for all sides, or a number per side. */
export function pad(
  image: Image,
  amount:
    number | { top?: number; right?: number; bottom?: number; left?: number },
  color: Color = [0, 0, 0, 0],
): Image {
  const side = (value: number | undefined): number => {
    const pixels = Math.round(value ?? 0);
    if (!(pixels >= 0)) throw new Error("padding must be 0 or more");
    return pixels;
  };
  const sides =
    typeof amount === "number"
      ? { top: amount, right: amount, bottom: amount, left: amount }
      : amount;
  const top = side(sides.top);
  const left = side(sides.left);
  const out = create(
    image.width + left + side(sides.right),
    image.height + top + side(sides.bottom),
    color,
  );
  for (let row = 0; row < image.height; row++) {
    const from = row * image.width * 4;
    out.data.set(
      image.data.subarray(from, from + image.width * 4),
      ((top + row) * out.width + left) * 4,
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// Color and effects
// ---------------------------------------------------------------------------

/** Keep a centered circle and make the rest transparent, with a smooth edge. */
export function circleMask(image: Image): Image {
  const { width, height } = image;
  const out: Image = { width, height, data: Uint8Array.from(image.data) };
  const radius = Math.min(width, height) / 2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const distance = Math.hypot(x + 0.5 - width / 2, y + 0.5 - height / 2);
      const cover = clamp(radius - distance + 0.5, 0, 1);
      const at = (y * width + x) * 4 + 3;
      out.data[at] = Math.round(out.data[at] * cover);
    }
  }
  return out;
}

/** How bright a color looks, 0 to 255. */
const luma = (r: number, g: number, b: number): number =>
  0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * Change brightness, contrast and saturation. Each is a multiplier where 1
 * leaves the image as it is: brightness 1.2 is a fifth brighter, contrast
 * 0.8 is flatter, saturation 0 is grey.
 */
export function adjust(
  image: Image,
  options: { brightness?: number; contrast?: number; saturation?: number },
): Image {
  const { brightness = 1, contrast = 1, saturation = 1 } = options ?? {};
  for (const [name, value] of Object.entries({
    brightness,
    contrast,
    saturation,
  })) {
    if (!(typeof value === "number" && value >= 0)) {
      throw new Error(`${name} must be a number of 0 or more`);
    }
  }
  const out: Image = {
    width: image.width,
    height: image.height,
    data: Uint8Array.from(image.data),
  };
  for (let i = 0; i < out.data.length; i += 4) {
    let r = out.data[i] * brightness;
    let g = out.data[i + 1] * brightness;
    let b = out.data[i + 2] * brightness;
    const grey = luma(r, g, b);
    r = grey + (r - grey) * saturation;
    g = grey + (g - grey) * saturation;
    b = grey + (b - grey) * saturation;
    out.data[i] = clamp(Math.round((r - 127.5) * contrast + 127.5), 0, 255);
    out.data[i + 1] = clamp(Math.round((g - 127.5) * contrast + 127.5), 0, 255);
    out.data[i + 2] = clamp(Math.round((b - 127.5) * contrast + 127.5), 0, 255);
  }
  return out;
}

/** The image in shades of grey. */
export function grayscale(image: Image): Image {
  return adjust(image, { saturation: 0 });
}

/** One box-blur pass along one axis, edges repeated. */
function boxPass(
  source: Float32Array,
  target: Float32Array,
  count: number,
  lines: number,
  step: number,
  lineStep: number,
  radius: number,
): void {
  const span = 2 * radius + 1;
  for (let line = 0; line < lines; line++) {
    for (let channel = 0; channel < 4; channel++) {
      const base = line * lineStep + channel;
      let sum = 0;
      for (let i = -radius; i <= radius; i++)
        sum += source[base + clamp(i, 0, count - 1) * step];
      for (let i = 0; i < count; i++) {
        target[base + i * step] = sum / span;
        sum +=
          source[base + Math.min(i + radius + 1, count - 1) * step] -
          source[base + Math.max(i - radius, 0) * step];
      }
    }
  }
}

/** Soften by `radius` pixels (three box passes, close to a Gaussian blur). */
export function blur(image: Image, radius: number): Image {
  const r = Math.round(radius);
  if (!(r >= 0)) throw new Error("blur radius must be 0 or more");
  if (r === 0)
    return {
      width: image.width,
      height: image.height,
      data: Uint8Array.from(image.data),
    };
  const { width, height } = image;
  const a = premultiply(image);
  const b = new Float32Array(a.length);
  for (let pass = 0; pass < 3; pass++) {
    boxPass(a, b, width, height, 4, width * 4, r);
    boxPass(b, a, height, width, width * 4, 4, r);
  }
  return unpremultiply(a, width, height);
}

/**
 * Draw `top` over `base` with its top left corner at (`x`, `y`). The part
 * outside `base` is dropped. `opacity` 0 to 1 fades `top`.
 */
export function composite(
  base: Image,
  top: Image,
  x = 0,
  y = 0,
  opacity = 1,
): Image {
  const out: Image = {
    width: base.width,
    height: base.height,
    data: Uint8Array.from(base.data),
  };
  const left = Math.round(x);
  const upper = Math.round(y);
  const fade = clamp(opacity, 0, 1);
  for (
    let row = Math.max(0, -upper);
    row < top.height && upper + row < base.height;
    row++
  ) {
    for (
      let col = Math.max(0, -left);
      col < top.width && left + col < base.width;
      col++
    ) {
      const from = (row * top.width + col) * 4;
      const to = ((upper + row) * base.width + left + col) * 4;
      const over = (top.data[from + 3] / 255) * fade;
      if (over <= 0) continue;
      const under = (out.data[to + 3] / 255) * (1 - over);
      const alpha = over + under;
      for (let c = 0; c < 3; c++) {
        out.data[to + c] = Math.round(
          (top.data[from + c] * over + out.data[to + c] * under) / alpha,
        );
      }
      out.data[to + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

export interface ImageStats {
  width: number;
  height: number;
  /** Average color of the visible pixels, each channel 0 to 255. */
  meanColor: [number, number, number];
  /** Average brightness of the visible pixels, 0 (black) to 1 (white). */
  brightness: number;
  /** Share of the image that is not transparent, 0 to 1. */
  coverage: number;
}

/** Numbers to check an image by: average color, brightness, how much is visible. */
export function stats(image: Image): ImageStats {
  let r = 0;
  let g = 0;
  let b = 0;
  let alpha = 0;
  for (let i = 0; i < image.data.length; i += 4) {
    const a = image.data[i + 3] / 255;
    r += image.data[i] * a;
    g += image.data[i + 1] * a;
    b += image.data[i + 2] * a;
    alpha += a;
  }
  const mean = (value: number): number =>
    alpha > 0 ? Math.round(value / alpha) : 0;
  const meanColor: [number, number, number] = [mean(r), mean(g), mean(b)];
  return {
    width: image.width,
    height: image.height,
    meanColor,
    brightness: Math.round((luma(...meanColor) / 255) * 1000) / 1000,
    coverage: Math.round((alpha / (image.width * image.height)) * 1000) / 1000,
  };
}
