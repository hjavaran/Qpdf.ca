// Qpdf.ca: our own "compress to a target size" search on top of the Hyper
// engine. The engine's built-in search (hyper-compress-wasm 1.2.2,
// glue.js compressBuffer) bisects JPEG quality down to 5 at the requested
// resolution, every probe a full high-resolution run, and only then lowers the
// resolution, straight to quality 5 at 72 dpi. That is slow (up to 11 runs,
// most at 150 dpi; 65-100 s on 6-page scans) and, for targets between, gives
// unreadable scans where e.g. 100 dpi at quality 15 still reads well. This
// search walks a ladder that lowers resolution and quality
// together, predicts which rung fits from the sizes it has measured, and stops
// as soon as a result uses most of the target. Every probe is a plain engine
// run (no targetSizeBytes), so its output is real and verified.
import { HYPER_PRESETS, normalizeHyperOptions } from 'hyper-compress-wasm';
import type {
  HyperCompressOptions,
  HyperWasmOptions,
  HyperWasmResult,
} from 'hyper-compress-wasm';
import type { HyperCompressProgress } from '@/types';

export interface TargetSearchHooks {
  onProgress?: (progress: HyperCompressProgress) => void;
  /**
   * Called after the first (requested-settings) run. Returning true hands that
   * result back without searching, e.g. when the caller will replace it anyway.
   */
  keepFirstRun?: (result: HyperWasmResult) => boolean;
  /** Upper bound on engine runs, the first run included. */
  maxRuns?: number;
}

export type HyperRun = (options: HyperWasmOptions) => Promise<HyperWasmResult>;

export interface TargetRung {
  /** Image resolution limit; 0 = keep the native resolution. */
  dpi: number;
  quality: number;
  /** Typical output size relative to 150 dpi / quality 50 (measured on scans). */
  relSize: number;
}

/**
 * Best-looking first. Resolution and quality drop together: quality stays at
 * 25 or above until the resolution is 100 dpi or less, then goes to the
 * engine's extremes. The last rung is exactly the engine's own last resort
 * (quality 5 at 36 dpi), so a target the engine could meet is not missed here.
 * relSize: mean output size relative to the 150/50 rung over four 6-page
 * 300 dpi scans (colour flatbed, colour phone photo, grey, lossless PNG).
 */
export const TARGET_LADDER: readonly TargetRung[] = [
  { dpi: 0, quality: 85, relSize: 4 },
  { dpi: 0, quality: 70, relSize: 3 },
  { dpi: 200, quality: 70, relSize: 1.74 },
  { dpi: 150, quality: 60, relSize: 1.11 },
  { dpi: 150, quality: 50, relSize: 1 },
  { dpi: 150, quality: 40, relSize: 0.9 },
  { dpi: 120, quality: 40, relSize: 0.65 },
  { dpi: 110, quality: 35, relSize: 0.47 },
  { dpi: 100, quality: 35, relSize: 0.41 },
  { dpi: 110, quality: 25, relSize: 0.35 },
  { dpi: 100, quality: 25, relSize: 0.3 },
  // At about the same size, 100 dpi at quality 15-20 kept figures and
  // decimal points more legible than 85 dpi at quality 20-25.
  { dpi: 100, quality: 20, relSize: 0.24 },
  { dpi: 100, quality: 15, relSize: 0.19 },
  { dpi: 85, quality: 15, relSize: 0.14 },
  { dpi: 72, quality: 20, relSize: 0.13 },
  { dpi: 72, quality: 10, relSize: 0.078 },
  { dpi: 60, quality: 10, relSize: 0.053 },
  { dpi: 50, quality: 5, relSize: 0.026 },
  { dpi: 36, quality: 5, relSize: 0.015 },
];

