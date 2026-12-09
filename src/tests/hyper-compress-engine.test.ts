// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { crc32, deflateSync } from 'zlib';
import { PDFDocument, PDFName, StandardFonts } from 'pdf-lib';
import type { HyperWasmOptions } from 'hyper-compress-wasm';
import type {
  HyperCompressRequest,
  HyperCompressResponse,
  QpdfInstanceExtended,
} from '@/types';

interface WorkerScope {
  onmessage: ((event: { data: HyperCompressRequest }) => Promise<void>) | null;
  postMessage: (message: HyperCompressResponse) => void;
}

const replies: HyperCompressResponse[] = [];
const scope: WorkerScope = {
  onmessage: null,
  postMessage: (message) => {
    replies.push(message);
  },
};
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
vi.stubGlobal('self', scope);
await import('../js/utils/hyper-compress.worker');

const USER_PASSWORD = 'user-pass';
const OWNER_PASSWORD = 'owner-pass';
const QPDF_WASM = resolve(
  'node_modules/@neslinesli93/qpdf-wasm/dist/qpdf.wasm'
);

let nextId = 0;

async function ask(
  request: HyperCompressRequest
): Promise<HyperCompressResponse> {
  if (!scope.onmessage) throw new Error('the worker did not start');
  // pdf.js (used below to check outputs are readable) replaces globalThis.self
  // when it sets up its in-process worker; stand in for the worker scope again.
  vi.stubGlobal('self', scope);
  await scope.onmessage({ data: request });
  const reply = replies.find(
    (message) => message.id === request.id && message.type !== 'progress'
  );
  if (!reply) throw new Error(`no reply to request ${request.id}`);
  return reply;
}

async function verify(pdf: Uint8Array, password: string): Promise<boolean> {
  const reply = await ask({
    id: ++nextId,
    type: 'verify',
    bytes: new Uint8Array(pdf).buffer,
    password,
  });
  if (reply.type !== 'verified') throw new Error(`unexpected ${reply.type}`);
  return reply.valid;
}

function compress(
  pdf: Uint8Array,
  options: HyperWasmOptions = {},
  removeRestrictions?: boolean
): Promise<HyperCompressResponse> {
  return ask({
    id: ++nextId,
    type: 'compress',
    bytes: new Uint8Array(pdf).buffer,
    options,
    removeRestrictions,
  });
}

async function qpdf(input: Uint8Array, args: string[]): Promise<Uint8Array> {
  const { default: createModule } = await import('@neslinesli93/qpdf-wasm');
  const options = {
    locateFile: () => QPDF_WASM,
    wasmBinary: readFileSync(QPDF_WASM),
    print: () => {},
    printErr: () => {},
  };
  const instance = (await createModule(
    options
  )) as unknown as QpdfInstanceExtended;
  instance.FS.writeFile('/in.pdf', input);
  instance.callMain(['/in.pdf', ...args, '/out.pdf']);
  return instance.FS.readFile('/out.pdf');
}

async function textPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const label of ['First page', 'Second page']) {
    doc.addPage().drawText(label, { x: 50, y: 700, font, size: 24 });
  }
  return doc.save({ useObjectStreams: false });
}

function lock(pdf: Uint8Array, userPassword = USER_PASSWORD) {
  return qpdf(pdf, ['--encrypt', userPassword, OWNER_PASSWORD, '256', '--']);
}

function shiftEveryOffset(pdf: Uint8Array): Uint8Array {
  const headerEnd = pdf.indexOf(0x0a) + 1;
  const junk = new TextEncoder().encode('%junk\n');
  const out = new Uint8Array(pdf.length + junk.length);
  out.set(pdf.subarray(0, headerEnd));
  out.set(junk, headerEnd);
  out.set(pdf.subarray(headerEnd), headerEnd + junk.length);
  return out;
}

async function signedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.addPage();
  const signature = doc.context.register(
    doc.context.obj({ Type: 'Sig', Filter: 'Adobe.PPKLite' })
  );
  doc.catalog.set(PDFName.of('Perms'), doc.context.obj({ DocMDP: signature }));
  return doc.save();
}

/** A grey PNG of smooth shading plus noise: compresses like a scan. */
function scanLikePng(width: number, height: number): Uint8Array {
  let seed = 7;
  const noise = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed >> 16) % 48;
  };
  const rows = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width + 1);
    for (let x = 0; x < width; x++) {
      const ink = (x >> 4) % 6 === 0 || (y >> 3) % 5 === 0 ? 120 : 0;
      rows[row + 1 + x] = 230 - ink - noise() + ((x + y) >> 6);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Two letter-size pages, each one full-page 200 dpi grey image. */
async function scannedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const image = await doc.embedPng(scanLikePng(1700, 2200));
  for (let i = 0; i < 2; i++) {
    doc
      .addPage([612, 792])
      .drawImage(image, { x: 0, y: 0, width: 612, height: 792 });
  }
  return doc.save();
}

