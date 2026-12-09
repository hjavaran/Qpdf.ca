import { describe, it, expect } from 'vitest';
import {
  IMAGE_KIND,
  binarize,
  bwRejectReason,
  bwTargetSize,
  convertToBw,
  despeckle,
  imageDpi,
  resampleGray,
  toLuminance,
} from '../js/utils/bw-threshold';

/** 1 when the packed 1-bit pixel at (x, y) is black. */
function black(bits: Uint8Array, width: number, x: number, y: number): number {
  const rowBytes = (width + 7) >> 3;
  return (bits[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1 ? 0 : 1;
}

/** Fraction of black pixels in a rectangle of a packed bitmap. */
function inkIn(
  bits: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): number {
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) n += black(bits, width, x, y);
  }
  return n / ((x1 - x0) * (y1 - y0));
}

/** A gray "page" with a background function and dark 3-px strokes. */
function page(
  width: number,
  height: number,
  background: (x: number, y: number) => number,
  strokes: [number, number, number, number][] = [],
  ink = 30
): Uint8Array {
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) gray[y * width + x] = background(x, y);
  }
  for (const [x0, y0, x1, y1] of strokes) {
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) gray[y * width + x] = ink;
    }
  }
  return gray;
}

describe('bwTargetSize', () => {
  it('keeps 200 to 300 DPI, reduces denser scans to 300', () => {
    expect(bwTargetSize(2550, 3300, 300, 300)).toEqual({
      width: 2550,
      height: 3300,
      dpi: 300,
    });
    expect(bwTargetSize(1700, 2200, 200, 200)?.width).toBe(1700);
    expect(bwTargetSize(5100, 6600, 600, 600)).toMatchObject({
      width: 2550,
      height: 3300,
      dpi: 300,
    });
  });

  it('doubles scans below 200 DPI, capped at 300', () => {
    expect(bwTargetSize(1020, 1320, 120, 120)).toMatchObject({
      width: 2040,
      height: 2640,
      dpi: 240,
    });
    expect(bwTargetSize(1275, 1650, 150, 150)).toMatchObject({
      width: 2550,
      dpi: 300,
    });
    expect(bwTargetSize(850, 1100, 100, 100)?.dpi).toBe(200);
  });

  it('skips scans below 100 DPI and bad input', () => {
    expect(bwTargetSize(612, 792, 72, 72)).toBeNull();
    expect(bwTargetSize(800, 1000, 300, 90)).toBeNull();
    expect(bwTargetSize(0, 10, 300, 300)).toBeNull();
    expect(bwTargetSize(10, 10, Infinity, 300)).toBeNull();
  });

  it('treats each axis on its own (fax-style 200 x 100 DPI)', () => {
    const size = bwTargetSize(1700, 1100, 200, 100);
    expect(size).toMatchObject({ width: 1700, height: 2200, dpi: 200 });
  });
});

describe('imageDpi', () => {
  it('divides pixels by the drawn size in inches', () => {
    expect(imageDpi(2550, 3300, [612, 0, 0, 792, 0, 0])).toEqual({
      dpiX: 300,
      dpiY: 300,
    });
  });

  it('measures along the image axes for rotated and flipped placements', () => {
    // Landscape pixels turned a quarter onto a portrait page.
    expect(imageDpi(3300, 2550, [0, 792, -612, 0, 612, 0])).toEqual({
      dpiX: 300,
      dpiY: 300,
    });
    expect(imageDpi(2550, 3300, [612, 0, 0, -792, 0, 792])).toEqual({
      dpiX: 300,
      dpiY: 300,
    });
  });

  it('honours /UserUnit', () => {
    expect(imageDpi(600, 600, [72, 0, 0, 72, 0, 0], 2).dpiX).toBe(300);
  });
});

describe('toLuminance', () => {
  it('converts RGB with Rec. 601 weights', () => {
    const gray = toLuminance({
      width: 3,
      height: 1,
      kind: IMAGE_KIND.RGB_24BPP,
      data: new Uint8Array([255, 0, 0, 0, 255, 0, 255, 255, 255]),
    });
    expect(Array.from(gray)).toEqual([76, 150, 255]);
  });

  it('composites transparent pixels over white', () => {
    const gray = toLuminance({
      width: 2,
      height: 1,
      kind: IMAGE_KIND.RGBA_32BPP,
      data: new Uint8Array([0, 0, 0, 0, 0, 0, 0, 255]),
    });
    expect(Array.from(gray)).toEqual([255, 0]);
  });

  it('unpacks 1-bit rows padded to whole bytes', () => {
    const gray = toLuminance({
      width: 10,
      height: 1,
      kind: IMAGE_KIND.GRAYSCALE_1BPP,
      data: new Uint8Array([0b10000000, 0b01000000]),
    });
    expect(Array.from(gray)).toEqual([255, 0, 0, 0, 0, 0, 0, 0, 0, 255]);
  });
});

describe('resampleGray', () => {
  it('averages areas when shrinking', () => {
    const src = new Uint8Array([0, 255, 0, 255, 0, 255, 0, 255]);
    expect(Array.from(resampleGray(src, 4, 2, 2, 1))).toEqual([128, 128]);
  });

  it('interpolates when enlarging and keeps flat areas flat', () => {
    const flat = new Uint8Array(4).fill(200);
    expect(Array.from(resampleGray(flat, 2, 2, 4, 4))).toEqual(
      new Array(16).fill(200)
    );
    const ramp = resampleGray(new Uint8Array([0, 200]), 2, 1, 4, 1);
    expect(Array.from(ramp)).toEqual([0, 50, 150, 200]);
  });
});