/** A fit that uses at least this share of the target is accepted at once. */
export const TARGET_GOOD_ENOUGH = 0.88;
export const TARGET_DEFAULT_MAX_RUNS = 6;
const TARGET_UPWARD_SLACK = 1.05;
/**
 * The engine's own search is the last resort when even our last rung misses.
 * Its smallest candidate is that same rung (on the benchmark scans its answer
 * to an unreachable target was exactly our floor result), so it can only help
 * through some quirk when the miss is narrow; past this ratio it would just
 * repeat up to 11 runs for nothing.
 */
export const ENGINE_FALLBACK_RATIO = 1.1;

/** A probe at least this share of the first run's size changed nothing. */
const INERT_RATIO = 0.97;
const ENGINE_FLOOR_QUALITY = 5;
const ENGINE_FLOOR_DPI = 36;

function resolveRequest(request: HyperWasmOptions): HyperCompressOptions {
  const base =
    (request.preset && HYPER_PRESETS[request.preset]) || HYPER_PRESETS.medium;
  return normalizeHyperOptions({ ...base, ...(request.options ?? {}) });
}

const QUALITY_CURVE: readonly (readonly [number, number])[] = [
  [5, 0.13],
  [10, 0.23],
  [20, 0.4],
  [25, 0.55],
  [35, 0.75],
  [40, 0.88],
  [50, 1],
  [60, 1.11],
  [70, 1.2],
  [80, 1.45],
  [90, 1.9],
  [100, 2.6],
];

/**
 * Rough relative size of an arbitrary setting (for the first run, which is
 * usually not a rung), on the relSize scale: resolution^1.5 times a quality
 * curve, both fitted to the same measurements as the ladder.
 */
export function relSizeAt(dpi: number, quality: number): number {
  const d = dpi > 0 ? Math.min(dpi, 300) : 300;
  let byQuality = QUALITY_CURVE[QUALITY_CURVE.length - 1][1];
  for (let i = 1; i < QUALITY_CURVE.length; i++) {
    const [q1, v1] = QUALITY_CURVE[i];
    if (quality <= q1) {
      const [q0, v0] = QUALITY_CURVE[i - 1];
      byQuality = v0 + ((v1 - v0) * (Math.max(quality, q0) - q0)) / (q1 - q0);
      break;
    }
  }
  return (d / 150) ** 1.5 * byQuality;
}

/** The rungs that are strictly smaller settings than what was asked for. */
export function ladderBelow(resolved: HyperCompressOptions): TargetRung[] {
  const lossless = resolved.lossless;
  const colorCap = lossless ? 0 : resolved.maxDpiColor || resolved.maxDpi;
  const grayCap = lossless ? 0 : resolved.maxDpiGray || resolved.maxDpi;
  // 0 means "no limit": rank it above every number.
  const rank = (dpi: number) => (dpi > 0 ? dpi : Infinity);
  const userDpi = Math.max(rank(colorCap), rank(grayCap));
  const userQuality = lossless ? 101 : resolved.imageQuality;
  const rungs = TARGET_LADDER.filter((rung) => {
    if (rank(rung.dpi) > userDpi || rung.quality > userQuality) return false;
    return rank(rung.dpi) < userDpi || rung.quality < userQuality;
  });
  const floor = TARGET_LADDER[TARGET_LADDER.length - 1];
  if (!rungs.includes(floor)) rungs.push(floor);
  return rungs;
}

/** Engine options for one rung, keeping every option the search doesn't own. */
export function rungOptions(
  resolved: HyperCompressOptions,
  rung: TargetRung
): HyperCompressOptions {
  const floor =
    rung.dpi === ENGINE_FLOOR_DPI && rung.quality === ENGINE_FLOOR_QUALITY;
  const cap = (limit: number) =>
    !floor && limit > 0 && rung.dpi > 0 && limit < rung.dpi ? limit : 0;
  return {
    ...resolved,
    lossless: false,
    imageQuality: rung.quality,
    maxDpi: rung.dpi,
    maxDpiColor: resolved.lossless ? 0 : cap(resolved.maxDpiColor),
    maxDpiGray: resolved.lossless ? 0 : cap(resolved.maxDpiGray),
    forceDownsample: rung.dpi > 0 ? true : resolved.forceDownsample,
  };
}

