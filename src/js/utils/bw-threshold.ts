// Black-and-white conversion of scanned pages: the pixel maths.
//
// Pure functions with no DOM, pdf.js or pdf-lib dependency, so they run in
// the conversion worker and in unit tests alike. The method is background
// normalisation: the paper's brightness is estimated with a heavy blur and
// every pixel is compared with it, so uneven lighting (phone photos, shadows
// near a book's spine) does not turn whole regions black, and light shading
// behind table rows turns white while the text on it stays black.

/** pdf.js ImageKind values for decoded image data. */
export const IMAGE_KIND = {
  GRAYSCALE_1BPP: 1,
  RGB_24BPP: 2,
  RGBA_32BPP: 3,
} as const;

export interface DecodedImage {
  width: number;
  height: number;
  kind: number;
  data: Uint8Array | Uint8ClampedArray;
}

/** Highest resolution kept; denser scans are downsampled first. */
export const BW_MAX_DPI = 300;
/** Scans below this are doubled before thresholding (see bwTargetSize). */
export const BW_UPSAMPLE_BELOW_DPI = 200;
/** Scans below this are too coarse to threshold legibly and are skipped. */
export const BW_MIN_DPI = 100;
/**
 * Ink where a pixel is darker than this fraction of the paper around it.
 * The cut sits halfway between the paper and the darkest ink nearby, kept
 * within these bounds: near strong (dark) print it is low, so the blur halo
 * around blurry strokes stays white and letters keep their holes; near faint
 * print it rises, so light text is not lost.
 */
export const BW_INK_RATIO_MIN = 0.7;
export const BW_INK_RATIO_MAX = 0.82;
/** Also ink where darker than this fraction of the page's paper level. */
export const BW_DARK_FLOOR = 0.4;

export interface BwSize {
  width: number;
  height: number;
  /** Resolution of the output, in pixels per inch (the lower axis). */
  dpi: number;
}

/**
 * Output size for an image of `width` x `height` pixels drawn at `dpiX` x
 * `dpiY`. Above 300 DPI it is reduced to 300. Below 200 DPI it is doubled
 * (capped at 300): thresholding a smoothly enlarged image gives cleaner glyph
 * edges than thresholding the coarse original, and small print stays
 * readable. Below 100 DPI there is too little detail left: null (skip).
 */
export function bwTargetSize(
  width: number,
  height: number,
  dpiX: number,
  dpiY: number
): BwSize | null {
  if (
    !(width > 0 && height > 0 && Number.isFinite(dpiX) && Number.isFinite(dpiY))
  ) {
    return null;
  }
  const lowest = Math.min(dpiX, dpiY);
  if (!(lowest >= BW_MIN_DPI - 0.5)) return null;
  const axis = (pixels: number, dpi: number) => {
    let target = Math.min(dpi, BW_MAX_DPI);
    if (dpi < BW_UPSAMPLE_BELOW_DPI) target = Math.min(dpi * 2, BW_MAX_DPI);
    return Math.max(1, Math.round((pixels * target) / dpi));
  };
  const outW = axis(width, dpiX);
  const outH = axis(height, dpiY);
  return {
    width: outW,
    height: outH,
    dpi: Math.min((outW / width) * dpiX, (outH / height) * dpiY),
  };
}

/**
 * Effective resolution of an image drawn with the PDF matrix
 * [a b c d e f] (unit square to user space), in pixels per inch along the
 * image's own axes. `userUnit` is the page's /UserUnit (1 for nearly all).
 */
export function imageDpi(
  width: number,
  height: number,
  matrix: readonly number[],
  userUnit = 1
): { dpiX: number; dpiY: number } {
  const [a, b, c, d] = matrix;
  const inchesX = (Math.hypot(a, b) * userUnit) / 72;
  const inchesY = (Math.hypot(c, d) * userUnit) / 72;
  return {
    dpiX: inchesX > 0 ? width / inchesX : Infinity,
    dpiY: inchesY > 0 ? height / inchesY : Infinity,
  };
}

/**
 * 8-bit luminance (Rec. 601) of decoded image data. Transparent pixels are
 * composited over white, as on a white page.
 */
