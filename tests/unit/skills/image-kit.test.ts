/**
 * The image skill's kit: PNG decoding across color types, bit depths and
 * row filters, the encoder's round trip, `info()` on each format's header,
 * and every editing operation on small images built here.
 */
import { describe, it, expect, beforeAll, afterAll } from "@jest/globals";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as zlib from "node:zlib";

import * as kit from "../../../skills/image/kit.js";
import { getProjectRoot } from "../../../src/utils/path-utils.js";

const crc32 = (zlib as unknown as { crc32: (data: Uint8Array) => number })
  .crc32;

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function chunk(type: string, body: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, tail]);
}

/** A PNG from raw scanlines (each starting with its filter byte). */
function png(options: {
  width: number;
  height: number;
  depth: number;
  colorType: number;
  rows: number[][];
  palette?: number[];
  transparency?: number[];
  interlace?: number;
}): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(options.width, 0);
  header.writeUInt32BE(options.height, 4);
  header[8] = options.depth;
  header[9] = options.colorType;
  header[12] = options.interlace ?? 0;
  const parts = [Buffer.from(SIGNATURE), chunk("IHDR", header)];
  if (options.palette) parts.push(chunk("PLTE", Buffer.from(options.palette)));
  if (options.transparency)
    parts.push(chunk("tRNS", Buffer.from(options.transparency)));
  parts.push(chunk("IDAT", zlib.deflateSync(Buffer.from(options.rows.flat()))));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/** An image from rows of [r, g, b, a] pixels. */
function image(rows: number[][][]): kit.Image {
  return {
    width: rows[0].length,
    height: rows.length,
    data: Uint8Array.from(rows.flat(2)),
  };
}

/** The pixels of an image as rows of [r, g, b, a]. */
function pixels(img: kit.Image): number[][][] {
  const rows: number[][][] = [];
  for (let y = 0; y < img.height; y++) {
    const row: number[][] = [];
    for (let x = 0; x < img.width; x++) {
      const at = (y * img.width + x) * 4;
      row.push(Array.from(img.data.subarray(at, at + 4)));
    }
    rows.push(row);
  }
  return rows;
}

const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const WHITE = [255, 255, 255, 255];
const BLACK = [0, 0, 0, 255];
const CLEAR = [0, 0, 0, 0];

/** A 4x4 image where every pixel is different. */
function numbered(): kit.Image {
  const data = new Uint8Array(64);
  for (let i = 0; i < 16; i++) data.set([i * 10, 100 + i, 200 - i, 255], i * 4);
  return { width: 4, height: 4, data };
}

