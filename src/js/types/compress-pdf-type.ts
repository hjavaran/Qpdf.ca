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

export type HyperCompressResponse =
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
}

/** Engine result plus the worker's owner-restriction flags. */
export interface QpdfCompressResult extends HyperWasmResult {
  restricted: boolean;
  restrictionsRemoved: boolean;
}

/** Everything one compression run needs; kept so the result view can re-run it. */
export interface CompressRunSettings {
  files: File[];
  options: HyperCompressOptions;
  targetBytes: number | undefined;
  /** "Override content protection" for owner-restricted PDFs. */
  removeRestrictions: boolean;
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
