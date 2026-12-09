// "Scanned document: convert to black and white" for Compress PDF.
//
// Pages that are plain scans (one full-page image, no visible text or
// drawing) get their image replaced in place by a 1-bit image of the same
// aspect ratio. The page's content stream keeps drawing it into the same
// place, so rotation, an invisible OCR text layer, annotations, links,
// bookmarks and metadata all stay as they were. The engine then compresses
// the result as usual and encodes the 1-bit images losslessly as JBIG2.
//
// pdf.js decodes each page's image (any encoding: JPEG, JPEG 2000, Flate,
// indexed, CMYK...) on its own worker; thresholding and the pdf-lib rewrite
// run in bw.worker.ts, one page at a time.
import './setup-pdf-worker.js';
import { AnnotationMode, ImageKind, OPS } from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { HyperCompressOptions } from 'hyper-compress-wasm';
import type {
  BwOutcome,
  BwSkipReason,
  HyperCompressProgress,
  QpdfCompressRequest,
  QpdfCompressResult,
} from '@/types';

import { getPDFDocument } from './helpers.js';
import { compressPresetOptions, compressWithHyper } from './compress.js';
import { classifyOperatorList, type BwOps } from './bw-classify.js';
import { imageDpi } from './bw-threshold.js';
import { bwEngineOptions, emptyBwOutcome } from './bw-outcome.js';
import type { BwPixels, BwRequest, BwResponse } from './bw-protocol.js';

/** Progress: before each page is examined (1-based), then the engine pass. */
export type BwProgressEvent =
  | { phase: 'convert'; page: number; pages: number }
  | { phase: 'compress' }
  /** The final engine pass is searching for the size target. */
  | { phase: 'target'; progress: HyperCompressProgress };
export type BwProgress = (event: BwProgressEvent) => void;

class BwWorkerClient {
  private readonly worker = new Worker(
    new URL('./bw.worker.ts', import.meta.url),
    { type: 'module' }
  );
  private nextId = 0;
  private readonly jobs = new Map<
    number,
    { resolve: (r: BwResponse) => void; reject: (e: Error) => void }
  >();

  constructor() {
    this.worker.onmessage = (e: MessageEvent<BwResponse & { id: number }>) => {
      const job = this.jobs.get(e.data.id);
      if (!job) return;
      this.jobs.delete(e.data.id);
      if (e.data.type === 'error') job.reject(new Error(e.data.message));
      else job.resolve(e.data);
    };
    this.worker.onerror = (e: ErrorEvent) => {
      e.preventDefault();
      this.fail(new Error(e.message || 'black-and-white worker stopped'));
    };
    this.worker.onmessageerror = () =>
      this.fail(new Error('black-and-white worker sent an unreadable reply'));
  }

  private fail(error: Error): void {
    for (const job of this.jobs.values()) job.reject(error);
    this.jobs.clear();
  }

  call<T extends BwResponse['type']>(
    request: BwRequest,
    expect: T,
    transfer: (ArrayBuffer | ImageBitmap)[] = []
  ): Promise<Extract<BwResponse, { type: T }>> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.jobs.set(id, {
        resolve: (r) => {
          if (r.type === expect) {
            resolve(r as Extract<BwResponse, { type: T }>);
          } else reject(new Error(`unexpected reply ${r.type}`));
        },
        reject,
      });
      this.worker.postMessage({ id, ...request }, transfer);
    });
  }

  terminate(): void {
    this.fail(new Error('black-and-white worker closed'));
    this.worker.terminate();
  }
}

interface DecodedImageObject {
  width: number;
  height: number;
  kind?: number;
  data?: Uint8Array | Uint8ClampedArray | null;
  bitmap?: ImageBitmap;
  ref?: string | null;
}

const IMAGE_TIMEOUT_MS = 120000;

/** The decoded image pdf.js sent for `objId` (null when it could not decode it). */
function decodedImage(
  page: PDFPageProxy,
  objId: string
): Promise<DecodedImageObject | null> {
  // Images used on several pages are cached document-wide under a "g_" id.
  const objs = objId.startsWith('g_') ? page.commonObjs : page.objs;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), IMAGE_TIMEOUT_MS);
    objs.get(objId, (data: unknown) => {
      clearTimeout(timer);
      resolve((data as DecodedImageObject | null) ?? null);
    });
  });
}