interface Measured {
  index: number;
  size: number;
}

/**
 * Predicted size of ladder rung `index` from the sizes measured so far:
 * log-linear in relSize, interpolated between the nearest measured rungs, or
 * extrapolated with the slope of the two nearest (1 with a single point; a
 * slope below 1 is a fixed part, such as text and fonts, that doesn't shrink).
 */
function predict(
  rel: (index: number) => number,
  measured: Measured[],
  index: number
): number {
  const points = measured
    .map((m) => ({ x: Math.log(rel(m.index)), y: Math.log(m.size) }))
    .sort((a, b) => a.x - b.x);
  const x = Math.log(rel(index));
  const below = points.filter((p) => p.x <= x);
  const above = points.filter((p) => p.x > x);
  let a: { x: number; y: number };
  let b: { x: number; y: number } | undefined;
  if (below.length && above.length) {
    a = below[below.length - 1];
    b = above[0];
  } else if (above.length) {
    a = above[0];
    b = above[1];
  } else {
    a = below[below.length - 1];
    b = below[below.length - 2];
  }
  let slope = 1;
  if (b && b.x !== a.x) slope = (b.y - a.y) / (b.x - a.x);
  if (!(below.length && above.length)) {
    slope = Math.min(1.3, Math.max(0.2, slope));
  }
  return Math.exp(a.y + slope * (x - a.x));
}

function withTarget(
  result: HyperWasmResult,
  target: number,
  miss: (size: number) => string
): HyperWasmResult {
  const metTarget = result.compressedSize <= target;
  return {
    ...result,
    metTarget,
    warnings: metTarget
      ? result.warnings
      : [...result.warnings, miss(result.compressedSize)],
  };
}

// Same wording as the engine (glue.js / target.js) so callers see no change.
const engineMiss = (target: number) => (size: number) =>
  `target of ${target} bytes not reached: ${size} bytes is the smallest ` +
  `this document compresses to at quality ${ENGINE_FLOOR_QUALITY} and ${ENGINE_FLOOR_DPI} dpi. ` +
  'For image-only documents, rasterizePages can go further.';
const pdfaMiss = (target: number) => (size: number) =>
  `target of ${target} bytes not reached: ${size} bytes; no size search runs while preserving PDF/A, so turn off preserveConformance to let Hyper go further`;
const signedMiss = (target: number) => () =>
  `target of ${target} bytes not reached: signed documents are returned untouched; set removeSignatures to compress them`;

/**
 * Compresses with `run` (one engine call, no size target) until the result
 * fits `request.targetSizeBytes`, returning the same result shape, metTarget
 * and warnings as the engine's own targetSizeBytes search.
 */