describe('binarize', () => {
  const W = 400;
  const H = 400;
  const dpi = 150;

  it('packs MSB first, 1 = white, rows padded to bytes', () => {
    const gray = page(10, 2, () => 250, [[0, 0, 1, 1]]);
    const { bits, width, height } = binarize(gray, 10, 2, 150);
    expect([width, height]).toEqual([10, 2]);
    expect(bits).toHaveLength(4);
    expect(bits[0]).toBe(0b01111111);
    expect(bits[2]).toBe(0xff);
    expect(black(bits, 10, 0, 0)).toBe(1);
    expect(black(bits, 10, 9, 1)).toBe(0);
  });

  it('keeps text black and paper white under uneven lighting', () => {
    // Paper from 250 down to 130 towards one corner, like a phone photo.
    const shade = (x: number, y: number) =>
      Math.round(250 - (120 * (x + y)) / (W + H));
    const strokes: [number, number, number, number][] = [
      [20, 20, 120, 23], // bright corner
      [280, 370, 380, 373], // dark corner
    ];
    const gray = page(W, H, shade, strokes, 0);
    // Text in the dark corner is darker than its own paper, not absolutely dark.
    for (const [x0, y0, x1, y1] of strokes) {
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          gray[y * W + x] = Math.round(shade(x, y) * 0.35);
        }
      }
    }
    const { bits, stats } = binarize(gray, W, H, dpi);
    expect(inkIn(bits, W, 20, 20, 120, 23)).toBe(1);
    expect(inkIn(bits, W, 280, 370, 380, 373)).toBe(1);
    expect(inkIn(bits, W, 300, 300, 400, 360)).toBe(0); // dark paper stays white
    expect(inkIn(bits, W, 0, 100, 400, 300)).toBe(0);
    expect(bwRejectReason(stats)).toBeNull();
  });

  it('turns light row shading white and keeps the text on it', () => {
    const shaded = (_x: number, y: number) => (y >= 100 && y < 140 ? 228 : 248);
    const gray = page(W, H, shaded, [[40, 115, 200, 118]]);
    const { bits } = binarize(gray, W, H, dpi);
    expect(inkIn(bits, W, 40, 115, 200, 118)).toBe(1);
    expect(inkIn(bits, W, 220, 100, 400, 140)).toBe(0);
  });

  it('keeps a large dark banner black with its white text white', () => {
    const banner = (_x: number, y: number) => (y >= 50 && y < 250 ? 40 : 245);
    const gray = page(W, H, banner, [[60, 140, 300, 146]], 250);
    const { bits } = binarize(gray, W, H, dpi);
    expect(inkIn(bits, W, 0, 60, 50, 240)).toBeGreaterThan(0.99);
    expect(inkIn(bits, W, 60, 140, 300, 146)).toBe(0);
  });

  it('flags a photograph-like image', () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const gray = page(W, H, () => Math.round(40 + random() * 200));
    expect(bwRejectReason(binarize(gray, W, H, dpi).stats)).toBe('photo');
  });
});

describe('despeckle', () => {
  it('whitens lone black pixels and keeps pairs, edges and dots of text', () => {
    // 12 x 4, all white, then: a lone pixel, a pair, a corner pixel and a
    // diagonal pair (neighbours by corner).
    const bits = new Uint8Array(2 * 4).fill(0xff);
    const set = (x: number, y: number) => {
      bits[y * 2 + (x >> 3)] &= ~(0x80 >> (x & 7));
    };
    set(2, 1);
    set(5, 1);
    set(6, 1);
    set(11, 3);
    set(8, 0);
    set(9, 1);
    despeckle(bits, 12, 4);
    expect(black(bits, 12, 2, 1)).toBe(0);
    expect(black(bits, 12, 11, 3)).toBe(0);
    expect(black(bits, 12, 5, 1)).toBe(1);
    expect(black(bits, 12, 6, 1)).toBe(1);
    expect(black(bits, 12, 8, 0)).toBe(1);
    expect(black(bits, 12, 9, 1)).toBe(1);
    expect(bits[1] & 0x0f).toBe(0x0f); // padding stays white
  });

  it('removes scanner noise when binarizing at 200 DPI and up', () => {
    const gray = page(200, 200, () => 245, [[40, 40, 120, 43]]);
    for (const [x, y] of [
      [10, 150],
      [100, 100],
      [170, 20],
    ]) {
      gray[y * 200 + x] = 120;
    }
    const at300 = binarize(gray, 200, 200, 300);
    expect(black(at300.bits, 200, 100, 100)).toBe(0);
    expect(inkIn(at300.bits, 200, 40, 40, 120, 43)).toBeGreaterThan(0.9);
    const at150 = binarize(gray, 200, 200, 150);
    expect(black(at150.bits, 200, 100, 100)).toBe(1);
  });
});

describe('convertToBw', () => {
  it('converts decoded RGB at its own resolution and skips coarse scans', () => {
    const data = new Uint8Array(300 * 300 * 3).fill(250);
    const image = { width: 300, height: 300, kind: IMAGE_KIND.RGB_24BPP, data };
    expect(convertToBw(image, 300, 300)).toMatchObject({
      width: 300,
      height: 300,
    });
    expect(convertToBw(image, 150, 150)).toMatchObject({
      width: 600,
      height: 600,
    });
    expect(convertToBw(image, 72, 72)).toBeNull();
  });
});
