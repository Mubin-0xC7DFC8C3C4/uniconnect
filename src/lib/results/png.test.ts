/**
 * PNG codec round-trip (Phase 2 Stage A, result extraction support).
 *
 * The extractor renders Result PDF pages with pdftoppm and decodes the
 * PNGs with this minimal codec — decode -> rotate -> crop -> encode ->
 * decode must preserve pixels exactly.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decodePng,
  encodePngGray,
  rotateCcw,
  crop,
  darkPixelCount,
  type GrayImage,
} from "./png.ts";

function makeImage(width: number, height: number, fn: (x: number, y: number) => number): GrayImage {
  const data = Buffer.alloc(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data[y * width + x] = fn(x, y);
  }
  return { width, height, data };
}

describe("PNG codec", () => {
  it("encodes and decodes a grayscale image losslessly", () => {
    const img = makeImage(13, 7, (x, y) => (x * 37 + y * 11) % 256);
    const back = decodePng(encodePngGray(img));
    assert.equal(back.width, 13);
    assert.equal(back.height, 7);
    assert.deepEqual([...back.data], [...img.data]);
  });

  it("rotateCcw matches the PIL convention (90° counter-clockwise)", () => {
    // 3x2 image: rows [1 2 3] / [4 5 6]. CCW -> 2x3 rows [3 6] / [2 5] / [1 4].
    const img = makeImage(3, 2, (x, y) => y * 3 + x + 1);
    const r = rotateCcw(img, 1);
    assert.equal(r.width, 2);
    assert.equal(r.height, 3);
    assert.deepEqual([...r.data], [3, 6, 2, 5, 1, 4]);
    // Four CCW turns return the original.
    let four = img;
    for (let i = 0; i < 4; i += 1) four = rotateCcw(four, 1);
    assert.deepEqual([...four.data], [...img.data]);
    // 0 turns is the identity.
    assert.deepEqual([...rotateCcw(img, 0).data], [...img.data]);
  });

  it("crop extracts the right window and darkPixelCount counts ink", () => {
    const img = makeImage(10, 10, (x, y) => (x < 5 && y < 5 ? 0 : 255));
    // crop(x0, y0, x1, y1) with x1/y1 exclusive: a 4x4 window.
    const c = crop(img, 2, 2, 6, 6);
    assert.equal(c.width, 4);
    assert.equal(c.height, 4);
    assert.equal(darkPixelCount(c, 0, 0, c.width, c.height), 9); // 3x3 dark corner survives the crop
    assert.equal(darkPixelCount(img, 0, 0, img.width, img.height), 25);
    const white = makeImage(4, 4, () => 255);
    assert.equal(darkPixelCount(white, 0, 0, white.width, white.height), 0);
  });

  it("decode -> rotate -> crop -> encode -> decode preserves pixels", () => {
    const img = makeImage(20, 12, (x, y) => (x * 13 + y * 29) % 256);
    const rotated = rotateCcw(decodePng(encodePngGray(img)), 1);
    const cropped = crop(rotated, 2, 3, 6, 5); // 4x2 window (x1/y1 exclusive)
    const back = decodePng(encodePngGray(cropped));
    assert.equal(back.width, 4);
    assert.equal(back.height, 2);
    assert.deepEqual([...back.data], [...cropped.data]);
  });
});
