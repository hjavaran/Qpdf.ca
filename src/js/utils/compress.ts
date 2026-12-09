import {
  HYPER_PRESETS,
  HyperError,
  normalizeHyperOptions,
} from 'hyper-compress-wasm';
import type { HyperCompressOptions } from 'hyper-compress-wasm';
import type {
  HyperCompressProgress,
  HyperCompressRequest,
  HyperCompressResponse,
  QpdfCompressLevel,
  QpdfCompressRequest,
  QpdfCompressResult,
  QpdfLadderLevel,
} from '@/types';

import { trText } from '../i18n/i18n.js';

export const COMPRESS_LEVELS: readonly QpdfCompressLevel[] = [
  'low',
  'medium',
  'high',
  'extreme',
  'lossless',
];

/** Gentlest to strongest; "Make it smaller / sharper" moves along this. */
export const COMPRESS_LADDER: readonly QpdfLadderLevel[] = [
  'low',
  'medium',
  'high',
  'extreme',
];

/**
 * Qpdf.ca's level table, layered on the engine's presets (engine 1.2.2 knows
 * only low/medium/high/lossless). Our "high" fills the gap between the
 * engine's medium (150 DPI, q50) and its high (72 DPI, q20), which leaves
 * small print on scans illegible; the engine's high is our "extreme".
 */
export const COMPRESS_PRESETS: Readonly<
  Record<QpdfCompressLevel, HyperCompressOptions>
> = {
  low: HYPER_PRESETS.low,
  medium: HYPER_PRESETS.medium,
  high: {
    ...HYPER_PRESETS.medium,
    imageQuality: 35,
    maxDpi: 100,
    // Keep 1-bit (black-and-white) scans at full resolution: they are small
    // already and downsampling them blurs text.
    maxDpiMono: 0,
  },
  extreme: HYPER_PRESETS.high,
  lossless: HYPER_PRESETS.lossless,
};

const LEGACY_LEVELS: Record<string, QpdfCompressLevel> = {
  light: 'low',
  balanced: 'medium',
  aggressive: 'high',
};

const PRESET_INDEPENDENT_OPTIONS: ReadonlySet<keyof HyperCompressOptions> =
  new Set([
    'grayscale',
    'preserveConformance',
    'brotli',
    'rasterizeText',
    'removeSignatures',
  ]);

export function resolveCompressLevel(value: string): QpdfCompressLevel {
  return (
    COMPRESS_LEVELS.find((level) => level === value) ??
    (Object.hasOwn(LEGACY_LEVELS, value) ? LEGACY_LEVELS[value] : 'medium')
  );
}

/** Full engine options for a level, with optional overrides on top. */
export function compressPresetOptions(
  level: QpdfCompressLevel,
  overrides: Partial<HyperCompressOptions> = {}
): HyperCompressOptions {
  return normalizeHyperOptions({ ...COMPRESS_PRESETS[level], ...overrides });
}

export function applyHyperPreset(
  level: QpdfCompressLevel,
  current: HyperCompressOptions
): HyperCompressOptions {
  return compressPresetOptions(level, {
    grayscale: current.grayscale,
    preserveConformance: current.preserveConformance,
    brotli: current.brotli,
    rasterizeText: current.rasterizeText,
    removeSignatures: current.removeSignatures,
  });
}

/**
 * The next level along the ladder: 'smaller' is one step stronger, 'sharper'
 * one step gentler. Null at the ends and for levels off the ladder
 * (lossless, custom).
 */
export function nextCompressLevel(
  level: string | null,
  direction: 'smaller' | 'sharper'
): QpdfLadderLevel | null {
  const i = COMPRESS_LADDER.findIndex((step) => step === level);
  if (i === -1) return null;
  return COMPRESS_LADDER[i + (direction === 'smaller' ? 1 : -1)] ?? null;
}

export function setHyperOption(
  options: HyperCompressOptions,
  key: keyof HyperCompressOptions,
  value: number | boolean
): HyperCompressOptions {
  const next: HyperCompressOptions = { ...options, [key]: value };
  // removeAnnots is a deprecated alias for annotations: 'flatten' since engine
  // 1.2, and normalizeHyperOptions only maps it one way (true -> 'flatten').
  // The Custom panel's checkbox drives both so unticking it undoes the effect.
  if (key === 'removeAnnots') next.annotations = value ? 'flatten' : 'keep';
  return normalizeHyperOptions(next);
}

export function matchHyperPreset(
  options: HyperCompressOptions
): QpdfCompressLevel | null {
  return (
    COMPRESS_LEVELS.find((level) => {
      const preset = normalizeHyperOptions(COMPRESS_PRESETS[level]);
      return (Object.keys(preset) as (keyof HyperCompressOptions)[]).every(
        (key) =>
          PRESET_INDEPENDENT_OPTIONS.has(key) || preset[key] === options[key]
      );
    }) ?? null
  );
}