/**
 * The text pdf.js extracts from each page. Catches output that loads (page
 * count, no /Encrypt) but whose content streams cannot be decoded.
 */
async function pageTexts(pdf: Uint8Array): Promise<string[]> {
  const doc = await pdfjs.getDocument({ data: pdf.slice(), verbosity: 0 })
    .promise;
  const texts: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    texts.push(
      content.items.map((item) => ('str' in item ? item.str : '')).join('')
    );
  }
  await doc.destroy();
  return texts;
}

const TEXT_PAGES = ['First page', 'Second page'];

/** Owner-password-only encryptions (empty user password) qpdf can write. */
const OWNER_ONLY_ENCRYPTIONS: [string, string[]][] = [
  [
    'RC4-40',
    ['--allow-weak-crypto', '--encrypt', '', OWNER_PASSWORD, '40', '--'],
  ],
  [
    'RC4-128',
    [
      '--allow-weak-crypto',
      '--encrypt',
      '',
      OWNER_PASSWORD,
      '128',
      '--use-aes=n',
      '--',
    ],
  ],
  ['AES-128', ['--encrypt', '', OWNER_PASSWORD, '128', '--use-aes=y', '--']],
  ['AES-256', ['--encrypt', '', OWNER_PASSWORD, '256', '--']],
];

function hasEncryptDictionary(pdf: Uint8Array): boolean {
  return new TextDecoder('latin1').decode(pdf).includes('/Encrypt');
}

