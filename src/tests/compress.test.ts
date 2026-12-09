import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  HYPER_PRESETS,
  HyperError,
  normalizeHyperOptions,
} from 'hyper-compress-wasm';
import type { HyperWasmResult } from 'hyper-compress-wasm';
import type { HyperCompressRequest, HyperCompressResponse } from '@/types';
import {
  COMPRESS_LADDER,
  COMPRESS_LEVELS,
  COMPRESS_PRESETS,
  applyHyperPreset,
  compressPresetOptions,
  hasPdfHeader,
  matchHyperPreset,
  nextCompressLevel,
  resolveCompressLevel,
  setHyperOption,
  targetSizeToBytes,
} from '../js/utils/compress';

describe('compression levels', () => {
  it('offers five levels, gentlest first, plus Lossless', () => {
    expect(COMPRESS_LEVELS).toEqual([
      'low',
      'medium',
      'high',
      'extreme',
      'lossless',
    ]);
    expect(COMPRESS_LADDER).toEqual(['low', 'medium', 'high', 'extreme']);
  });

  it('keeps Low, Medium and Lossless as the engine presets', () => {
    expect(COMPRESS_PRESETS.low).toEqual(HYPER_PRESETS.low);
    expect(COMPRESS_PRESETS.medium).toEqual(HYPER_PRESETS.medium);
    expect(COMPRESS_PRESETS.lossless).toEqual(HYPER_PRESETS.lossless);
  });

  it('fills the gap with a readable High between Medium and Extreme', () => {
    const high = compressPresetOptions('high');
    expect(high).toEqual(
      normalizeHyperOptions({
        ...HYPER_PRESETS.medium,
        imageQuality: 35,
        maxDpi: 100,
        maxDpiMono: 0,
      })
    );
    // No font unembedding or other old-High extras.
    expect(high.removeStandardFonts).toBe(false);
    expect(high.unembedAliasedFonts).toBe(false);
  });

  it('makes the engine high preset (72 DPI, quality 20) Extreme', () => {
    const extreme = compressPresetOptions('extreme');
    expect(extreme).toEqual(normalizeHyperOptions(HYPER_PRESETS.high));
    expect(extreme.maxDpi).toBe(72);
    expect(extreme.imageQuality).toBe(20);
    expect(extreme.maxDpiMono).toBe(150);
  });

  it('gets steadily stronger along the ladder', () => {
    const steps = COMPRESS_LADDER.map((level) => compressPresetOptions(level));
    for (let i = 1; i < steps.length; i++) {
      expect(steps[i].maxDpi).toBeLessThan(steps[i - 1].maxDpi);
      expect(steps[i].imageQuality).toBeLessThan(steps[i - 1].imageQuality);
    }
  });

  it('applies overrides on top of a level', () => {
    const options = compressPresetOptions('high', { grayscale: true });
    expect(options.grayscale).toBe(true);
    expect(matchHyperPreset(options)).toBe('high');
  });
});

describe('nextCompressLevel', () => {
  it('steps one level stronger or gentler', () => {
    expect(nextCompressLevel('low', 'smaller')).toBe('medium');
    expect(nextCompressLevel('medium', 'smaller')).toBe('high');
    expect(nextCompressLevel('high', 'smaller')).toBe('extreme');
    expect(nextCompressLevel('extreme', 'sharper')).toBe('high');
    expect(nextCompressLevel('high', 'sharper')).toBe('medium');
    expect(nextCompressLevel('medium', 'sharper')).toBe('low');
  });

  it('stops at the ends', () => {
    expect(nextCompressLevel('extreme', 'smaller')).toBeNull();
    expect(nextCompressLevel('low', 'sharper')).toBeNull();
  });

  it('has no neighbours for Lossless, Custom or unknown levels', () => {
    for (const level of ['lossless', 'custom', '', null]) {
      expect(nextCompressLevel(level, 'smaller')).toBeNull();
      expect(nextCompressLevel(level, 'sharper')).toBeNull();
    }
  });
});

