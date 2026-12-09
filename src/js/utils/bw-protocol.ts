// Messages between utils/compress-bw.ts and bw.worker.ts.
import type { BwStats } from './bw-threshold.js';

/** Decoded image as pdf.js hands it over: raw pixels or an ImageBitmap. */
export interface BwPixels {
  width: number;
  height: number;
  /** pdf.js ImageKind of `data`. */
  kind: number;
  data?: ArrayBuffer;
  bitmap?: ImageBitmap;
  /** Effective resolution of the image as drawn on its page. */
  dpiX: number;
  dpiY: number;
}

export type BwRequest =
  | { type: 'open'; bytes: ArrayBuffer }
  | ({ type: 'convert'; ref: string } & BwPixels)
  | ({ type: 'analyse' } & BwPixels)
  | { type: 'save' }
  | { type: 'close' };

export type BwConvertStatus =
  | 'converted'
  | 'photo'
  | 'low-res'
  | 'already-bw'
  | 'unreadable';

export type BwResponse =
  | {
      type: 'opened';
      status: 'ok' | 'encrypted' | 'unreadable';
      /** Possibly digitally signed (has a signature dictionary). */
      signed: boolean;
      /** Claims PDF/A-1, which does not allow JBIG2. */
      pdfa1: boolean;
    }
  | {
      type: 'converted';
      status: BwConvertStatus;
      width?: number;
      height?: number;
      bytes?: number;
      stats?: BwStats;
    }
  | {
      type: 'analysed';
      status: 'ok' | 'photo' | 'low-res';
      stats?: BwStats;
    }
  | { type: 'saved'; bytes: ArrayBuffer }
  | { type: 'closed' }
  | { type: 'error'; message: string };