export function toLuminance(image: DecodedImage): Uint8Array {
  const { width, height, kind, data } = image;
  const n = width * height;
  const gray = new Uint8Array(n);
  if (kind === IMAGE_KIND.RGB_24BPP) {
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      gray[i] =
        (data[j] * 299 + data[j + 1] * 587 + data[j + 2] * 114 + 500) / 1000;
    }
  } else if (kind === IMAGE_KIND.RGBA_32BPP) {
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const y = (data[j] * 299 + data[j + 1] * 587 + data[j + 2] * 114) / 1000;
      const a = data[j + 3];
      gray[i] = (y * a + 255 * (255 - a) + 127) / 255;
    }
  } else if (kind === IMAGE_KIND.GRAYSCALE_1BPP) {
    const rowBytes = (width + 7) >> 3;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const bit = (data[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
        gray[y * width + x] = bit ? 255 : 0;
      }
    }
  } else {
    throw new Error(`Unsupported image kind ${kind}`);
  }
  return gray;
}

/** Resamples one axis: area average when shrinking, linear when enlarging. */
function resampleWeights(
  from: number,
  to: number
): { start: Int32Array; count: Int32Array; weights: Float32Array } {
  const scale = to / from;
  const start = new Int32Array(to);
  const count = new Int32Array(to);
  const lists: number[][] = [];
  let total = 0;
  for (let i = 0; i < to; i++) {
    const w: number[] = [];
    if (scale < 1) {
      // Area average over the source span [i/scale, (i+1)/scale).
      const s0 = i / scale;
      const s1 = (i + 1) / scale;
      const first = Math.floor(s0);
      const last = Math.min(from - 1, Math.ceil(s1) - 1);
      for (let s = first; s <= last; s++) {
        w.push(Math.min(s + 1, s1) - Math.max(s, s0));
      }
      start[i] = first;
    } else {
      // Linear interpolation between the two nearest source samples.
      const centre = Math.min(from - 1, Math.max(0, (i + 0.5) / scale - 0.5));
      const first = Math.min(from - 2, Math.floor(centre));
      if (from === 1) {
        start[i] = 0;
        w.push(1);
      } else {
        const t = centre - first;
        start[i] = first;
        w.push(1 - t, t);
      }
    }
    const sum = w.reduce((p, q) => p + q, 0);
    lists.push(w.map((v) => v / sum));
    count[i] = w.length;
    total += w.length;
  }
  const weights = new Float32Array(total);
  let k = 0;
  for (const w of lists) for (const v of w) weights[k++] = v;
  return { start, count, weights };
}

/** Resizes an 8-bit gray image (separable; box filter down, linear up). */
export function resampleGray(
  src: Uint8Array,
  width: number,
  height: number,
  outW: number,
  outH: number
): Uint8Array {
  if (outW === width && outH === height) return src;
  const hx = resampleWeights(width, outW);
  const mid = new Uint8Array(outW * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let k = 0;
    for (let x = 0; x < outW; x++) {
      let v = 0;
      const s = hx.start[x];
      for (let j = 0; j < hx.count[x]; j++)
        v += src[row + s + j] * hx.weights[k++];
      mid[y * outW + x] = v + 0.5;
    }
  }
  const vy = resampleWeights(height, outH);
  const out = new Uint8Array(outW * outH);
  let k = 0;
  for (let y = 0; y < outH; y++) {
    const s = vy.start[y];
    const c = vy.count[y];
    for (let x = 0; x < outW; x++) {
      let v = 0;
      for (let j = 0; j < c; j++)
        v += mid[(s + j) * outW + x] * vy.weights[k + j];
      out[y * outW + x] = v + 0.5;
    }
    k += c;
  }
  return out;
}

/** In-place box blur of one line of `n` samples (edges clamped). */
function boxBlurLine(
  buf: Float32Array,
  tmp: Float32Array,
  offset: number,
  stride: number,
  n: number,
  radius: number
): void {
  const size = 2 * radius + 1;
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    sum += buf[offset + Math.min(n - 1, Math.max(0, i)) * stride];
  }
  for (let i = 0; i < n; i++) {
    tmp[i] = sum / size;
    const add = Math.min(n - 1, i + radius + 1);
    const drop = Math.max(0, i - radius);
    sum += buf[offset + add * stride] - buf[offset + drop * stride];
  }
  for (let i = 0; i < n; i++) buf[offset + i * stride] = tmp[i];
}

/** Gaussian blur (three box passes) of a small float image, in place. */
export function gaussianBlur(
  buf: Float32Array,
  width: number,
  height: number,
  sigma: number
): void {
  // Three box blurs of width w approximate a Gaussian with
  // sigma^2 = 3 (w^2 - 1) / 12.
  const radius = Math.max(
    0,
    Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2)
  );
  if (radius === 0) return;
  const tmp = new Float32Array(Math.max(width, height));
  for (let pass = 0; pass < 3; pass++) {
    for (let y = 0; y < height; y++)
      boxBlurLine(buf, tmp, y * width, 1, width, radius);
    for (let x = 0; x < width; x++)
      boxBlurLine(buf, tmp, x, width, height, radius);
  }
}

