import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import type { QpdfCompressResult } from '@/types';

const mocks = vi.hoisted(() => ({
  compressWithHyper: vi.fn(),
  verifyHyperPassword: vi.fn(),
  showAlert: vi.fn(),
  downloadFile: vi.fn(),
  compressBlackAndWhite: vi.fn(),
  detectScannedPdf: vi.fn(),
}));

const page = vi.hoisted(() => ({ ready: null as (() => void) | null }));

vi.mock('../js/i18n/i18n.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../js/i18n/i18n.js')>()),
  onPageReady: (callback: () => void) => {
    page.ready = callback;
  },
}));

vi.mock('../js/utils/compress.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../js/utils/compress.js')>()),
  compressWithHyper: mocks.compressWithHyper,
  verifyHyperPassword: mocks.verifyHyperPassword,
}));

vi.mock('../js/utils/compress-bw.js', () => ({
  compressBlackAndWhite: mocks.compressBlackAndWhite,
  detectScannedPdf: mocks.detectScannedPdf,
}));

vi.mock('../js/ui.js', () => ({
  showLoader: vi.fn(),
  hideLoader: vi.fn(),
  showAlert: mocks.showAlert,
}));

vi.mock('../js/utils/helpers.js', () => ({
  downloadFile: mocks.downloadFile,
  formatBytes: (bytes: number) => `${bytes} B`,
}));

const PASSWORD = 'secret';
const OPEN_BODY = '%PDF-1.7 open';
const LOCKED_BODY = '%PDF-1.7 locked';

const pageMarkup = `
  <button id="back-to-tools"></button>
  <div id="drop-zone">
    <input type="file" id="file-input" multiple accept="application/pdf" />
  </div>
  <div id="file-display-area"></div>
  <button id="add-more-btn"></button>
  <button id="clear-files-btn"></button>
  ${readFileSync(resolve('src/partials/compress-options.html'), 'utf8')
    .replace('{{targetSize}}', '')
    .replace('{{targetUnit}}', 'mb')}`;

function result(
  overrides: Partial<QpdfCompressResult> = {}
): QpdfCompressResult {
  return {
    data: new Uint8Array([37, 80, 68, 70]),
    originalSize: 100,
    compressedSize: 4,
    signed: false,
    signaturesRemoved: false,
    pdfa: null,
    pdfaOutcome: 'none',
    metTarget: null,
    warnings: [],
    restricted: false,
    restrictionsRemoved: false,
    ...overrides,
  };
}

async function openPage(): Promise<void> {
  const parsed = new DOMParser().parseFromString(pageMarkup, 'text/html');
  document.body.replaceChildren(...Array.from(parsed.body.childNodes));
  vi.resetModules();
  page.ready = null;
  await import('../js/logic/compress-pdf-page');
  if (!page.ready) throw new Error('page did not start');
  page.ready();
}

function pdfFile(name: string, body = OPEN_BODY, type = 'application/pdf') {
  return new File([body], name, { type });
}

function addFiles(...files: File[]) {
  const input = document.getElementById('file-input') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new Event('change'));
}

function cards(): HTMLElement[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>('#file-display-area > div')
  ).filter((card) => card.querySelector('button[aria-label^="Remove "]'));
}

function cardText(name: string): string {
  const card = cards().find(
    (candidate) => candidate.querySelector('.truncate')?.textContent === name
  );
  return card?.textContent ?? '';
}

function passwordInput(label: string): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(
    `input[aria-label="${label}"]`
  );
}

function type(input: HTMLInputElement | null, value: string) {
  if (!input) throw new Error('no password field');
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

function clickCompress() {
  (document.getElementById('process-btn') as HTMLButtonElement).click();
}

function alertTitles(): unknown[] {
  return mocks.showAlert.mock.calls.map(([title]) => title);
}

async function addLockedFile(name: string) {
  addFiles(pdfFile(name, LOCKED_BODY));
  await vi.waitFor(() =>
    expect(passwordInput(`Password for ${name}`)).not.toBeNull()
  );
}

async function unlock(name: string) {
  type(passwordInput(`Password for ${name}`), PASSWORD);
  await vi.waitFor(() => expect(cardText(name)).toContain('Unlocked'));
}

beforeEach(async () => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.verifyHyperPassword.mockImplementation(
    async (pdf: ArrayBuffer, password: string) =>
      !new TextDecoder().decode(pdf).includes('locked') || password === PASSWORD
  );
  mocks.compressWithHyper.mockResolvedValue(result());
  mocks.detectScannedPdf.mockImplementation(async (pdf: ArrayBuffer) =>
    new TextDecoder().decode(pdf).includes('scan')
  );
  mocks.compressBlackAndWhite.mockImplementation(
    async (_pdf: ArrayBuffer, _request: unknown, onProgress) => {
      onProgress({ phase: 'convert', page: 1, pages: 2 });
      onProgress({ phase: 'compress' });
      return result({
        blackAndWhite: { pages: 2, converted: 2, skipped: {} },
      });
    }
  );
  await openPage();
});

