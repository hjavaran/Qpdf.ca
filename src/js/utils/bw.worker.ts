// Black-and-white conversion worker: thresholds decoded page images and
// swaps them into the document in place (pdf-lib), off the main thread.
// The main thread (utils/compress-bw.ts) decodes pages with pdf.js and sends
// one image at a time, so only one page's pixels are in memory at once.
import type {
  PDFDocument as PDFDocumentType,
  PDFRef as PDFRefType,
} from 'pdf-lib';
import {
  IMAGE_KIND,
  bwRejectReason,
  convertToBw,
  type BwStats,
  type DecodedImage,
} from './bw-threshold.js';
import type { BwRequest, BwResponse } from './bw-protocol.js';

type PdfLib = typeof import('pdf-lib');

let lib: PdfLib | null = null;
let doc: PDFDocumentType | null = null;
const done = new Map<string, BwResponse>();

async function pdfLib(): Promise<PdfLib> {
  lib ??= await import('pdf-lib');
  return lib;
}

/** Image entries kept on the replacement XObject; everything else describes the old encoding. */
const KEEP_KEYS = ['OC', 'StructParent', 'Metadata', 'ID', 'Name', 'Intent'];

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes.slice()])
    .stream()
    .pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function pixelsFrom(
  request: Extract<BwRequest, { type: 'convert' | 'analyse' }>
): DecodedImage {
  const { width, height } = request;
  if (request.bitmap) {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2D canvas in worker');
    ctx.drawImage(request.bitmap, 0, 0, width, height);
    request.bitmap.close();
    const data = ctx.getImageData(0, 0, width, height).data;
    return { width, height, kind: IMAGE_KIND.RGBA_32BPP, data };
  }
  if (!request.data) throw new Error('image has no pixel data');
  return {
    width,
    height,
    kind: request.kind,
    data: new Uint8Array(request.data),
  };
}

function parseRef(lib: PdfLib, ref: string): PDFRefType | null {
  const m = /^(\d+)R(\d*)$/.exec(ref);
  return m ? lib.PDFRef.of(Number(m[1]), m[2] ? Number(m[2]) : 0) : null;
}

/** True when any object looks like a signature (signature dictionaries all carry /ByteRange). */
function maybeSigned(lib: PdfLib, d: PDFDocumentType): boolean {
  const byteRange = lib.PDFName.of('ByteRange');
  for (const [, object] of d.context.enumerateIndirectObjects()) {
    const dict =
      object instanceof lib.PDFDict
        ? object
        : object instanceof lib.PDFStream
          ? object.dict
          : null;
    if (dict?.has(byteRange)) return true;
  }
  return false;
}

/** True when the document claims PDF/A-1 in its XMP metadata. */
function claimsPdfA1(lib: PdfLib, d: PDFDocumentType): boolean {
  const meta = d.catalog.lookup(lib.PDFName.of('Metadata'));
  if (!(meta instanceof lib.PDFRawStream)) return false;
  try {
    const xmp = new TextDecoder('utf-8').decode(
      lib.decodePDFRawStream(meta).decode()
    );
    return /pdfaid:part\s*(?:=\s*["']\s*|>\s*)1\s*["'<]/.test(xmp);
  } catch {
    return false;
  }
}

async function open(bytes: ArrayBuffer): Promise<BwResponse> {
  const lib = await pdfLib();
  doc = null;
  done.clear();
  try {
    doc = await lib.PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    const encrypted = err instanceof Error && /encrypt/i.test(err.message);
    return {
      type: 'opened',
      status: encrypted ? 'encrypted' : 'unreadable',
      signed: false,
      pdfa1: false,
    };
  }
  return {
    type: 'opened',
    status: 'ok',
    signed: maybeSigned(lib, doc),
    pdfa1: claimsPdfA1(lib, doc),
  };
}

async function convert(
  request: Extract<BwRequest, { type: 'convert' }>
): Promise<BwResponse> {
  const previous = done.get(request.ref);
  if (previous) return previous;
  const remember = (response: BwResponse) => {
    done.set(request.ref, response);
    return response;
  };
  const lib = await pdfLib();
  const ref = parseRef(lib, request.ref);
  const target = ref && doc ? doc.context.lookup(ref) : null;
  if (!doc || !ref || !(target instanceof lib.PDFRawStream)) {
    return remember({ type: 'converted', status: 'unreadable' });
  }
  const dict = target.dict;
  const get = (key: string) => dict.lookup(lib.PDFName.of(key));
  if (
    get('Subtype') !== lib.PDFName.of('Image') ||
    get('ImageMask') === lib.PDFBool.True
  ) {
    return remember({ type: 'converted', status: 'unreadable' });
  }
  const bpc = get('BitsPerComponent');
  if (bpc instanceof lib.PDFNumber && bpc.asNumber() === 1) {
    return remember({ type: 'converted', status: 'already-bw' });
  }
  const bitmap = convertToBw(pixelsFrom(request), request.dpiX, request.dpiY);
  if (!bitmap) return remember({ type: 'converted', status: 'low-res' });
  if (bwRejectReason(bitmap.stats)) {
    return remember({
      type: 'converted',
      status: 'photo',
      stats: bitmap.stats,
    });
  }
  const contents = await deflate(bitmap.bits);
  const next = doc.context.obj({
    Type: 'XObject',
    Subtype: 'Image',
    Width: bitmap.width,
    Height: bitmap.height,
    ColorSpace: 'DeviceGray',
    BitsPerComponent: 1,
    Filter: 'FlateDecode',
  });
  for (const key of KEEP_KEYS) {
    const value = dict.get(lib.PDFName.of(key));
    if (value !== undefined) next.set(lib.PDFName.of(key), value);
  }
  doc.context.assign(ref, lib.PDFRawStream.of(next, contents));
  return remember({
    type: 'converted',
    status: 'converted',
    width: bitmap.width,
    height: bitmap.height,
    bytes: contents.length,
    stats: bitmap.stats,
  });
}

function analyse(request: Extract<BwRequest, { type: 'analyse' }>): BwResponse {
  const bitmap = convertToBw(pixelsFrom(request), request.dpiX, request.dpiY);
  if (!bitmap) return { type: 'analysed', status: 'low-res' };
  const stats: BwStats = bitmap.stats;
  return { type: 'analysed', status: bwRejectReason(stats) ?? 'ok', stats };
}

async function handle(
  request: BwRequest
): Promise<{ response: BwResponse; transfer: (ArrayBuffer | ImageBitmap)[] }> {
  switch (request.type) {
    case 'open':
      return { response: await open(request.bytes), transfer: [] };
    case 'convert':
      return { response: await convert(request), transfer: [] };
    case 'analyse':
      return { response: analyse(request), transfer: [] };
    case 'save': {
      if (!doc) throw new Error('no document open');
      const bytes = await doc.save({
        useObjectStreams: false,
        updateFieldAppearances: false,
      });
      doc = null;
      done.clear();
      const buffer = bytes.buffer as ArrayBuffer;
      return { response: { type: 'saved', bytes: buffer }, transfer: [buffer] };
    }
    case 'close':
      doc = null;
      done.clear();
      return { response: { type: 'closed' }, transfer: [] };
  }
}

self.onmessage = async (e: MessageEvent<BwRequest & { id: number }>) => {
  const { id } = e.data;
  try {
    const { response, transfer } = await handle(e.data);
    self.postMessage({ id, ...response }, { transfer });
  } catch (err) {
    self.postMessage({
      id,
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