export interface BwBackground {
  /** Blurred paper brightness, on a grid `factor` times coarser. */
  values: Float32Array;
  /** Darkest value within about one block of each block, same grid. */
  minima: Uint8Array;
  width: number;
  height: number;
  factor: number;
}

/**
 * The paper's local brightness: the gray image averaged in blocks of
 * `factor` pixels, then Gaussian-blurred with `sigma` (in full-size pixels).
 * Working on the coarse grid keeps this cheap at any radius.
 */
export function estimateBackground(
  gray: Uint8Array,
  width: number,
  height: number,
  sigma: number
): BwBackground {
  const factor = Math.max(1, Math.floor(sigma / 6));
  const bw = Math.ceil(width / factor);
  const bh = Math.ceil(height / factor);
  const values = new Float32Array(bw * bh);
  const counts = new Float32Array(bw * bh);
  const blockMin = new Uint8Array(bw * bh).fill(255);
  for (let y = 0; y < height; y++) {
    const by = ((y / factor) | 0) * bw;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = by + ((x / factor) | 0);
      const v = gray[row + x];
      values[i] += v;
      counts[i]++;
      if (v < blockMin[i]) blockMin[i] = v;
    }
  }
  for (let i = 0; i < values.length; i++) values[i] /= counts[i];
  gaussianBlur(values, bw, bh, sigma / factor);
  // Spread each block's minimum to its eight neighbours.
  const minima = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let m = 255;
      for (let dy = Math.max(0, y - 1); dy <= Math.min(bh - 1, y + 1); dy++) {
        for (let dx = Math.max(0, x - 1); dx <= Math.min(bw - 1, x + 1); dx++) {
          m = Math.min(m, blockMin[dy * bw + dx]);
        }
      }
      minima[y * bw + x] = m;
    }
  }
  return { values, minima, width: bw, height: bh, factor };
}

/** Value at the given percentile (0..1) of an 8-bit image. */
export function grayPercentile(gray: Uint8Array, p: number): number {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const want = p * gray.length;
  let seen = 0;
  for (let v = 0; v < 256; v++) {
    seen += hist[v];
    if (seen >= want) return v;
  }
  return 255;
}

export interface BwStats {
  /** Fraction of pixels that became black. */
  ink: number;
  /**
   * Fraction of pixels with an in-between tone (neither paper nor ink):
   * small for text, large for photographs.
   */
  midtones: number;
  /** The page's paper level (90th percentile of brightness), 0..255. */
  paper: number;
  /**
   * Fraction of the page whose local background is much darker than the
   * brightest paper: dark artwork or a photograph rather than paper.
   */
  darkBackground: number;
}

/** Fraction of background cells darker than 55% of the brightest paper. */
export function darkBackgroundFraction(values: Float32Array): number {
  if (values.length === 0) return 0;
  const sorted = Float32Array.from(values).sort();
  const bright =
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.98))];
  const limit = bright * 0.55;
  let dark = 0;
  for (let i = 0; i < sorted.length && sorted[i] < limit; i++) dark++;
  return dark / sorted.length;
}

export interface BwBitmap {
  width: number;
  height: number;
  /** 1-bit rows, MSB first, each padded to a whole byte; 1 = white, 0 = black. */
  bits: Uint8Array;
  stats: BwStats;
}

/**
 * Turns isolated black pixels (no black among the eight neighbours) white,
 * in a packed 1-bit bitmap where 0 is black. At 200 DPI and up such a pixel
 * is scanner noise or dust, never part of a character, and each one costs
 * space in the compressed image.
 */
export function despeckle(
  bits: Uint8Array,
  width: number,
  height: number
): void {
  const rowBytes = (width + 7) >> 3;
  const black = (x: number, y: number) =>
    x >= 0 &&
    y >= 0 &&
    x < width &&
    y < height &&
    (bits[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7))) === 0;
  for (let y = 0; y < height; y++) {
    const row = y * rowBytes;
    for (let byte = 0; byte < rowBytes; byte++) {
      if (bits[row + byte] === 0xff) continue;
      for (let bit = 0; bit < 8; bit++) {
        const x = (byte << 3) + bit;
        if (x >= width || !black(x, y)) continue;
        if (
          !black(x - 1, y - 1) &&
          !black(x, y - 1) &&
          !black(x + 1, y - 1) &&
          !black(x - 1, y) &&
          !black(x + 1, y) &&
          !black(x - 1, y + 1) &&
          !black(x, y + 1) &&
          !black(x + 1, y + 1)
        ) {
          bits[row + byte] |= 0x80 >> bit;
        }
      }
    }
  }
}