describe("image kit", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "image-kit-"));
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("the file itself", () => {
    // The code without its block comments (the header shows a usage example).
    const source = readFileSync(
      path.join(getProjectRoot(), "skills", "image", "kit.ts"),
      "utf-8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");

    it("imports only Node built-ins, so it loads from any directory", () => {
      const specifiers = [...source.matchAll(/from "([^"]+)"/g)].map(
        (m) => m[1],
      );
      expect(specifiers.length).toBeGreaterThan(0);
      expect(specifiers.filter((s) => !s.startsWith("node:"))).toEqual([]);
      expect(source).not.toMatch(/\bimport\(/);
      expect(source).not.toMatch(/\brequire\(/);
    });

    it("is synchronous throughout, so it has no top-level await", () => {
      expect(source).not.toMatch(/\bawait\b/);
      expect(source).not.toMatch(/\basync\b/);
    });
  });

  describe("encodePng and decodePng", () => {
    it("round-trips an image with transparency as RGBA", () => {
      const original = image([
        [RED, [10, 20, 30, 40], CLEAR],
        [GREEN, [250, 251, 252, 128], BLUE],
      ]);
      const bytes = kit.encodePng(original);
      expect(Array.from(bytes.subarray(0, 8))).toEqual(SIGNATURE);
      expect(bytes[24]).toBe(8);
      expect(bytes[25]).toBe(6);
      const decoded = kit.decodePng(bytes);
      expect(decoded.width).toBe(3);
      expect(decoded.height).toBe(2);
      expect(Array.from(decoded.data)).toEqual(Array.from(original.data));
    });

    it("writes an opaque image as RGB and reads it back the same", () => {
      const original = numbered();
      const bytes = kit.encodePng(original);
      expect(bytes[25]).toBe(2);
      expect(Array.from(kit.decodePng(bytes).data)).toEqual(
        Array.from(original.data),
      );
    });

    it("round-trips a larger image whose rows favor different filters", () => {
      const width = 37;
      const height = 23;
      const data = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const at = (y * width + x) * 4;
          data[at] = (x * 7 + y * 3) & 0xff;
          data[at + 1] = y % 2 ? (x * x) & 0xff : 200;
          data[at + 2] = ((x ^ y) * 31) & 0xff;
          data[at + 3] = y < 5 ? 255 : (x * 9) & 0xff;
        }
      }
      const decoded = kit.decodePng(kit.encodePng({ width, height, data }));
      expect(Buffer.from(decoded.data).equals(Buffer.from(data))).toBe(true);
    });

    it("writes chunks whose checksums are right", () => {
      const bytes = kit.encodePng(numbered());
      const types: string[] = [];
      for (let at = 8; at < bytes.length;) {
        const length = bytes.readUInt32BE(at);
        types.push(bytes.toString("latin1", at + 4, at + 8));
        expect(bytes.readUInt32BE(at + 8 + length)).toBe(
          crc32(bytes.subarray(at + 4, at + 8 + length)),
        );
        at += length + 12;
      }
      expect(types).toEqual(["IHDR", "IDAT", "IEND"]);
    });

    it("refuses image data that does not match the size", () => {
      expect(() =>
        kit.encodePng({ width: 2, height: 2, data: new Uint8Array(4) }),
      ).toThrow(/does not match/);
    });

    it("reads 8-bit grey", () => {
      const decoded = kit.decodePng(
        png({
          width: 2,
          height: 1,
          depth: 8,
          colorType: 0,
          rows: [[0, 0, 200]],
        }),
      );
      expect(pixels(decoded)).toEqual([[BLACK, [200, 200, 200, 255]]]);
    });

    it("reads 1-bit grey packed eight pixels to a byte", () => {
      const decoded = kit.decodePng(
        png({
          width: 10,
          height: 1,
          depth: 1,
          colorType: 0,
          rows: [[0, 0b10100000, 0b01000000]],
        }),
      );
      expect(pixels(decoded)[0].map((p) => p[0])).toEqual([
        255, 0, 255, 0, 0, 0, 0, 0, 0, 255,
      ]);
    });

    it("reads 4-bit grey scaled to the full range", () => {
      const decoded = kit.decodePng(
        png({
          width: 3,
          height: 1,
          depth: 4,
          colorType: 0,
          rows: [[0, 0x0f, 0x80]],
        }),
      );
      expect(pixels(decoded)[0].map((p) => p[0])).toEqual([0, 255, 136]);
    });

    it("reads 16-bit grey and RGB by their high byte", () => {
      const grey = kit.decodePng(
        png({
          width: 1,
          height: 1,
          depth: 16,
          colorType: 0,
          rows: [[0, 0x80, 0x01]],
        }),
      );
      expect(pixels(grey)).toEqual([[[128, 128, 128, 255]]]);
      const rgb = kit.decodePng(
        png({
          width: 1,
          height: 1,
          depth: 16,
          colorType: 2,
          rows: [[0, 0xff, 0xff, 0x40, 0x00, 0x00, 0x09]],
        }),
      );
      expect(pixels(rgb)).toEqual([[[255, 64, 0, 255]]]);
    });

    it("reads grey with alpha", () => {
      const decoded = kit.decodePng(
        png({
          width: 2,
          height: 1,
          depth: 8,
          colorType: 4,
          rows: [[0, 90, 255, 30, 0]],
        }),
      );
      expect(pixels(decoded)).toEqual([
        [
          [90, 90, 90, 255],
          [30, 30, 30, 0],
        ],
      ]);
    });

    it("reads a 2-bit palette with per-entry transparency", () => {
      const decoded = kit.decodePng(
        png({
          width: 4,
          height: 1,
          depth: 2,
          colorType: 3,
          palette: [255, 0, 0, 0, 255, 0, 0, 0, 255],
          transparency: [255, 100],
          rows: [[0, 0b00011000]],
        }),
      );
      expect(pixels(decoded)).toEqual([[RED, [0, 255, 0, 100], BLUE, RED]]);
    });

    it("makes the one named color of an RGB or grey file transparent", () => {
      const rgb = kit.decodePng(
        png({
          width: 2,
          height: 1,
          depth: 8,
          colorType: 2,
          transparency: [0, 255, 0, 0, 0, 0],
          rows: [[0, 255, 0, 0, 0, 0, 255]],
        }),
      );
      expect(pixels(rgb)).toEqual([[[255, 0, 0, 0], BLUE]]);
      const grey = kit.decodePng(
        png({
          width: 2,
          height: 1,
          depth: 8,
          colorType: 0,
          transparency: [0, 7],
          rows: [[0, 7, 8]],
        }),
      );
      expect(pixels(grey)[0].map((p) => p[3])).toEqual([0, 255]);
    });

    it.each([
      ["sub", 1, [10, 10, 10]],
      ["up", 2, [5, 5, 5]],
      ["average", 3, [10, 8, 8]],
      ["paeth", 4, [5, 5, 5]],
    ])("undoes the %s row filter", (_name, filter, filtered) => {
      const first = filter === 1 ? [1, 10, 10, 10] : [0, 10, 20, 30];
      const rows = filter === 1 ? [first] : [first, [filter, ...filtered]];
      const decoded = kit.decodePng(
        png({ width: 3, height: rows.length, depth: 8, colorType: 0, rows }),
      );
      const last = pixels(decoded)[rows.length - 1].map((p) => p[0]);
      expect(last).toEqual(filter === 1 ? [10, 20, 30] : [15, 25, 35]);
    });

    it("joins pixel data split over several chunks", () => {
      const whole = kit.encodePng(numbered());
      const at = 8 + 25;
      const length = whole.readUInt32BE(at);
      const body = whole.subarray(at + 8, at + 8 + length);
      const split = Buffer.concat([
        whole.subarray(0, at),
        chunk("IDAT", body.subarray(0, 5)),
        chunk("tEXt", Buffer.from("note\0ignored")),
        chunk("IDAT", body.subarray(5)),
        chunk("IEND", Buffer.alloc(0)),
      ]);
      expect(Array.from(kit.decodePng(split).data)).toEqual(
        Array.from(numbered().data),
      );
    });

    it("says so when the bytes are not a PNG", () => {
      expect(() => kit.decodePng(Buffer.from("GIF89a..........."))).toThrow(
        /not a PNG/,
      );
      expect(() => kit.decodePng(new Uint8Array(0))).toThrow(/not a PNG/);
    });

    it("refuses an interlaced file with a way forward", () => {
      const bytes = png({
        width: 1,
        height: 1,
        depth: 8,
        colorType: 0,
        rows: [[0, 1]],
        interlace: 1,
      });
      expect(() => kit.decodePng(bytes)).toThrow(/interlaced/);
    });

    it("refuses a header that claims more pixels than the limit before inflating", () => {
      const bytes = png({
        width: 100_000,
        height: 100_000,
        depth: 8,
        colorType: 6,
        rows: [[0]],
      });
      expect(() => kit.decodePng(bytes)).toThrow(/pixel limit/);
    });

    it("reports pixel data that is short, oversized or damaged", () => {
      const short = png({
        width: 4,
        height: 4,
        depth: 8,
        colorType: 0,
        rows: [[0, 1, 2, 3, 4]],
      });
      expect(() => kit.decodePng(short)).toThrow(/cut short/);
      const big = png({
        width: 1,
        height: 1,
        depth: 8,
        colorType: 0,
        rows: [new Array(100_000).fill(0)],
      });
      expect(() => kit.decodePng(big)).toThrow(/damaged/);
      const badFilter = png({
        width: 1,
        height: 1,
        depth: 8,
        colorType: 0,
        rows: [[9, 1]],
      });
      expect(() => kit.decodePng(badFilter)).toThrow(/damaged/);
      const whole = kit.encodePng(numbered());
      expect(() => kit.decodePng(whole.subarray(0, 50))).toThrow(
        /cut short|missing/,
      );
    });

    it("reads and writes files", () => {
      const file = path.join(dir, "round-trip.png");
      expect(kit.writePng(file, numbered())).toBe(file);
      expect(Array.from(kit.readPng(file).data)).toEqual(
        Array.from(numbered().data),
      );
    });
  });

  describe("info", () => {
    function write(name: string, bytes: Uint8Array): string {
      const file = path.join(dir, name);
      writeFileSync(file, bytes);
      return file;
    }

    it("measures a PNG", () => {
      const bytes = kit.encodePng(kit.create(31, 17, [1, 2, 3]));
      expect(kit.info(write("a.png", bytes))).toEqual({
        format: "png",
        width: 31,
        height: 17,
        bytes: bytes.length,
      });
    });

    it("measures a JPEG past its leading segments", () => {
      const bytes = Buffer.concat([
        Buffer.from([0xff, 0xd8]),
        Buffer.from([0xff, 0xe0, 0x00, 0x10]),
        Buffer.alloc(14),
        Buffer.from([0xff, 0xdb, 0x00, 0x04, 0xff, 0xc0]),
        Buffer.from([0xff, 0xc2, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80]),
        Buffer.alloc(12),
      ]);
      expect(kit.info(write("a.jpg", bytes))).toMatchObject({
        format: "jpeg",
        width: 640,
        height: 480,
      });
    });

    it("measures a GIF", () => {
      const bytes = Buffer.concat([
        Buffer.from("GIF89a"),
        Buffer.from([0x40, 0x01, 0xf0, 0x00, 0]),
      ]);
      expect(kit.info(write("a.gif", bytes))).toMatchObject({
        format: "gif",
        width: 320,
        height: 240,
      });
    });

    it("measures each kind of WebP", () => {
      const riff = (kind: string, rest: number[]): Buffer =>
        Buffer.concat([
          Buffer.from("RIFF"),
          Buffer.alloc(4),
          Buffer.from("WEBP"),
          Buffer.from(kind),
          Buffer.alloc(4),
          Buffer.from(rest),
          Buffer.alloc(8),
        ]);
      const extended = riff(
        "VP8X",
        [0, 0, 0, 0, 0xff, 0x03, 0x00, 0xff, 0x01, 0x00],
      );
      expect(kit.info(write("x.webp", extended))).toMatchObject({
        format: "webp",
        width: 1024,
        height: 512,
      });
      // 14 bits of width - 1, then 14 bits of height - 1, low bits first.
      const bits = 799 | (599 << 14);
      const lossless = riff("VP8L", [
        0x2f,
        bits & 0xff,
        (bits >> 8) & 0xff,
        (bits >> 16) & 0xff,
        (bits >> 24) & 0xff,
      ]);
      expect(kit.info(write("l.webp", lossless))).toMatchObject({
        format: "webp",
        width: 800,
        height: 600,
      });
      const lossy = riff(
        "VP8 ",
        [0, 0, 0, 0x9d, 0x01, 0x2a, 0x00, 0x01, 0x80, 0x00],
      );
      expect(kit.info(write("y.webp", lossy))).toMatchObject({
        format: "webp",
        width: 256,
        height: 128,
      });
    });

    it("refuses a file that is none of those", () => {
      expect(() =>
        kit.info(write("a.txt", Buffer.from("just some text, not a picture"))),
      ).toThrow(/not a PNG, JPEG, WebP or GIF/);
      expect(() => kit.info(write("empty.bin", Buffer.alloc(0)))).toThrow(
        /not a PNG/,
      );
    });
  });

  describe("create", () => {
    it("fills with a color, transparent by default, opaque when alpha is left out", () => {
      expect(pixels(kit.create(1, 2))).toEqual([[CLEAR], [CLEAR]]);
      expect(pixels(kit.create(2, 1, [9, 8, 7]))).toEqual([
        [
          [9, 8, 7, 255],
          [9, 8, 7, 255],
        ],
      ]);
      expect(pixels(kit.create(1, 1, [9, 8, 7, 6]))).toEqual([[[9, 8, 7, 6]]]);
    });

    it.each([
      [0, 4],
      [4, -1],
      [2.5, 4],
      [Number.NaN, 4],
    ])("refuses a size of %p x %p", (width, height) => {
      expect(() => kit.create(width, height)).toThrow(/whole numbers/);
    });

    it("refuses more pixels than the limit", () => {
      expect(() => kit.create(10_000, 10_000)).toThrow(/pixel limit/);
    });
  });

  describe("geometry", () => {
    it("crops a rectangle and leaves the source alone", () => {
      const source = numbered();
      const before = Array.from(source.data);
      const cut = kit.crop(source, 1, 2, 2, 2);
      expect(cut.width).toBe(2);
      expect(cut.height).toBe(2);
      expect(pixels(cut)).toEqual([
        [pixels(source)[2][1], pixels(source)[2][2]],
        [pixels(source)[3][1], pixels(source)[3][2]],
      ]);
      expect(Array.from(source.data)).toEqual(before);
    });

    it("refuses a crop that does not fit", () => {
      expect(() => kit.crop(numbered(), 3, 0, 2, 2)).toThrow(
        /does not fit inside 4x4/,
      );
      expect(() => kit.crop(numbered(), -1, 0, 2, 2)).toThrow(/does not fit/);
      expect(() => kit.crop(numbered(), 0, 0, 0, 2)).toThrow(/does not fit/);
    });

    it("crops the largest centered square", () => {
      const wide = kit.create(6, 4, [1, 1, 1]);
      wide.data.set(RED, 1 * 4);
      const square = kit.cropSquare(wide);
      expect([square.width, square.height]).toEqual([4, 4]);
      expect(pixels(square)[0][0]).toEqual(RED);
      const tall = kit.cropSquare(kit.create(3, 9, [1, 1, 1]));
      expect([tall.width, tall.height]).toEqual([3, 3]);
    });

    it("shrinks by averaging the pixels each new pixel covers", () => {
      const source = image([
        [RED, RED, BLUE, BLUE],
        [RED, RED, BLUE, BLUE],
        [WHITE, BLACK, GREEN, GREEN],
        [BLACK, WHITE, GREEN, GREEN],
      ]);
      expect(pixels(kit.resize(source, 2, 2))).toEqual([
        [RED, BLUE],
        [[128, 128, 128, 255], GREEN],
      ]);
    });

    it("shrinks by a ratio that is not a whole number", () => {
      const source = image([[BLACK, BLACK, BLACK, WHITE, WHITE, WHITE]]);
      const small = kit.resize(source, 4, 1);
      expect(pixels(small)[0].map((p) => p[0])).toEqual([0, 0, 255, 255]);
      const three = kit.resize(image([[BLACK, WHITE, BLACK, WHITE]]), 3, 1);
      expect(pixels(three)[0].map((p) => p[0])).toEqual([64, 128, 191]);
    });

    it("grows by blending and keeps a flat color flat", () => {
      const flat = kit.resize(kit.create(3, 2, [40, 80, 120, 200]), 7, 5);
      expect([flat.width, flat.height]).toEqual([7, 5]);
      for (const row of pixels(flat)) {
        for (const pixel of row) expect(pixel).toEqual([40, 80, 120, 200]);
      }
      const ramp = kit.resize(image([[BLACK, WHITE]]), 4, 1);
      expect(pixels(ramp)[0].map((p) => p[0])).toEqual([0, 64, 191, 255]);
    });

    it("keeps the proportions when the height is left out", () => {
      const out = kit.resize(
        kit.create(8, 4, RED as [number, number, number, number]),
        4,
      );
      expect([out.width, out.height]).toEqual([4, 2]);
      const thin = kit.resize(kit.create(100, 1), 10);
      expect([thin.width, thin.height]).toEqual([10, 1]);
    });

    it("does not let the color of transparent pixels bleed in", () => {
      const out = kit.resize(image([[RED, [0, 255, 0, 0]]]), 1, 1);
      expect(pixels(out)).toEqual([[[255, 0, 0, 128]]]);
    });

    it("refuses a size that is not a whole positive number", () => {
      expect(() => kit.resize(numbered(), 0)).toThrow(/whole numbers/);
      expect(() => kit.resize(numbered(), 4, -2)).toThrow(/whole numbers/);
    });

    it("mirrors in each direction", () => {
      const source = image([
        [RED, GREEN],
        [BLUE, WHITE],
      ]);
      expect(pixels(kit.flip(source, "horizontal"))).toEqual([
        [GREEN, RED],
        [WHITE, BLUE],
      ]);
      expect(pixels(kit.flip(source, "vertical"))).toEqual([
        [BLUE, WHITE],
        [RED, GREEN],
      ]);
      expect(() => kit.flip(source, "sideways" as never)).toThrow(/horizontal/);
    });

    it("turns clockwise by quarter turns", () => {
      const source = image([[RED, GREEN, BLUE]]);
      expect(pixels(kit.rotate90(source))).toEqual([[RED], [GREEN], [BLUE]]);
      expect(pixels(kit.rotate90(source, 2))).toEqual([[BLUE, GREEN, RED]]);
      expect(pixels(kit.rotate90(source, -1))).toEqual([
        [BLUE],
        [GREEN],
        [RED],
      ]);
      expect(pixels(kit.rotate90(source, 3))).toEqual(
        pixels(kit.rotate90(source, -1)),
      );
      expect(pixels(kit.rotate90(numbered(), 4))).toEqual(pixels(numbered()));
      expect(pixels(kit.rotate90(kit.rotate90(numbered()), -1))).toEqual(
        pixels(numbered()),
      );
      expect(() => kit.rotate90(source, 0.5)).toThrow(/whole number/);
    });

    it("pads all sides or each side", () => {
      const all = kit.pad(image([[RED]]), 1);
      expect(pixels(all)).toEqual([
        [CLEAR, CLEAR, CLEAR],
        [CLEAR, RED, CLEAR],
        [CLEAR, CLEAR, CLEAR],
      ]);
      const some = kit.pad(image([[RED]]), { left: 2, bottom: 1 }, [0, 0, 255]);
      expect(pixels(some)).toEqual([
        [BLUE, BLUE, RED],
        [BLUE, BLUE, BLUE],
      ]);
      expect(() => kit.pad(image([[RED]]), -1)).toThrow(/0 or more/);
    });
  });

  describe("color and effects", () => {
    it("masks to a centered circle with a soft edge", () => {
      const source = kit.create(16, 16, [10, 20, 30]);
      const round = kit.circleMask(source);
      const alpha = (x: number, y: number): number =>
        round.data[(y * 16 + x) * 4 + 3];
      expect(alpha(0, 0)).toBe(0);
      expect(alpha(15, 15)).toBe(0);
      expect(alpha(8, 8)).toBe(255);
      expect(alpha(0, 8)).toBeGreaterThan(0);
      expect(alpha(8, 15)).toBeGreaterThan(0);
      const partial = Array.from(
        { length: 256 },
        (_, i) => round.data[i * 4 + 3],
      ).filter((a) => a > 0 && a < 255);
      expect(partial.length).toBeGreaterThan(8);
      expect(Array.from(round.data.subarray(0, 3))).toEqual([10, 20, 30]);
      expect(source.data[3]).toBe(255);
      // The visible share is close to a circle's share of its square.
      expect(kit.stats(round).coverage).toBeGreaterThan(0.74);
      expect(kit.stats(round).coverage).toBeLessThan(0.82);
    });

    it("turns colors to grey by how bright they look, keeping alpha", () => {
      const grey = kit.grayscale(image([[RED, GREEN, [0, 0, 255, 77], WHITE]]));
      expect(pixels(grey)).toEqual([
        [[54, 54, 54, 255], [182, 182, 182, 255], [18, 18, 18, 77], WHITE],
      ]);
    });

    it("adjusts brightness, contrast and saturation as multipliers", () => {
      const source = image([[[100, 50, 200, 90]]]);
      expect(pixels(kit.adjust(source, {}))).toEqual(pixels(source));
      expect(pixels(kit.adjust(source, { brightness: 2 }))).toEqual([
        [[200, 100, 255, 90]],
      ]);
      expect(pixels(kit.adjust(source, { contrast: 0 }))).toEqual([
        [[128, 128, 128, 90]],
      ]);
      expect(pixels(kit.adjust(source, { contrast: 2 }))).toEqual([
        [[73, 0, 255, 90]],
      ]);
      const vivid = pixels(kit.adjust(source, { saturation: 2 }))[0][0];
      expect(vivid[2]).toBe(255);
      expect(vivid[1]).toBeLessThan(50);
      expect(source.data[0]).toBe(100);
    });

    it("refuses a negative or non-numeric adjustment", () => {
      expect(() => kit.adjust(numbered(), { brightness: -1 })).toThrow(
        /brightness/,
      );
      expect(() => kit.adjust(numbered(), { contrast: "2" as never })).toThrow(
        /contrast/,
      );
    });

    it("blurs: a flat color stays flat and a point spreads evenly", () => {
      const flat = kit.blur(kit.create(6, 5, [40, 80, 120, 200]), 2);
      for (const row of pixels(flat)) {
        for (const pixel of row) expect(pixel).toEqual([40, 80, 120, 200]);
      }

      const point = kit.create(15, 15, [0, 0, 0]);
      point.data.set(WHITE, (7 * 15 + 7) * 4);
      const soft = kit.blur(point, 1);
      const at = (x: number, y: number): number => soft.data[(y * 15 + x) * 4];
      expect(at(7, 7)).toBeLessThan(255);
      expect(at(7, 7)).toBeGreaterThan(at(8, 7));
      expect(at(8, 7)).toBeGreaterThan(at(9, 7));
      expect(at(8, 7)).toBe(at(6, 7));
      expect(at(7, 8)).toBe(at(8, 7));
      expect(at(0, 0)).toBe(0);
      expect(point.data[(7 * 15 + 7) * 4]).toBe(255);
    });

    it("blur of 0 is an equal copy, and a negative radius is refused", () => {
      const source = numbered();
      const copy = kit.blur(source, 0);
      expect(copy).not.toBe(source);
      expect(copy.data).not.toBe(source.data);
      expect(Array.from(copy.data)).toEqual(Array.from(source.data));
      expect(() => kit.blur(source, -2)).toThrow(/0 or more/);
    });

    it("blur does not pull color out of transparent pixels", () => {
      const source = image([[RED, [0, 255, 0, 0], [0, 255, 0, 0]]]);
      const soft = kit.blur(source, 1);
      for (const pixel of pixels(soft)[0]) {
        if (pixel[3] > 0) expect(pixel.slice(0, 3)).toEqual([255, 0, 0]);
      }
    });

    it("draws one image over another", () => {
      const base = kit.create(3, 3, [0, 0, 255]);
      const over = kit.composite(base, image([[RED]]), 1, 1);
      expect(pixels(over)[1]).toEqual([BLUE, RED, BLUE]);
      expect(pixels(over)[0]).toEqual([BLUE, BLUE, BLUE]);
      expect(pixels(base)[1][1]).toEqual(BLUE);
    });

    it("blends by the top image's alpha and the opacity", () => {
      const base = kit.create(1, 1, [0, 0, 255]);
      expect(pixels(kit.composite(base, image([[RED]]), 0, 0, 0.5))).toEqual([
        [[128, 0, 128, 255]],
      ]);
      expect(pixels(kit.composite(base, image([[[255, 0, 0, 51]]])))).toEqual([
        [[51, 0, 204, 255]],
      ]);
      expect(pixels(kit.composite(base, image([[RED]]), 0, 0, 0))).toEqual([
        [BLUE],
      ]);
    });

    it("keeps the top image's color over a transparent base", () => {
      const out = kit.composite(
        kit.create(1, 1),
        image([[[200, 100, 50, 128]]]),
      );
      expect(pixels(out)).toEqual([[[200, 100, 50, 128]]]);
    });

    it("drops the part of the top image that falls outside", () => {
      const base = kit.create(2, 2, [0, 0, 255]);
      const top = kit.create(2, 2, [255, 0, 0]);
      expect(pixels(kit.composite(base, top, -1, -1))).toEqual([
        [RED, BLUE],
        [BLUE, BLUE],
      ]);
      expect(pixels(kit.composite(base, top, 1, 1))).toEqual([
        [BLUE, BLUE],
        [BLUE, RED],
      ]);
      expect(pixels(kit.composite(base, top, 5, 5))).toEqual(pixels(base));
      expect(pixels(kit.composite(base, top, -9, 0))).toEqual(pixels(base));
    });

    it("reports average color, brightness and coverage", () => {
      expect(kit.stats(image([[WHITE, BLACK]]))).toEqual({
        width: 2,
        height: 1,
        meanColor: [128, 128, 128],
        brightness: 0.502,
        coverage: 1,
      });
      expect(kit.stats(image([[RED, [0, 255, 0, 0]]]))).toEqual({
        width: 2,
        height: 1,
        meanColor: [255, 0, 0],
        brightness: 0.213,
        coverage: 0.5,
      });
      expect(kit.stats(kit.create(2, 2))).toMatchObject({
        meanColor: [0, 0, 0],
        brightness: 0,
        coverage: 0,
      });
    });
  });

  it("makes an avatar end to end: crop, resize, mask, write, read back", () => {
    const source = kit.create(48, 32, [200, 60, 20]);
    const file = kit.writePng(
      path.join(dir, "avatar.png"),
      kit.circleMask(kit.resize(kit.cropSquare(source), 16)),
    );
    expect(kit.info(file)).toMatchObject({
      format: "png",
      width: 16,
      height: 16,
    });
    const back = kit.readPng(file);
    expect(
      Array.from(back.data.subarray((8 * 16 + 8) * 4, (8 * 16 + 8) * 4 + 4)),
    ).toEqual([200, 60, 20, 255]);
    expect(back.data[3]).toBe(0);
  });
});