describe('Hyper compress worker', { timeout: 60_000 }, () => {
  it('opens an unencrypted PDF without a password', async () => {
    expect(await verify(await textPdf(), '')).toBe(true);
  });

  it('accepts only the user or owner password of a locked PDF', async () => {
    const locked = await lock(await textPdf());
    expect(await verify(locked, '')).toBe(false);
    expect(await verify(locked, 'not-it')).toBe(false);
    expect(await verify(locked, USER_PASSWORD)).toBe(true);
    expect(await verify(locked, OWNER_PASSWORD)).toBe(true);
  });

  it('turns a locked PDF into an unlocked, readable copy', async () => {
    const reply = await compress(await lock(await textPdf()), {
      preset: 'medium',
      password: USER_PASSWORD,
    });
    if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
    expect(hasEncryptDictionary(reply.result.data)).toBe(false);
    const output = await PDFDocument.load(reply.result.data);
    expect(output.getPageCount()).toBe(2);
    expect(await pageTexts(reply.result.data)).toEqual(TEXT_PAGES);
  });

  it('refuses a locked PDF without its password', async () => {
    const reply = await compress(await lock(await textPdf()), {
      preset: 'medium',
    });
    expect(reply).toMatchObject({ type: 'error', code: 'decrypt_failed' });
  });

  it('refuses a locked PDF with the wrong password', async () => {
    const reply = await compress(await lock(await textPdf()), {
      preset: 'medium',
      password: 'not-it',
    });
    expect(reply).toMatchObject({ type: 'error', code: 'decrypt_failed' });
  });

  it('unlocks older encryption whose password has non-ASCII characters', async () => {
    const password = 'pässwört';
    const encryptions = [
      ['--encrypt', password, OWNER_PASSWORD, '128', '--use-aes=y', '--'],
      [
        '--allow-weak-crypto',
        '--encrypt',
        password,
        OWNER_PASSWORD,
        '40',
        '--',
      ],
    ];
    for (const args of encryptions) {
      const locked = await qpdf(await textPdf(), args);
      expect(await verify(locked, password)).toBe(true);
      expect(await verify(locked, 'passwort')).toBe(false);
      const reply = await compress(locked, { preset: 'medium', password });
      if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
      expect(hasEncryptDictionary(reply.result.data)).toBe(false);
    }
  });

  it('repairs and unlocks a damaged locked PDF', async () => {
    const damaged = shiftEveryOffset(await lock(await textPdf()));
    expect(await verify(damaged, USER_PASSWORD)).toBe(true);
    const reply = await compress(damaged, {
      preset: 'medium',
      password: USER_PASSWORD,
    });
    if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
    const output = await PDFDocument.load(reply.result.data);
    expect(output.getPageCount()).toBe(2);
  });

  it('keeps owner-only protection on a PDF that opens without a password', async () => {
    const ownerOnly = await lock(await textPdf(), '');
    expect(await verify(ownerOnly, '')).toBe(true);
    const reply = await compress(ownerOnly, { preset: 'medium' });
    if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
    expect(hasEncryptDictionary(reply.result.data)).toBe(true);
    expect(await verify(reply.result.data, '')).toBe(true);
    // Engine 1.2 would decrypt it; the worker hands back the original.
    expect(Array.from(reply.result.data)).toEqual(Array.from(ownerOnly));
    expect(reply.result.warnings.join('\n')).toMatch(/owner-password/);
    expect(reply.restricted).toBe(true);
    expect(reply.restrictionsRemoved).toBe(false);
  });

  it('removes owner-only protection, with readable output, when content protection is overridden', async () => {
    const text = await textPdf();
    for (const [name, args] of OWNER_ONLY_ENCRYPTIONS) {
      const ownerOnly = await qpdf(text, args);
      expect(await verify(ownerOnly, ''), name).toBe(true);
      const reply = await compress(ownerOnly, { preset: 'medium' }, true);
      if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
      expect(reply.restricted, name).toBe(false);
      expect(reply.restrictionsRemoved, name).toBe(true);
      expect(hasEncryptDictionary(reply.result.data), name).toBe(false);
      // Engine 1.2.2 given no password wrote undecodable streams here.
      expect(await pageTexts(reply.result.data), name).toEqual(TEXT_PAGES);
    }
  });

  it('searches for a target on an owner-only PDF with readable output', async () => {
    const ownerOnly = await lock(await scannedPdf(), '');
    const first = await compress(ownerOnly, { preset: 'medium' }, true);
    if (first.type !== 'result') throw new Error(`unexpected ${first.type}`);
    const target = Math.floor(first.result.compressedSize * 0.4);
    const reply = await compress(
      ownerOnly,
      { preset: 'medium', targetSizeBytes: target },
      true
    );
    if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
    expect(reply.result.metTarget).toBe(true);
    expect(reply.restrictionsRemoved).toBe(true);
    const doc = await pdfjs.getDocument({
      data: reply.result.data.slice(),
      verbosity: 0,
    }).promise;
    const ops = await (await doc.getPage(1)).getOperatorList();
    expect(ops.fnArray.length).toBeGreaterThan(0);
    await doc.destroy();
  });

  it('does not flag an unrestricted PDF', async () => {
    const reply = await compress(await textPdf(), { preset: 'medium' });
    if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
    expect(reply.restricted).toBe(false);
    expect(reply.restrictionsRemoved).toBe(false);
  });

  it('returns a signed PDF unchanged', async () => {
    const signed = await signedPdf();
    const reply = await compress(signed, { preset: 'high' });
    if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
    expect(reply.result.signed).toBe(true);
    expect(Array.from(reply.result.data)).toEqual(Array.from(signed));
  });

  it('returns a valid PDF when the target size cannot be reached', async () => {
    const reply = await compress(await textPdf(), {
      preset: 'medium',
      targetSizeBytes: 100,
    });
    if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
    expect(reply.result.metTarget).toBe(false);
    const output = await PDFDocument.load(reply.result.data);
    expect(output.getPageCount()).toBe(2);
  });

  it('searches for a target size with plain runs and reports progress', async () => {
    const scan = await scannedPdf();
    const first = await compress(scan, { preset: 'medium' });
    if (first.type !== 'result') throw new Error(`unexpected ${first.type}`);
    const target = Math.floor(first.result.compressedSize * 0.4);
    const from = replies.length;
    const reply = await compress(scan, {
      preset: 'medium',
      targetSizeBytes: target,
    });
    if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
    expect(reply.result.metTarget).toBe(true);
    expect(reply.result.compressedSize).toBeLessThanOrEqual(target);
    expect(reply.result.warnings).toEqual([]);
    const output = await PDFDocument.load(reply.result.data);
    expect(output.getPageCount()).toBe(2);
    const progress = replies
      .slice(from)
      .filter(
        (message) => message.id === reply.id && message.type === 'progress'
      );
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.length).toBeLessThan(6);
  });

  it('keeps one run when the requested settings already fit the target', async () => {
    const scan = await scannedPdf();
    const from = replies.length;
    const reply = await compress(scan, {
      preset: 'medium',
      targetSizeBytes: scan.length,
    });
    if (reply.type !== 'result') throw new Error(`unexpected ${reply.type}`);
    expect(reply.result.metTarget).toBe(true);
    expect(replies.slice(from).filter((m) => m.type === 'progress')).toEqual(
      []
    );
  });
});
