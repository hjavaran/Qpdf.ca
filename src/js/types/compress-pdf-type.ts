import type {
  HyperCompressOptions,
  HyperErrorCode,
  HyperWasmOptions,
  HyperWasmResult,
} from 'hyper-compress-wasm';

/**
 * Qpdf.ca's compression levels. The engine only ships low/medium/high/lossless
 * presets; our own table in utils/compress.ts maps these onto engine options.
 */
export type QpdfCompressLevel =
  | 'low'
  | 'medium'
  | 'high'
  | 'extreme'
  | 'lossless';

/** Levels on the "smaller / sharper" ladder, gentlest first. */
export type QpdfLadderLevel = Exclude<QpdfCompressLevel, 'lossless'>;

export type HyperCompressRequest =
  | {
      id: number;
      type: 'compress';
      bytes: ArrayBuffer;
      options: HyperWasmOptions;
      /**
       * Let the engine's unencrypted output stand for a PDF that has
       * owner-password restrictions but opens without a password
       * ("Override content protection").
       */
      removeRestrictions?: boolean;
    }
  | { id: number; type: 'verify'; bytes: ArrayBuffer; password: string };

/** Progress of a target-size search: smaller setting `step` of about `estimate`. */
export interface HyperCompressProgress {
  step: number;
  estimate: number;
}

export type HyperCompressResponse =
  | { id: number; type: 'progress'; progress: HyperCompressProgress }
  | {
      id: number;
      type: 'result';
      result: HyperWasmResult;
      /**
       * True when the PDF has owner-password restrictions that compressing
       * would remove, so the worker returned the original unchanged.
       */
      restricted?: boolean;
      /** True when such restrictions were dropped because removeRestrictions was set. */
      restrictionsRemoved?: boolean;
    }
  | { id: number; type: 'verified'; valid: boolean }
  | { id: number; type: 'error'; code: HyperErrorCode; message: string };

/** What the page asks of the worker bridge: engine options plus Qpdf.ca's own. */
export interface QpdfCompressRequest extends HyperWasmOptions {
  removeRestrictions?: boolean;
  /**
   * "Scanned document: convert to black and white". Qpdf.ca's own step, run
   * before the engine (utils/compress-bw.ts); not an engine option.
   */
  blackAndWhite?: boolean;
}

/** Why a page was not converted to black and white. */
export type BwSkipReason =
  /** Not a plain scan: visible text, drawings, no image or several images. */
  | 'not-scan'
  /** Looks like a photograph or dark artwork rather than a document. */
  | 'photo'
  /** Below 100 DPI: too coarse to threshold legibly. */
  | 'low-res'
  /** Its image is black and white (1-bit) already. */
  | 'already-bw'
  /** Its image could not be decoded or replaced. */
  | 'unreadable';

/** What the black-and-white step did to one file. */
export interface BwOutcome {
  pages: number;
  converted: number;
  skipped: Partial<Record<BwSkipReason, number>>;
  /** Why the file was not converted at all, when it was not even examined. */
  notApplied?: 'pdfa1' | 'unreadable' | 'protected';
}

/** Engine result plus the worker's owner-restriction flags. */
export interface QpdfCompressResult extends HyperWasmResult {
  restricted: boolean;
  restrictionsRemoved: boolean;
  /** Present when black-and-white conversion was requested. */
  blackAndWhite?: BwOutcome;
}

/** Everything one compression run needs; kept so the result view can re-run it. */
export interface CompressRunSettings {
  files: File[];
  options: HyperCompressOptions;
  targetBytes: number | undefined;
  /** "Override content protection" for owner-restricted PDFs. */
  removeRestrictions: boolean;
  /** "Scanned document: convert to black and white". */
  blackAndWhite: boolean;
}

export type CompressLockStatus =
  | 'checking'
  | 'open'
  | 'locked'
  | 'wrong'
  | 'unlocked';

export interface CompressFileLock {
  status: CompressLockStatus;
  password: string;
  attempt: number;
}

export interface CompressPasswordField {
  root: HTMLElement;
  input: HTMLInputElement;
  status: HTMLElement;
  lockIcon: HTMLElement;
  unlockIcon: HTMLElement;
}

interface HyperOptionFieldBase {
  key: keyof HyperCompressOptions;
  label: string;
  help?: string;
}

export type HyperOptionField =
  | (HyperOptionFieldBase & { type: 'bool' })
  | (HyperOptionFieldBase & { type: 'number'; min: number; max: number })
  | (HyperOptionFieldBase & { type: 'dpi' });

export interface HyperOptionSection {
  title: string;
  open?: boolean;
  fields: HyperOptionField[];
}