describe('Compress PDF page', () => {
  it('asks for a password only on locked PDFs', async () => {
    addFiles(pdfFile('open.pdf'), pdfFile('locked.pdf', LOCKED_BODY));
    await vi.waitFor(() =>
      expect(passwordInput('Password for locked.pdf')).not.toBeNull()
    );
    expect(passwordInput('Password for open.pdf')).toBeNull();
    expect(passwordInput('Password for all locked files')).toBeNull();
    expect(cardText('locked.pdf')).toContain('Password protected');
  });

  it('shows a wrong password, then unlocks with the right one', async () => {
    await addLockedFile('locked.pdf');
    type(passwordInput('Password for locked.pdf'), 'nope');
    await vi.waitFor(() =>
      expect(cardText('locked.pdf')).toContain('Wrong password')
    );
    await unlock('locked.pdf');
  });

  it('will not compress a locked file without its password', async () => {
    await addLockedFile('locked.pdf');
    clickCompress();
    await vi.waitFor(() => expect(alertTitles()).toContain('Password Needed'));
    expect(mocks.compressWithHyper).not.toHaveBeenCalled();
  });

  // Qpdf.ca saves the result automatically once compression succeeds and shows
  // a results view with a "Download again" button.
  const waitForResult = async () => {
    await vi.waitFor(() =>
      expect(document.getElementById('qp-compress-download')).not.toBeNull()
    );
  };

  it('sends the password and says the copy has none', async () => {
    await addLockedFile('locked.pdf');
    await unlock('locked.pdf');
    clickCompress();
    await waitForResult();
    expect(mocks.downloadFile).toHaveBeenCalledTimes(1);
    expect(mocks.downloadFile.mock.calls[0][1]).toBe('locked-compressed.pdf');
    expect(mocks.compressWithHyper).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      expect.objectContaining({ password: PASSWORD }),
      expect.any(Function)
    );
    expect(
      document.getElementById('qp-compress-result')?.textContent
    ).toContain('the compressed copy has no password');
    (
      document.getElementById('qp-compress-download') as HTMLButtonElement
    ).click();
    expect(mocks.downloadFile).toHaveBeenCalledTimes(2); // manual download again
  });

  it('marks the password wrong when the engine rejects it', async () => {
    await addLockedFile('locked.pdf');
    await unlock('locked.pdf');
    const { HyperError } = await import('hyper-compress-wasm');
    mocks.compressWithHyper.mockRejectedValue(
      new HyperError('decrypt_failed', 'wrong or missing password')
    );
    clickCompress();
    await vi.waitFor(() => expect(alertTitles()).toContain('Password Needed'));
    expect(cardText('locked.pdf')).toContain('Wrong password');
    expect(mocks.downloadFile).not.toHaveBeenCalled();
  });

  it('refuses files that are not PDFs', async () => {
    addFiles(pdfFile('notes.pdf', 'just some text'), pdfFile('empty.pdf', ''));
    await vi.waitFor(() => expect(alertTitles()).toContain('Not a PDF'));
    expect(mocks.showAlert.mock.calls[0][1]).toContain('notes.pdf, empty.pdf');
    expect(cards()).toHaveLength(0);
  });

  it('keeps both files in the ZIP when two share a name', async () => {
    addFiles(pdfFile('report.pdf'), pdfFile('report.pdf'));
    await vi.waitFor(() =>
      expect(mocks.verifyHyperPassword).toHaveBeenCalledTimes(2)
    );
    clickCompress();
    await waitForResult();
    expect(mocks.downloadFile).toHaveBeenCalledTimes(1);
    const [zipBlob, zipName] = mocks.downloadFile.mock.calls[0];
    expect(zipName).toBe('compressed-pdfs.zip');
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(await (zipBlob as Blob).arrayBuffer());
    expect(Object.keys(zip.files).sort()).toEqual([
      'report-compressed (1).pdf',
      'report-compressed.pdf',
    ]);
  });

  it('does not download a signed PDF', async () => {
    mocks.compressWithHyper.mockResolvedValue(result({ signed: true }));
    addFiles(pdfFile('signed.pdf'));
    await vi.waitFor(() =>
      expect(mocks.verifyHyperPassword).toHaveBeenCalled()
    );
    clickCompress();
    await vi.waitFor(() =>
      expect(alertTitles()).toContain('Signed PDF Not Changed')
    );
    expect(mocks.downloadFile).not.toHaveBeenCalled();
  });

  it('leaves a PDF with permission restrictions alone and says how to override', async () => {
    mocks.compressWithHyper.mockResolvedValue(result({ restricted: true }));
    addFiles(pdfFile('restricted.pdf'));
    await vi.waitFor(() =>
      expect(mocks.verifyHyperPassword).toHaveBeenCalled()
    );
    clickCompress();
    await vi.waitFor(() =>
      expect(alertTitles()).toContain('Restricted PDF Not Changed')
    );
    const message = String(mocks.showAlert.mock.calls[0][1]);
    expect(message).toContain('restricted.pdf has permission restrictions');
    expect(message).toContain('Override content protection');
    expect(mocks.compressWithHyper).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      expect.objectContaining({ removeRestrictions: false }),
      expect.any(Function)
    );
    expect(mocks.downloadFile).not.toHaveBeenCalled();
  });

  it('removes permission restrictions when content protection is overridden', async () => {
    mocks.compressWithHyper.mockResolvedValue(
      result({ restrictionsRemoved: true })
    );
    addFiles(pdfFile('restricted.pdf'));
    await vi.waitFor(() =>
      expect(mocks.verifyHyperPassword).toHaveBeenCalled()
    );
    const override = document.getElementById(
      'override-protection'
    ) as HTMLInputElement;
    override.checked = true;
    override.dispatchEvent(new Event('change'));
    clickCompress();
    await waitForResult();
    expect(mocks.compressWithHyper).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      expect.objectContaining({ removeRestrictions: true }),
      expect.any(Function)
    );
    expect(
      document.getElementById('qp-compress-result')?.textContent
    ).toContain(
      'permission restrictions (such as no printing or no copying) were removed'
    );
  });

  it('reports restricted and unrestricted files together in a batch', async () => {
    mocks.compressWithHyper
      .mockResolvedValueOnce(result({ restricted: true, compressedSize: 100 }))
      .mockResolvedValueOnce(result());
    addFiles(pdfFile('a.pdf'), pdfFile('b.pdf'));
    await vi.waitFor(() =>
      expect(mocks.verifyHyperPassword).toHaveBeenCalledTimes(2)
    );
    clickCompress();
    await waitForResult();
    expect(
      document.getElementById('qp-compress-result')?.textContent
    ).toContain('1 PDF(s) with permission restrictions');
  });

  const levelSelect = () =>
    document.getElementById('compression-level') as HTMLSelectElement;
  const chooseLevel = (value: string) => {
    levelSelect().value = value;
    levelSelect().dispatchEvent(new Event('change'));
  };
  const lastRequest = () =>
    mocks.compressWithHyper.mock.calls[
      mocks.compressWithHyper.mock.calls.length - 1
    ][1];

  it('says which level produced the result', async () => {
    addFiles(pdfFile('scan.pdf'));
    await vi.waitFor(() =>
      expect(mocks.verifyHyperPassword).toHaveBeenCalled()
    );
    chooseLevel('extreme');
    clickCompress();
    await waitForResult();
    expect(
      document.getElementById('qp-compress-result')?.textContent
    ).toContain('Level: Extreme (Smallest Files)');
    expect(lastRequest().options.maxDpi).toBe(72);
  });

  it('"Make it smaller" re-runs the same locked file with its password, target and grayscale', async () => {
    await addLockedFile('locked.pdf');
    await unlock('locked.pdf');
    (
      document.getElementById('hyper-opt-grayscale') as HTMLInputElement
    ).click();
    (document.getElementById('target-size') as HTMLInputElement).value = '1';
    clickCompress();
    await waitForResult();
    expect(lastRequest().options.maxDpi).toBe(150);
    const smaller = document.getElementById(
      'qp-compress-smaller'
    ) as HTMLButtonElement;
    expect(smaller.textContent).toBe('Make it smaller — High');
    smaller.click();
    smaller.click(); // a double click must not start a second run
    await vi.waitFor(() =>
      expect(
        document.getElementById('qp-compress-result')?.textContent
      ).toContain('Level: High (Smaller Files)')
    );
    expect(mocks.compressWithHyper).toHaveBeenCalledTimes(2);
    const request = lastRequest();
    expect(request.password).toBe(PASSWORD);
    expect(request.targetSizeBytes).toBe(1024 * 1024);
    expect(request.options.grayscale).toBe(true);
    expect(request.options.maxDpi).toBe(100);
    expect(request.options.imageQuality).toBe(35);
    expect(mocks.downloadFile).toHaveBeenCalledTimes(2);
    expect(levelSelect().value).toBe('high');
    expect(
      (document.getElementById('qp-compress-sharper') as HTMLButtonElement)
        .textContent
    ).toBe('Make it sharper — Medium');
  });

  it('"Make it sharper" re-runs every file of a batch', async () => {
    addFiles(pdfFile('a.pdf'), pdfFile('b.pdf'));
    await vi.waitFor(() =>
      expect(mocks.verifyHyperPassword).toHaveBeenCalledTimes(2)
    );
    clickCompress();
    await waitForResult();
    (
      document.getElementById('qp-compress-sharper') as HTMLButtonElement
    ).click();
    await vi.waitFor(() =>
      expect(
        document.getElementById('qp-compress-result')?.textContent
      ).toContain('Level: Low (Best Quality)')
    );
    expect(mocks.compressWithHyper).toHaveBeenCalledTimes(4);
    expect(lastRequest().options.maxDpi).toBe(200);
    expect(mocks.downloadFile.mock.calls[1][1]).toBe('compressed-pdfs.zip');
    expect(document.getElementById('qp-compress-sharper')).toBeNull();
  });

  it('forgets the files after "Compress another file"', async () => {
    addFiles(pdfFile('a.pdf'));
    await vi.waitFor(() =>
      expect(mocks.verifyHyperPassword).toHaveBeenCalled()
    );
    clickCompress();
    await waitForResult();
    (document.getElementById('qp-compress-again') as HTMLButtonElement).click();
    expect(cards()).toHaveLength(0);
    expect(document.getElementById('qp-compress-smaller')).toBeNull();
  });

  it('unlocks every locked file from the shared password field', async () => {
    addFiles(
      pdfFile('a.pdf', LOCKED_BODY),
      pdfFile('b.pdf', LOCKED_BODY),
      pdfFile('c.pdf')
    );
    await vi.waitFor(() =>
      expect(passwordInput('Password for all locked files')).not.toBeNull()
    );
    type(passwordInput('Password for all locked files'), PASSWORD);
    await vi.waitFor(() => {
      expect(cardText('a.pdf')).toContain('Unlocked');
      expect(cardText('b.pdf')).toContain('Unlocked');
    });
    expect(document.getElementById('file-display-area')?.textContent).toContain(
      'Unlocked 2 of 2 files.'
    );
  });

  it('accepts dropped PDFs that have no file type', async () => {
    const drop = new Event('drop');
    Object.defineProperty(drop, 'dataTransfer', {
      value: {
        files: [
          pdfFile('scan.pdf', OPEN_BODY, ''),
          pdfFile('photo.png', 'png', 'image/png'),
        ],
      },
    });
    document.getElementById('drop-zone')?.dispatchEvent(drop);
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    expect(cardText('scan.pdf')).toContain('scan.pdf');
  });

  it('removes the file whose remove button was clicked', async () => {
    addFiles(pdfFile('a.pdf'), pdfFile('b.pdf'));
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    document
      .querySelector<HTMLButtonElement>('button[aria-label="Remove b.pdf"]')
      ?.click();
    expect(cards()).toHaveLength(1);
    expect(cardText('a.pdf')).toContain('a.pdf');
  });
  describe('Scanned document: black and white', () => {
    const SCAN_BODY = '%PDF-1.7 scan';
    const bwInput = () =>
      document.getElementById('bw-scan') as HTMLInputElement;
    const hint = () => document.getElementById('bw-scan-hint') as HTMLElement;
    const resultText = () =>
      document.getElementById('qp-compress-result')?.textContent ?? '';
    const bwRequest = () =>
      mocks.compressBlackAndWhite.mock.calls[
        mocks.compressBlackAndWhite.mock.calls.length - 1
      ][1];

    it('suggests it for a scan, not for other PDFs, and hides once chosen', async () => {
      addFiles(pdfFile('text.pdf'));
      await vi.waitFor(() =>
        expect(mocks.detectScannedPdf).toHaveBeenCalledTimes(1)
      );
      await Promise.resolve();
      expect(hint().hidden).toBe(true);
      addFiles(pdfFile('statement.pdf', SCAN_BODY));
      await vi.waitFor(() => expect(hint().hidden).toBe(false));
      expect(hint().textContent).toContain(
        'This looks like a scanned document'
      );
      bwInput().click();
      expect(hint().hidden).toBe(true);
      bwInput().click();
      expect(hint().hidden).toBe(false);
    });

    it('drops the suggestion when the scan is removed', async () => {
      addFiles(pdfFile('statement.pdf', SCAN_BODY));
      await vi.waitFor(() => expect(hint().hidden).toBe(false));
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Remove statement.pdf"]'
        )
        ?.click();
      await vi.waitFor(() => expect(hint().hidden).toBe(true));
    });

    it('is off by default and compresses normally', async () => {
      addFiles(pdfFile('statement.pdf', SCAN_BODY));
      await vi.waitFor(() =>
        expect(mocks.verifyHyperPassword).toHaveBeenCalled()
      );
      expect(bwInput().checked).toBe(false);
      clickCompress();
      await waitForResult();
      expect(mocks.compressBlackAndWhite).not.toHaveBeenCalled();
      expect(lastRequest().blackAndWhite).toBe(false);
    });

    it('sends the option, reports the pages and keeps it on "Make it smaller"', async () => {
      mocks.compressBlackAndWhite.mockResolvedValueOnce(
        result({
          blackAndWhite: { pages: 3, converted: 2, skipped: { 'not-scan': 1 } },
        })
      );
      addFiles(pdfFile('statement.pdf', SCAN_BODY));
      await vi.waitFor(() =>
        expect(mocks.verifyHyperPassword).toHaveBeenCalled()
      );
      bwInput().click();
      clickCompress();
      await waitForResult();
      expect(mocks.compressWithHyper).not.toHaveBeenCalled();
      expect(bwRequest()).toMatchObject({ blackAndWhite: true });
      expect(resultText()).toContain(
        'Converted 2 of 3 pages to black and white. Left as they were: 1 with text or drawings.'
      );
      bwInput().click(); // the re-run uses the settings of the last run
      (
        document.getElementById('qp-compress-smaller') as HTMLButtonElement
      ).click();
      await vi.waitFor(() =>
        expect(mocks.compressBlackAndWhite).toHaveBeenCalledTimes(2)
      );
      expect(bwRequest()).toMatchObject({ blackAndWhite: true });
      expect(bwInput().checked).toBe(true);
    });

    it('hides the level buttons when every page became black and white', async () => {
      addFiles(pdfFile('statement.pdf', SCAN_BODY));
      await vi.waitFor(() =>
        expect(mocks.verifyHyperPassword).toHaveBeenCalled()
      );
      bwInput().click();
      clickCompress();
      await waitForResult();
      expect(resultText()).toContain(
        'Converted 2 of 2 pages to black and white.'
      );
      expect(document.getElementById('qp-compress-smaller')).toBeNull();
      expect(document.getElementById('qp-compress-sharper')).toBeNull();
    });

    it('sums the pages of a batch', async () => {
      addFiles(pdfFile('a.pdf', SCAN_BODY), pdfFile('b.pdf'));
      await vi.waitFor(() =>
        expect(mocks.verifyHyperPassword).toHaveBeenCalledTimes(2)
      );
      mocks.compressBlackAndWhite
        .mockResolvedValueOnce(
          result({ blackAndWhite: { pages: 2, converted: 2, skipped: {} } })
        )
        .mockResolvedValueOnce(
          result({
            blackAndWhite: {
              pages: 1,
              converted: 0,
              skipped: { 'not-scan': 1 },
            },
          })
        );
      bwInput().click();
      clickCompress();
      await waitForResult();
      expect(mocks.compressBlackAndWhite).toHaveBeenCalledTimes(2);
      expect(resultText()).toContain(
        'Converted 2 of 3 pages to black and white.'
      );
      expect(document.getElementById('qp-compress-smaller')).not.toBeNull();
    });

    it('is cleared by "Compress another file"', async () => {
      addFiles(pdfFile('statement.pdf', SCAN_BODY));
      await vi.waitFor(() =>
        expect(mocks.verifyHyperPassword).toHaveBeenCalled()
      );
      bwInput().click();
      clickCompress();
      await waitForResult();
      (
        document.getElementById('qp-compress-again') as HTMLButtonElement
      ).click();
      expect(bwInput().checked).toBe(false);
    });
  });
});