describe('resolveCompressLevel', () => {
  it('keeps Hyper levels', () => {
    for (const level of COMPRESS_LEVELS) {
      expect(resolveCompressLevel(level)).toBe(level);
    }
  });

  it('maps levels saved by older workflows', () => {
    expect(resolveCompressLevel('light')).toBe('low');
    expect(resolveCompressLevel('balanced')).toBe('medium');
    expect(resolveCompressLevel('aggressive')).toBe('high');
  });

  it('treats extreme as a real level now', () => {
    expect(resolveCompressLevel('extreme')).toBe('extreme');
  });

  it('falls back to medium for anything else', () => {
    expect(resolveCompressLevel('custom')).toBe('medium');
    expect(resolveCompressLevel('')).toBe('medium');
    expect(resolveCompressLevel('constructor')).toBe('medium');
  });
});

describe('matchHyperPreset', () => {
  it('recognises every level', () => {
    for (const level of COMPRESS_LEVELS) {
      expect(matchHyperPreset(compressPresetOptions(level))).toBe(level);
    }
  });

  it('matches High once its values are set by hand in the Custom panel', () => {
    let options = compressPresetOptions('medium');
    options = setHyperOption(options, 'maxDpi', 100);
    expect(matchHyperPreset(options)).toBeNull();
    options = setHyperOption(options, 'imageQuality', 35);
    expect(matchHyperPreset(options)).toBe('high');
  });

  it('ignores grayscale, PDF/A, Brotli and content protection toggles', () => {
    const options = normalizeHyperOptions({
      ...HYPER_PRESETS.high,
      grayscale: true,
      preserveConformance: true,
      brotli: true,
      rasterizeText: true,
      removeSignatures: true,
    });
    expect(matchHyperPreset(options)).toBe('extreme');
  });

  it('returns null once a preset option is changed', () => {
    const options = normalizeHyperOptions({
      ...HYPER_PRESETS.medium,
      imageQuality: 63,
    });
    expect(matchHyperPreset(options)).toBeNull();
  });
});

describe('applyHyperPreset', () => {
  it('swaps preset values but keeps the independent toggles', () => {
    const current = normalizeHyperOptions({
      ...HYPER_PRESETS.medium,
      imageQuality: 33,
      grayscale: true,
      preserveConformance: true,
      brotli: true,
      rasterizeText: true,
      removeSignatures: true,
    });
    const next = applyHyperPreset('low', current);
    expect(next.imageQuality).toBe(HYPER_PRESETS.low.imageQuality);
    expect(next.maxDpi).toBe(HYPER_PRESETS.low.maxDpi);
    expect(next.grayscale).toBe(true);
    expect(next.preserveConformance).toBe(true);
    expect(next.brotli).toBe(true);
    expect(next.rasterizeText).toBe(true);
    expect(next.removeSignatures).toBe(true);
    expect(matchHyperPreset(next)).toBe('low');
  });

  it('moves between High and Extreme and keeps the toggles', () => {
    const high = applyHyperPreset(
      'high',
      compressPresetOptions('medium', { grayscale: true })
    );
    expect(matchHyperPreset(high)).toBe('high');
    const extreme = applyHyperPreset('extreme', high);
    expect(matchHyperPreset(extreme)).toBe('extreme');
    expect(extreme.grayscale).toBe(true);
    expect(extreme.maxDpi).toBe(72);
  });
});

describe('setHyperOption', () => {
  it('sets one option and normalises the rest', () => {
    const medium = normalizeHyperOptions(HYPER_PRESETS.medium);
    const next = setHyperOption(medium, 'imageQuality', 63);
    expect(next.imageQuality).toBe(63);
    expect(matchHyperPreset(next)).toBeNull();
    expect(matchHyperPreset(setHyperOption(next, 'imageQuality', 50))).toBe(
      'medium'
    );
  });

  it('keeps the deprecated removeAnnots box in step with annotations', () => {
    const medium = normalizeHyperOptions(HYPER_PRESETS.medium);
    const on = setHyperOption(medium, 'removeAnnots', true);
    expect(on.removeAnnots).toBe(true);
    expect(on.annotations).toBe('flatten');
    expect(matchHyperPreset(on)).toBeNull();
    const off = setHyperOption(on, 'removeAnnots', false);
    expect(off.removeAnnots).toBe(false);
    expect(off.annotations).toBe('keep');
    expect(matchHyperPreset(off)).toBe('medium');
  });
});