function openWithPdfJs(bytes: ArrayBuffer): Promise<PDFDocumentProxy> {
  return getPDFDocument({
    data: new Uint8Array(bytes),
    // Raw decoded pixels rather than ImageBitmaps, which only a canvas reads.
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    disableFontFace: true,
    stopAtErrors: false,
  }).promise;
}

type PageStatus = 'converted' | 'ok' | BwSkipReason;

/**
 * Examines one page. In 'convert' mode a qualifying page's image is replaced
 * in the worker's open document; in 'analyse' mode the worker only checks
 * whether it would qualify. `seen` remembers images shared by several pages.
 */
async function examinePage(
  doc: PDFDocumentProxy,
  pageNumber: number,
  client: BwWorkerClient,
  mode: 'convert' | 'analyse',
  seen: Map<string, PageStatus>
): Promise<PageStatus> {
  const page = await doc.getPage(pageNumber);
  try {
    const list = await page.getOperatorList({
      annotationMode: AnnotationMode.DISABLE,
    });
    const verdict = classifyOperatorList(
      list.fnArray,
      list.argsArray,
      OPS as unknown as BwOps,
      page.view
    );
    if (!verdict.scan) return 'not-scan';
    const image = await decodedImage(page, verdict.objId);
    if (!image?.ref) return 'unreadable';
    const known = seen.get(image.ref);
    if (known) return known;
    let status: PageStatus;
    if (image.kind === ImageKind.GRAYSCALE_1BPP) {
      status = 'already-bw';
    } else {
      const { dpiX, dpiY } = imageDpi(
        image.width,
        image.height,
        verdict.matrix,
        page.userUnit
      );
      const pixels: BwPixels = {
        width: image.width,
        height: image.height,
        kind: image.kind ?? 0,
        dpiX,
        dpiY,
      };
      const transfer: (ArrayBuffer | ImageBitmap)[] = [];
      if (image.bitmap) {
        pixels.bitmap = image.bitmap;
        transfer.push(image.bitmap);
      } else if (image.data && image.data.byteLength > 0) {
        const { data } = image;
        pixels.data =
          data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
            ? (data.buffer as ArrayBuffer)
            : (data.slice().buffer as ArrayBuffer);
        transfer.push(pixels.data);
      } else {
        return 'unreadable';
      }
      if (mode === 'analyse') {
        const r = await client.call(
          { type: 'analyse', ...pixels },
          'analysed',
          transfer
        );
        status = r.status;
      } else {
        const r = await client.call(
          { type: 'convert', ref: image.ref, ...pixels },
          'converted',
          transfer
        );
        status = r.status;
      }
    }
    seen.set(image.ref, status);
    return status;
  } catch (err) {
    console.warn(`[Qpdf.ca] Black and white: page ${pageNumber} skipped:`, err);
    return 'unreadable';
  } finally {
    page.cleanup();
  }
}

/**
 * Lossless pass that only decrypts, checks signatures and restrictions the
 * way a normal run does, so the conversion can work on a plain PDF.
 */
function prepassOptions(
  options: Partial<HyperCompressOptions> | undefined
): HyperCompressOptions {
  return compressPresetOptions('lossless', {
    removeSignatures: options?.removeSignatures ?? false,
    // Keep any PDF/A claim; the final pass decides with the user's setting.
    preserveConformance: true,
  });
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : (bytes.slice().buffer as ArrayBuffer);
}

/**
 * Compress Pdf with black-and-white conversion of its scanned pages. Behaves
 * like compressWithHyper otherwise: signed and owner-restricted PDFs are left
 * untouched unless the request overrides that, a wrong password throws.
 */
