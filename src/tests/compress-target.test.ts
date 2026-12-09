// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { HYPER_PRESETS, normalizeHyperOptions } from 'hyper-compress-wasm';
import type {
  HyperCompressOptions,
  HyperWasmOptions,
  HyperWasmResult,
} from 'hyper-compress-wasm';
import {
  ENGINE_FALLBACK_RATIO,
  TARGET_DEFAULT_MAX_RUNS,
  TARGET_GOOD_ENOUGH,
  TARGET_LADDER,
  ladderBelow,
  relSizeAt,
  searchTargetSize,
} from '../js/utils/compress-target';
import { applyHyperPreset, compressPresetOptions } from '../js/utils/compress';
import type { HyperCompressProgress } from '@/types';

const ORIGINAL = 10_000_000;

function result(
  size: number,
  extra: Partial<HyperWasmResult> = {}
): HyperWasmResult {
  return {
    data: new Uint8Array(0),
    originalSize: ORIGINAL,
    compressedSize: size,
    signed: false,
    signaturesRemoved: false,
    pdfa: null,
    pdfaOutcome: 'none',
    metTarget: null,
    warnings: [],
    ...extra,
  };
}

type SizeOf = (options: Partial<HyperCompressOptions>, call: number) => number;

/** A fake engine: records every call and answers with sizeOf(options). */
function fakeEngine(sizeOf: SizeOf, extra: Partial<HyperWasmResult> = {}) {
  const calls: HyperWasmOptions[] = [];
  const run = async (request: HyperWasmOptions) => {
    calls.push(request);
    if (request.targetSizeBytes) {
      // The engine's own search: pretend it ends at its floor.
      const floor = sizeOf({ maxDpi: 36, imageQuality: 5 }, calls.length);
      return result(floor, {
        ...extra,
        metTarget: floor <= request.targetSizeBytes,
        warnings: ['engine search'],
      });
    }
    return result(sizeOf(request.options ?? {}, calls.length), extra);
  };
  return { run, calls };
}

/** Behaves like the measured scans: 800 KB at 150 dpi / quality 50. */
const scanLike: SizeOf = (o) => {
  if (o.lossless) return 9_000_000;
  const rung = TARGET_LADDER.find(
    (r) => r.dpi === o.maxDpi && r.quality === o.imageQuality
  );
  const rel = rung
    ? rung.relSize
    : relSizeAt(o.maxDpi ?? 150, o.imageQuality ?? 50);
  return Math.round(800_000 * rel);
};

const medium = (extra: Partial<HyperCompressOptions> = {}) =>
  normalizeHyperOptions({ ...HYPER_PRESETS.medium, ...extra });