describe('targetSizeToBytes', () => {
  it('converts KB and MB', () => {
    expect(targetSizeToBytes(100, 'kb')).toBe(102400);
    expect(targetSizeToBytes(1.5, 'mb')).toBe(1572864);
  });

  it('treats empty, zero, negative and tiny values as no target', () => {
    expect(targetSizeToBytes(Number(''), 'mb')).toBeUndefined();
    expect(targetSizeToBytes(0, 'kb')).toBeUndefined();
    expect(targetSizeToBytes(-5, 'kb')).toBeUndefined();
    expect(targetSizeToBytes(Number.NaN, 'kb')).toBeUndefined();
    expect(targetSizeToBytes(0.0001, 'kb')).toBeUndefined();
  });
});

function textBuffer(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

describe('hasPdfHeader', () => {
  it('finds the header at the start or within the first 1024 bytes', () => {
    expect(hasPdfHeader(textBuffer('%PDF-1.7\n'))).toBe(true);
    expect(hasPdfHeader(textBuffer(`${' '.repeat(500)}%PDF-1.4`))).toBe(true);
  });

  it('rejects empty files, other formats and late headers', () => {
    expect(hasPdfHeader(new ArrayBuffer(0))).toBe(false);
    expect(hasPdfHeader(textBuffer('PK zip archive'))).toBe(false);
    expect(hasPdfHeader(textBuffer(`${' '.repeat(1024)}%PDF-1.7`))).toBe(false);
  });
});

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: MessageEvent<HyperCompressResponse>) => void) | null =
    null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  posted: { message: HyperCompressRequest; transfer: ArrayBuffer[] }[] = [];
  terminated = false;

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: HyperCompressRequest, transfer: ArrayBuffer[]) {
    this.posted.push({ message, transfer });
  }

  terminate() {
    this.terminated = true;
  }

  reply(message: HyperCompressResponse) {
    this.onmessage?.(new MessageEvent('message', { data: message }));
  }

  lastId(): number {
    return this.posted[this.posted.length - 1].message.id;
  }
}

const bw = vi.hoisted(() => ({ compressBlackAndWhite: vi.fn() }));
vi.mock('../js/utils/compress-bw.js', () => bw);

const sampleResult: HyperWasmResult = {
  data: new Uint8Array([1, 2, 3]),
  originalSize: 10,
  compressedSize: 3,
  signed: false,
  signaturesRemoved: false,
  pdfa: null,
  pdfaOutcome: 'none',
  metTarget: null,
  warnings: [],
};