export async function compressBlackAndWhite(
  pdf: ArrayBuffer,
  request: QpdfCompressRequest,
  onProgress?: BwProgress
): Promise<QpdfCompressResult> {
  const originalSize = pdf.byteLength;
  const engineRequest: QpdfCompressRequest = {
    ...request,
    blackAndWhite: false,
  };
  let work = pdf;
  let pre: QpdfCompressResult | null = null;
  let outcome: BwOutcome;
  const client = new BwWorkerClient();
  try {
    let opened: Extract<BwResponse, { type: 'opened' }>;
    try {
      opened = await client.call(
        { type: 'open', bytes: work.slice(0) },
        'opened'
      );
    } catch (err) {
      console.warn('[Qpdf.ca] Black and white: could not open:', err);
      opened = {
        type: 'opened',
        status: 'unreadable',
        signed: false,
        pdfa1: false,
      };
    }
    if (opened.status === 'encrypted' || opened.signed) {
      // pdf-lib cannot read encrypted files, and rewriting a signed one must
      // not happen unless its signatures are being removed anyway. Let the
      // engine decrypt (and apply today's signature and restriction rules)
      // without touching any image first.
      // An owner-password-only PDF opens with an empty password, but engine
      // 1.2.2 only decrypts it properly when given a non-empty one; its
      // first line counts, so "\n" means "the empty password". Only when
      // the user chose to remove such restrictions anyway.
      const ownerOnly =
        opened.status === 'encrypted' &&
        !request.password &&
        request.removeRestrictions === true;
      pre = await compressWithHyper(work.slice(0), {
        ...engineRequest,
        targetSizeBytes: undefined,
        options: prepassOptions(request.options),
        ...(ownerOnly ? { password: '\n' } : {}),
      });
      if (ownerOnly) pre = { ...pre, restrictionsRemoved: true };
      if (pre.signed || pre.restricted) {
        return {
          ...pre,
          blackAndWhite: { ...emptyBwOutcome(), notApplied: 'protected' },
        };
      }
      work = toArrayBuffer(pre.data);
      opened = await client
        .call({ type: 'open', bytes: work.slice(0) }, 'opened')
        .catch(() => ({ ...opened, status: 'unreadable' as const }));
    }

    if (opened.status !== 'ok') {
      outcome = { ...emptyBwOutcome(), notApplied: 'unreadable' };
    } else if (opened.pdfa1 && request.options?.preserveConformance) {
      outcome = { ...emptyBwOutcome(), notApplied: 'pdfa1' };
      await client.call({ type: 'close' }, 'closed');
    } else {
      try {
        const doc = await openWithPdfJs(work.slice(0));
        try {
          outcome = emptyBwOutcome(doc.numPages);
          const seen = new Map<string, PageStatus>();
          for (let n = 1; n <= doc.numPages; n++) {
            onProgress?.({ phase: 'convert', page: n, pages: doc.numPages });
            const status = await examinePage(doc, n, client, 'convert', seen);
            if (status === 'converted') outcome.converted++;
            else if (status !== 'ok') {
              outcome.skipped[status] = (outcome.skipped[status] ?? 0) + 1;
            }
          }
        } finally {
          await doc.destroy();
        }
        if (outcome.converted > 0) {
          work = (await client.call({ type: 'save' }, 'saved')).bytes;
        }
      } catch (err) {
        console.warn('[Qpdf.ca] Black and white: conversion failed:', err);
        outcome = { ...emptyBwOutcome(), notApplied: 'unreadable' };
        work = pre ? toArrayBuffer(pre.data) : pdf;
      }
    }
  } finally {
    client.terminate();
  }

  onProgress?.({ phase: 'compress' });
  const result = await compressWithHyper(
    work,
    {
      ...engineRequest,
      password: pre ? '' : request.password,
      options: bwEngineOptions(request.options, outcome.converted),
    },
    (progress) => onProgress?.({ phase: 'target', progress })
  );
  return {
    ...result,
    originalSize,
    signaturesRemoved:
      result.signaturesRemoved || pre?.signaturesRemoved === true,
    restrictionsRemoved:
      result.restrictionsRemoved || pre?.restrictionsRemoved === true,
    blackAndWhite: outcome,
  };
}

/**
 * Whether a PDF looks like a scanned document: up to three sample pages
 * (first, middle, last) are examined with the same rules as the conversion,
 * and at least half must qualify. Encrypted or unreadable files: false.
 * `cancelled` is checked between pages so a stale check stops early.
 */
export async function detectScannedPdf(
  bytes: ArrayBuffer,
  cancelled: () => boolean = () => false
): Promise<boolean> {
  let doc: PDFDocumentProxy;
  try {
    doc = await openWithPdfJs(bytes);
  } catch {
    return false;
  }
  const client = new BwWorkerClient();
  try {
    const n = doc.numPages;
    const sample = [...new Set([1, Math.ceil(n / 2), n])].filter((p) => p >= 1);
    const seen = new Map<string, PageStatus>();
    let scans = 0;
    let checked = 0;
    for (const pageNumber of sample) {
      if (cancelled()) return false;
      const status = await examinePage(
        doc,
        pageNumber,
        client,
        'analyse',
        seen
      );
      checked++;
      if (status === 'ok') scans++;
    }
    return scans > 0 && scans * 2 >= checked;
  } catch {
    return false;
  } finally {
    client.terminate();
    await doc.destroy().catch(() => {});
  }
}