/**
 * Thresholds an 8-bit gray image against its local background and packs it
 * as PDF 1-bit DeviceGray data (0 = black). `dpi` sets the background scale.
 */
export function binarize(
  gray: Uint8Array,
  width: number,
  height: number,
  dpi: number,
  ratioMin = BW_INK_RATIO_MIN,
  ratioMax = BW_INK_RATIO_MAX,
  darkFloor = BW_DARK_FLOOR
): BwBitmap {
  const bg = estimateBackground(gray, width, height, Math.max(2, dpi / 6));
  const paper = grayPercentile(gray, 0.9);
  const floor = paper * darkFloor;
  const rowBytes = (width + 7) >> 3;
  const bits = new Uint8Array(rowBytes * height).fill(0xff);
  const { values, minima, width: bw, height: bh, factor } = bg;
  // Bilinear lookup into the coarse background, per column precomputed.
  const x0 = new Int32Array(width);
  const x1 = new Int32Array(width);
  const xt = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const fx = Math.min(bw - 1, Math.max(0, (x + 0.5) / factor - 0.5));
    x0[x] = Math.floor(fx);
    x1[x] = Math.min(bw - 1, x0[x] + 1);
    xt[x] = fx - x0[x];
  }
  let ink = 0;
  let mid = 0;
  for (let y = 0; y < height; y++) {
    const fy = Math.min(bh - 1, Math.max(0, (y + 0.5) / factor - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(bh - 1, y0 + 1);
    const yt = fy - y0;
    const r0 = y0 * bw;
    const r1 = y1 * bw;
    const rm = ((y / factor) | 0) * bw;
    const row = y * width;
    const out = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const a = values[r0 + x0[x]];
      const b = values[r0 + x1[x]];
      const c = values[r1 + x0[x]];
      const d = values[r1 + x1[x]];
      const top = a + (b - a) * xt[x];
      const bottom = c + (d - c) * xt[x];
      const back = Math.max(1, top + (bottom - top) * yt);
      const v = gray[row + x];
      const r = v / back;
      const cut = Math.min(
        ratioMax,
        Math.max(ratioMin, (1 + minima[rm + ((x / factor) | 0)] / back) / 2)
      );
      if (r < cut || v < floor) {
        ink++;
        bits[out + (x >> 3)] &= ~(0x80 >> (x & 7));
      }
      if (r >= 0.35 && r < 0.75) mid++;
    }
  }
  if (dpi >= 200) despeckle(bits, width, height);
  const n = width * height;
  return {
    width,
    height,
    bits,
    stats: {
      ink: ink / n,
      midtones: mid / n,
      paper,
      darkBackground: darkBackgroundFraction(values),
    },
  };
}

/** More ink than this is not a text page (photo, dark artwork, negative). */
export const BW_MAX_INK = 0.3;
/**
 * More in-between tones than this looks like a photograph. Text scans
 * measured 0.03 to 0.07 (flatbed, phone photo with heavy vignetting);
 * photographs and textures 0.12 and up.
 */
export const BW_MAX_MIDTONES = 0.1;
/** More of the page on dark background than this is not paper. */
export const BW_MAX_DARK_BACKGROUND = 0.3;
/** A page this dark overall has no usable paper level. */
export const BW_MIN_PAPER = 96;

/** Why a converted bitmap should not be used, or null when it is fine. */
export function bwRejectReason(stats: BwStats): 'photo' | null {
  if (
    stats.ink > BW_MAX_INK ||
    stats.midtones > BW_MAX_MIDTONES ||
    stats.darkBackground > BW_MAX_DARK_BACKGROUND ||
    stats.paper < BW_MIN_PAPER
  ) {
    return 'photo';
  }
  return null;
}

/**
 * The whole conversion for one decoded image drawn at dpiX x dpiY: gray,
 * resample to the target resolution, threshold. Returns null when the
 * resolution is too low to convert.
 */
export function convertToBw(
  image: DecodedImage,
  dpiX: number,
  dpiY: number
): BwBitmap | null {
  const size = bwTargetSize(image.width, image.height, dpiX, dpiY);
  if (!size) return null;
  const gray = resampleGray(
    toLuminance(image),
    image.width,
    image.height,
    size.width,
    size.height
  );
  return binarize(gray, size.width, size.height, size.dpi);
}