describe('searchTargetSize', () => {
  it('passes a request without a target straight through', async () => {
    const { run, calls } = fakeEngine(scanLike);
    const request = { options: medium() };
    const out = await searchTargetSize(run, request);
    expect(calls).toEqual([request]);
    expect(out.metTarget).toBeNull();
  });

  it('runs once when the requested settings already fit', async () => {
    const { run, calls } = fakeEngine(scanLike);
    const progress: HyperCompressProgress[] = [];
    const out = await searchTargetSize(
      run,
      { options: medium(), targetSizeBytes: 1_000_000 },
      { onProgress: (p) => progress.push(p) }
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].targetSizeBytes).toBeUndefined();
    expect(out.compressedSize).toBe(800_000);
    expect(out.metTarget).toBe(true);
    expect(out.warnings).toEqual([]);
    expect(progress).toEqual([]);
  });

  it('converges on the best-looking rung that fits, with few runs', async () => {
    for (const target of [600_000, 400_000, 250_000, 120_000, 40_000]) {
      const { run, calls } = fakeEngine(scanLike);
      const out = await searchTargetSize(run, {
        options: medium(),
        targetSizeBytes: target,
      });
      expect(out.metTarget).toBe(true);
      expect(out.compressedSize).toBeLessThanOrEqual(target);
      expect(calls.length).toBeLessThanOrEqual(3);
      // No better rung of the ladder (below Medium) would also have fit.
      const fits = ladderBelow(medium())
        .map((rung) => 800_000 * rung.relSize)
        .filter((size) => size <= target);
      expect(out.compressedSize).toBe(Math.round(Math.max(...fits)));
    }
  });

  it('accepts a fit that uses most of the target without squeezing more', async () => {
    const { run, calls } = fakeEngine(scanLike);
    const target = Math.round((800_000 * 0.65) / 0.95);
    const out = await searchTargetSize(run, {
      options: medium(),
      targetSizeBytes: target,
    });
    expect(out.compressedSize).toBeGreaterThanOrEqual(
      target * TARGET_GOOD_ENOUGH
    );
    expect(calls).toHaveLength(2);
  });

  it('lowers resolution before taking quality below 25', async () => {
    const { run, calls } = fakeEngine(scanLike);
    await searchTargetSize(run, {
      options: medium(),
      targetSizeBytes: 30_000,
    });
    for (const call of calls.slice(1)) {
      const o = call.options ?? {};
      if ((o.imageQuality ?? 100) < 25)
        expect(o.maxDpi).toBeLessThanOrEqual(100);
    }
  });

  it('carries options the search does not own into every run', async () => {
    const { run, calls } = fakeEngine(scanLike);
    await searchTargetSize(run, {
      options: medium({ grayscale: true, rasterizeText: true, brotli: true }),
      password: 'secret',
      targetSizeBytes: 50_000,
    });
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      expect(call.password).toBe('secret');
      expect(call.targetSizeBytes).toBeUndefined();
      expect(call.options).toMatchObject({
        grayscale: true,
        rasterizeText: true,
        brotli: true,
      });
    }
  });

  it('reports a missed target from its smallest run, falling back to the engine when close', async () => {
    const floor = 800_000 * TARGET_LADDER[TARGET_LADDER.length - 1].relSize;
    const close = Math.round(floor / (ENGINE_FALLBACK_RATIO - 0.05));
    const { run, calls } = fakeEngine(scanLike);
    const out = await searchTargetSize(run, {
      options: medium(),
      targetSizeBytes: close,
    });
    expect(out.metTarget).toBe(false);
    expect(calls.at(-1)?.targetSizeBytes).toBe(close);
    expect(calls.length).toBeLessThanOrEqual(TARGET_DEFAULT_MAX_RUNS + 1);
    expect(out.compressedSize).toBe(floor);
    expect(out.warnings.join('\n')).toMatch(/target of \d+ bytes not reached/);
  });

  it('does not repeat the engine search for a target far below the floor', async () => {
    const { run, calls } = fakeEngine(scanLike);
    const out = await searchTargetSize(run, {
      options: medium(),
      targetSizeBytes: 1_000,
    });
    expect(out.metTarget).toBe(false);
    expect(calls.every((call) => !call.targetSizeBytes)).toBe(true);
    const last = calls.at(-1)?.options ?? {};
    expect([last.maxDpi, last.imageQuality]).toEqual([36, 5]);
    expect(out.warnings).toEqual([
      `target of 1000 bytes not reached: ${out.compressedSize} bytes is the smallest this document compresses to at quality 5 and 36 dpi. For image-only documents, rasterizePages can go further.`,
    ]);
  });

  it('uses the engine result when the fallback meets the target', async () => {
    let engineCalled = false;
    const run = async (request: HyperWasmOptions) => {
      if (request.targetSizeBytes) {
        engineCalled = true;
        return result(900, { metTarget: true });
      }
      return result(request.options?.maxDpi === 36 ? 1_100 : 1_400);
    };
    const out = await searchTargetSize(run, {
      options: medium(),
      targetSizeBytes: 1_000,
    });
    expect(engineCalled).toBe(true);
    expect(out.metTarget).toBe(true);
    expect(out.compressedSize).toBe(900);
  });

  it('gives up quickly when smaller image settings change nothing', async () => {
    const { run, calls } = fakeEngine(() => 50_000);
    const out = await searchTargetSize(run, {
      options: medium(),
      targetSizeBytes: 45_000,
    });
    expect(out.metTarget).toBe(false);
    expect(calls.length).toBeLessThanOrEqual(3);
    expect(calls.every((call) => !call.targetSizeBytes)).toBe(true);
  });

  it('never makes more than maxRuns engine runs, even when sizes are erratic', async () => {
    for (const maxRuns of [2, 4, 6]) {
      const { run, calls } = fakeEngine((_o, call) =>
        call % 2 ? 2_000_000 : 1_500_000
      );
      const out = await searchTargetSize(
        run,
        { options: medium(), targetSizeBytes: 100_000 },
        { maxRuns }
      );
      expect(out.metTarget).toBe(false);
      expect(calls.length).toBeLessThanOrEqual(maxRuns);
      // The floor is always among them, so the engine's last resort is tried.
      const last = calls.at(-1)?.options ?? {};
      expect([last.maxDpi, last.imageQuality]).toEqual([36, 5]);
    }
  });

  it('runs no size search while preserving PDF/A', async () => {
    const { run, calls } = fakeEngine(scanLike, { pdfa: '2b' as never });
    const out = await searchTargetSize(run, {
      options: medium({ preserveConformance: true }),
      targetSizeBytes: 100_000,
    });
    expect(calls).toHaveLength(1);
    expect(out.metTarget).toBe(false);
    expect(out.warnings.at(-1)).toMatch(
      /no size search runs while preserving PDF\/A/
    );
  });

  it('still searches a PDF/A file when not preserving it', async () => {
    const { run, calls } = fakeEngine(scanLike, { pdfa: '2b' as never });
    const out = await searchTargetSize(run, {
      options: medium(),
      targetSizeBytes: 100_000,
    });
    expect(calls.length).toBeGreaterThan(1);
    expect(out.metTarget).toBe(true);
  });

  it('returns a signed document untouched after one run', async () => {
    const { run, calls } = fakeEngine(() => ORIGINAL, { signed: true });
    const out = await searchTargetSize(run, {
      options: medium(),
      targetSizeBytes: 100_000,
    });
    expect(calls).toHaveLength(1);
    expect(out.signed).toBe(true);
    expect(out.metTarget).toBe(false);
    expect(out.warnings).toEqual([
      'target of 100000 bytes not reached: signed documents are returned untouched; set removeSignatures to compress them',
    ]);
  });

  it('switches a lossless request that misses to lossy encoding', async () => {
    const { run, calls } = fakeEngine(scanLike);
    const out = await searchTargetSize(run, {
      options: applyHyperPreset('lossless', medium()),
      targetSizeBytes: 3_000_000,
    });
    expect(calls[0].options?.lossless).toBe(true);
    for (const call of calls.slice(1)) {
      expect(call.options?.lossless).toBe(false);
    }
    expect(out.metTarget).toBe(true);
  });

  it('hands back the first run when the caller asks to keep it', async () => {
    const { run, calls } = fakeEngine(scanLike);
    const out = await searchTargetSize(
      run,
      { options: medium(), targetSizeBytes: 100_000 },
      { keepFirstRun: () => true }
    );
    expect(calls).toHaveLength(1);
    expect(out.metTarget).toBe(false);
  });

  it('reports progress for each smaller setting it tries', async () => {
    const { run, calls } = fakeEngine(scanLike);
    const progress: HyperCompressProgress[] = [];
    await searchTargetSize(
      run,
      { options: medium(), targetSizeBytes: 400_000 },
      { onProgress: (p) => progress.push(p) }
    );
    expect(progress).toHaveLength(calls.length - 1);
    progress.forEach((p, i) => {
      expect(p.step).toBe(i + 1);
      expect(p.estimate).toBeGreaterThanOrEqual(p.step);
    });
  });
});

describe('ladderBelow', () => {
  it('only offers settings below the requested ones, ending at the engine floor', () => {
    for (const [level, dpi, quality] of [
      ['extreme', 72, 20],
      ['high', 100, 35],
    ] as const) {
      const rungs = ladderBelow(compressPresetOptions(level));
      for (const rung of rungs) {
        expect(rung.dpi).toBeGreaterThan(0);
        expect(rung.dpi).toBeLessThanOrEqual(dpi);
        expect(rung.quality).toBeLessThanOrEqual(quality);
      }
      expect(rungs.at(-1)).toMatchObject({ dpi: 36, quality: 5 });
    }
    expect(ladderBelow(compressPresetOptions('high'))[0]).toMatchObject({
      dpi: 100,
      quality: 25,
    });
    expect(ladderBelow(medium())[0]).toMatchObject({ dpi: 150, quality: 40 });
  });

  it('offers the whole ladder to a lossless request', () => {
    expect(ladderBelow(applyHyperPreset('lossless', medium()))).toEqual(
      TARGET_LADDER
    );
  });
});