export async function searchTargetSize(
  run: HyperRun,
  request: HyperWasmOptions,
  hooks: TargetSearchHooks = {}
): Promise<HyperWasmResult> {
  const target =
    request.targetSizeBytes && request.targetSizeBytes > 0
      ? Math.floor(request.targetSizeBytes)
      : null;
  if (target === null) return run(request);

  const maxRuns = Math.max(2, hooks.maxRuns ?? TARGET_DEFAULT_MAX_RUNS);
  const first = await run({ ...request, targetSizeBytes: undefined });
  if (hooks.keepFirstRun?.(first)) {
    return { ...first, metTarget: first.compressedSize <= target };
  }
  if (first.signed) {
    return {
      ...first,
      metTarget: first.compressedSize <= target,
      warnings:
        first.compressedSize > target
          ? [...first.warnings, signedMiss(target)()]
          : first.warnings,
    };
  }
  const resolved = resolveRequest(request);
  if (resolved.preserveConformance && first.pdfa !== null) {
    // The engine runs no size search while keeping a file PDF/A.
    return withTarget(first, target, pdfaMiss(target));
  }
  if (first.compressedSize <= target) {
    return withTarget(first, target, engineMiss(target));
  }

  const rungs = ladderBelow(resolved);
  // The first run sits above the ladder; give it a relSize of its own.
  const firstRel = Math.max(
    relSizeAt(
      resolved.lossless ? 0 : resolved.maxDpi,
      resolved.lossless ? 100 : resolved.imageQuality
    ),
    rungs[0].relSize * 1.05
  );
  const rel = (index: number) => (index < 0 ? firstRel : rungs[index].relSize);
  const measured: Measured[] = resolved.lossless
    ? [] // a lossless size says nothing about lossy rungs
    : [{ index: -1, size: first.compressedSize }];
  let failAt = -1; // worst rung known to be too big (-1: the first run)
  let fitAt = rungs.length; // best rung known to fit
  let best: HyperWasmResult | null = null;
  let smallest = first;
  let runs = 1;

  // True while every probe came out barely smaller than the first run: the
  // images are not what makes the file big, and the engine's search turns the
  // same two knobs, so it could not do better either.
  const imagesInert = () => {
    const probes = measured.filter((m) => m.index >= 0);
    return (
      !resolved.lossless &&
      probes.length > 0 &&
      probes.every((m) => m.size >= first.compressedSize * INERT_RATIO)
    );
  };

  // Probes so far plus a guess at those left: the prediction usually lands
  // within two; with nothing to predict from, allow three.
  const estimate = () =>
    runs -
    1 +
    Math.min(maxRuns - runs, fitAt - failAt - 1, measured.length ? 2 : 3);

  while (runs < maxRuns) {
    const open: number[] = [];
    for (let i = failAt + 1; i < fitAt; i++) open.push(i);
    if (open.length === 0) break;
    let next: number | undefined;
    if (measured.length === 0) {
      // Nothing to scale from (lossless first run): start mid-ladder.
      next = open.find((i) => rungs[i].dpi > 0 && rungs[i].dpi <= 150);
    } else {
      // Once something fits, a better rung predicted to be only just over
      // is still worth a (cheap, lower-resolution) try: predictions are
      // typically a few percent off.
      const limit = best ? target * TARGET_UPWARD_SLACK : target;
      next = open.find((i) => predict(rel, measured, i) <= limit);
    }
    if (next === undefined) {
      // Nothing is predicted to fit. With a fit in hand, stop; otherwise try
      // the smallest open rung, ending at the floor.
      if (best) break;
      next = open[open.length - 1];
    }
    if (!best && (runs === maxRuns - 1 || imagesInert())) {
      // Last run, or the images are not what makes the file big (a smaller
      // setting changed nothing), and nothing fits: go straight to the floor.
      next = open[open.length - 1];
    }
    hooks.onProgress?.({ step: runs, estimate: Math.max(runs, estimate()) });
    const result = await run({
      password: request.password,
      options: rungOptions(resolved, rungs[next]),
    });
    runs++;
    measured.push({ index: next, size: result.compressedSize });
    if (result.compressedSize < smallest.compressedSize) smallest = result;
    if (!result.signed && result.compressedSize <= target) {
      best = result;
      fitAt = next;
      if (result.compressedSize >= target * TARGET_GOOD_ENOUGH) break;
    } else {
      failAt = next;
    }
  }

  if (best) return withTarget(best, target, engineMiss(target));

  const floorTried = failAt === rungs.length - 1;
  if (
    floorTried &&
    !imagesInert() &&
    smallest.compressedSize <= target * ENGINE_FALLBACK_RATIO
  ) {
    hooks.onProgress?.({ step: runs, estimate: runs });
    const engine = await run({ ...request, targetSizeBytes: target });
    if (engine.metTarget || engine.compressedSize < smallest.compressedSize) {
      return engine;
    }
  }
  return withTarget(smallest, target, engineMiss(target));
}