describe('Hyper worker bridge', () => {
  let bridge: typeof import('../js/utils/compress');

  beforeEach(async () => {
    FakeWorker.instances = [];
    vi.stubGlobal('Worker', FakeWorker);
    vi.resetModules();
    bridge = await import('../js/utils/compress');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('hands the PDF to the worker without copying and returns the result', async () => {
    const pdf = textBuffer('%PDF-1.7 body');
    const pending = bridge.compressWithHyper(pdf, { preset: 'high' });
    const worker = FakeWorker.instances[0];
    expect(worker.posted[0].transfer).toEqual([pdf]);
    expect(worker.posted[0].message).toMatchObject({
      type: 'compress',
      options: { preset: 'high' },
    });
    worker.reply({ id: worker.lastId(), type: 'result', result: sampleResult });
    await expect(pending).resolves.toEqual({
      ...sampleResult,
      restricted: false,
      restrictionsRemoved: false,
    });
  });

  it('passes the owner-restriction override and returns the flags', async () => {
    const pending = bridge.compressWithHyper(textBuffer('%PDF-1.7'), {
      options: { grayscale: true },
      removeRestrictions: true,
    });
    const worker = FakeWorker.instances[0];
    const posted = worker.posted[0].message;
    expect(posted).toMatchObject({
      type: 'compress',
      options: { options: { grayscale: true } },
      removeRestrictions: true,
    });
    if (posted.type !== 'compress') throw new Error('not a compress request');
    expect(posted.options).not.toHaveProperty('removeRestrictions');
    worker.reply({
      id: worker.lastId(),
      type: 'result',
      result: sampleResult,
      restricted: true,
    });
    await expect(pending).resolves.toMatchObject({
      restricted: true,
      restrictionsRemoved: false,
    });
  });

  it('passes target-search progress on and keeps waiting for the result', async () => {
    const progress: string[] = [];
    const pending = bridge.compressWithHyper(
      textBuffer('%PDF-1.7 body'),
      { preset: 'medium', targetSizeBytes: 1000 },
      (p) => progress.push(bridge.describeTargetProgress(p))
    );
    const worker = FakeWorker.instances[0];
    const id = worker.lastId();
    worker.reply({ id, type: 'progress', progress: { step: 1, estimate: 2 } });
    worker.reply({ id, type: 'progress', progress: { step: 2, estimate: 2 } });
    worker.reply({ id, type: 'result', result: sampleResult });
    await expect(pending).resolves.toMatchObject(sampleResult);
    expect(progress).toEqual([
      'Trying a smaller setting (1 of ~2)...',
      'Trying a smaller setting (2 of ~2)...',
    ]);
  });

  it('reports a wrong password as decrypt_failed and keeps the worker', async () => {
    const pending = bridge.compressWithHyper(textBuffer('%PDF-1.7'), {
      password: 'nope',
    });
    const worker = FakeWorker.instances[0];
    worker.reply({
      id: worker.lastId(),
      type: 'error',
      code: 'decrypt_failed',
      message: 'wrong or missing password',
    });
    await expect(pending).rejects.toMatchObject({ code: 'decrypt_failed' });
    expect(worker.terminated).toBe(false);

    const next = bridge.verifyHyperPassword(textBuffer('%PDF-1.7'), 'x');
    expect(FakeWorker.instances).toHaveLength(1);
    worker.reply({ id: worker.lastId(), type: 'verified', valid: true });
    await expect(next).resolves.toBe(true);
  });

  it('starts a fresh worker after an engine error', async () => {
    const pending = bridge.compressWithHyper(textBuffer('%PDF-1.7'), {});
    const worker = FakeWorker.instances[0];
    worker.reply({
      id: worker.lastId(),
      type: 'error',
      code: 'engine_error',
      message: 'boom',
    });
    await expect(pending).rejects.toBeInstanceOf(HyperError);
    expect(worker.terminated).toBe(true);

    void bridge.verifyHyperPassword(textBuffer('%PDF-1.7'), '');
    expect(FakeWorker.instances).toHaveLength(2);
  });

  it('fails every pending job when the worker crashes', async () => {
    const first = bridge.compressWithHyper(textBuffer('%PDF-1.7'), {});
    const second = bridge.verifyHyperPassword(textBuffer('%PDF-1.7'), '');
    const worker = FakeWorker.instances[0];
    worker.onerror?.(new ErrorEvent('error', { message: 'out of memory' }));
    await expect(first).rejects.toMatchObject({
      code: 'engine_error',
      message: 'out of memory',
    });
    await expect(second).rejects.toMatchObject({ code: 'engine_error' });
    expect(worker.terminated).toBe(true);
  });

  it('rejects a file that is not a PDF without starting the engine', async () => {
    await expect(
      bridge.compressWithHyper(textBuffer('just text'), {})
    ).rejects.toMatchObject({ message: 'This file is not a valid PDF.' });
    expect(FakeWorker.instances).toHaveLength(0);
  });
  it('hands a black-and-white request to the black-and-white step', async () => {
    bw.compressBlackAndWhite.mockResolvedValueOnce('done');
    const pdf = textBuffer('%PDF-1.7');
    const request = { blackAndWhite: true, preset: 'high' as const };
    await expect(bridge.compressWithHyper(pdf, request)).resolves.toBe('done');
    expect(bw.compressBlackAndWhite).toHaveBeenCalledWith(
      pdf,
      request,
      undefined
    );
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it('passes target-search progress on from the black-and-white step', async () => {
    bw.compressBlackAndWhite.mockImplementationOnce(
      async (_pdf: ArrayBuffer, _request: unknown, onProgress) => {
        onProgress?.({ phase: 'convert', page: 1, pages: 1 });
        onProgress?.({ phase: 'target', progress: { step: 1, estimate: 2 } });
        return 'done';
      }
    );
    const seen: unknown[] = [];
    await bridge.compressWithHyper(
      textBuffer('%PDF-1.7'),
      { blackAndWhite: true, targetSizeBytes: 1000 },
      (progress) => seen.push(progress)
    );
    expect(seen).toEqual([{ step: 1, estimate: 2 }]);
  });
});