export function hasPdfHeader(head: ArrayBuffer): boolean {
  const bytes = new Uint8Array(head, 0, Math.min(head.byteLength, 1024));
  return new TextDecoder('latin1').decode(bytes).includes('%PDF-');
}

export function targetSizeToBytes(
  value: number,
  unit: string
): number | undefined {
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const bytes = Math.floor(value * (unit === 'kb' ? 1024 : 1024 * 1024));
  return bytes >= 1 ? bytes : undefined;
}

let hyperWorker: Worker | null = null;
let nextHyperJobId = 0;
const hyperJobs = new Map<
  number,
  {
    resolve: (message: HyperCompressResponse) => void;
    reject: (err: Error) => void;
    onProgress?: (progress: HyperCompressProgress) => void;
  }
>();

function discardHyperWorker(worker: Worker, error?: Error): void {
  worker.terminate();
  if (hyperWorker === worker) hyperWorker = null;
  if (!error) return;
  for (const job of hyperJobs.values()) job.reject(error);
  hyperJobs.clear();
}

function getHyperWorker(): Worker {
  if (hyperWorker) return hyperWorker;
  const worker = new Worker(
    new URL('./hyper-compress.worker.ts', import.meta.url),
    { type: 'module' }
  );
  worker.onmessage = (e: MessageEvent<HyperCompressResponse>) => {
    const message = e.data;
    const job = hyperJobs.get(message.id);
    if (!job) return;
    if (message.type === 'progress') {
      job.onProgress?.(message.progress);
      return;
    }
    hyperJobs.delete(message.id);
    if (message.type !== 'error') {
      job.resolve(message);
      return;
    }
    job.reject(new HyperError(message.code, message.message));
    if (message.code === 'engine_error' && hyperJobs.size === 0) {
      discardHyperWorker(worker);
    }
  };
  worker.onerror = (e: ErrorEvent) => {
    e.preventDefault();
    discardHyperWorker(
      worker,
      new HyperError(
        'engine_error',
        e.message || trText('The compression engine stopped unexpectedly.')
      )
    );
  };
  worker.onmessageerror = () => {
    discardHyperWorker(
      worker,
      new HyperError(
        'engine_error',
        trText('The compression engine returned an unreadable result.')
      )
    );
  };
  hyperWorker = worker;
  return worker;
}

function postToHyper(
  build: (id: number) => HyperCompressRequest,
  transfer: ArrayBuffer,
  onProgress?: (progress: HyperCompressProgress) => void
): Promise<HyperCompressResponse> {
  const worker = getHyperWorker();
  const id = ++nextHyperJobId;
  return new Promise((resolve, reject) => {
    hyperJobs.set(id, { resolve, reject, onProgress });
    worker.postMessage(build(id), [transfer]);
  });
}

/**
 * onProgress is called while a size target is being searched for (see
 * compress-target.ts); describeTargetProgress turns it into loader text.
 */
export async function compressWithHyper(
  pdf: ArrayBuffer,
  request: QpdfCompressRequest,
  onProgress?: (progress: HyperCompressProgress) => void
): Promise<QpdfCompressResult> {
  if (!hasPdfHeader(pdf)) {
    throw new HyperError(
      'engine_error',
      trText('This file is not a valid PDF.')
    );
  }
  const { removeRestrictions, blackAndWhite, ...options } = request;
  if (blackAndWhite) {
    // Qpdf.ca's own pre-step; it calls back here for the engine passes.
    const { compressBlackAndWhite } = await import('./compress-bw.js');
    return compressBlackAndWhite(
      pdf,
      request,
      onProgress &&
        ((event) => {
          if (event.phase === 'target') onProgress(event.progress);
        })
    );
  }
  const message = await postToHyper(
    (id) => ({
      id,
      type: 'compress',
      bytes: pdf,
      options,
      ...(removeRestrictions ? { removeRestrictions } : {}),
    }),
    pdf,
    onProgress
  );
  if (message.type !== 'result') {
    throw new HyperError(
      'engine_error',
      trText('Unexpected reply from the engine.')
    );
  }
  return {
    ...message.result,
    restricted: message.restricted === true,
    restrictionsRemoved: message.restrictionsRemoved === true,
  };
}

export async function verifyHyperPassword(
  pdf: ArrayBuffer,
  password: string
): Promise<boolean> {
  const message = await postToHyper(
    (id) => ({ id, type: 'verify', bytes: pdf, password }),
    pdf
  );
  if (message.type !== 'verified') {
    throw new HyperError(
      'engine_error',
      trText('Unexpected reply from the engine.')
    );
  }
  return message.valid;
}

export function describeTargetProgress(
  progress: HyperCompressProgress
): string {
  return trText('Trying a smaller setting ({{step}} of ~{{estimate}})...', {
    step: progress.step,
    estimate: progress.estimate,
  });
}
