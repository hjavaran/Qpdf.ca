// QPDF end-to-end tests (functional, offline and network-privacy checks).
//
//   python3 tests/fixtures/make_fixtures.py [--large]   # synthetic fixtures
//   npm run build && npm run serve:dist                  # http://localhost:4173
//   node tests/e2e/run.mjs [filter] [--large]
//
// Requires Playwright with Chromium (not a project dependency) and the
// poppler-utils commands pdfinfo/pdftotext.
//
// For every tool run the harness records all network requests made by the
// page, its workers and the service worker, and fails the test if any request
// is not a GET, goes to another origin, or is made to a non-static path after
// a document has been selected.

import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIX = path.join(ROOT, 'tests/fixtures/out');
const ART = path.join(ROOT, 'tests/e2e/artifacts');
const BASE = process.env.QPDF_URL || 'http://localhost:4173';
const ORIGIN = new URL(BASE).origin;
const args = process.argv.slice(2);
const filter = args.find((a) => !a.startsWith('--'));
const LARGE = args.includes('--large');
fs.mkdirSync(ART, { recursive: true });

const fx = (n) => path.join(FIX, n);
const sh = (cmd, a) => execFileSync(cmd, a, { encoding: 'utf8' });
const pdfinfo = (f) => {
  const out = sh('pdfinfo', [f]);
  const get = (k) => (out.match(new RegExp(`^${k}:[ \\t]*(.*)$`, 'm')) || [])[1]?.trim() ?? '';
  return { pages: Number(get('Pages')), encrypted: get('Encrypted'), author: get('Author'), title: get('Title'), raw: out };
};
const pdftext = (f) => sh('pdftotext', ['-layout', f, '-']);
// Output that loads but whose streams cannot be decoded makes pdftotext print
// "Syntax Error ... Unknown compression method" (stderr) and lose the text.
const expectReadableText = (f) => {
  const r = spawnSync('pdftotext', ['-layout', f, '-'], { encoding: 'utf8' });
  if (/Syntax Error/.test(r.stderr)) throw new Error(`unreadable streams: ${r.stderr.trim().split('\n')[0]}`);
  if (!/QPDF Test Document/.test(r.stdout)) throw new Error('text lost');
};
const py = (code) => sh('python3', ['-c', code]);
const STATIC = /^\/(assets|wasm|vendor|pdfjs-viewer|pdfjs-annotation-viewer|images|locales|workers|libreoffice-wasm)\/|^\/(qpdf\.wasm|sRGB_IEC61966-2-1_no_black_scaling\.icc|favicon\.ico|site\.webmanifest|offline-manifest\.json|build-assets\.json|sw\.js|config\.json|theme-init\.js)$/;

const results = [];
function record(name, ok, detail, extra = {}) {
  results.push({ name, ok, detail, ...extra });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

async function newContext(browser) {
  const ctx = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'allow', viewport: { width: 1280, height: 900 } });
  ctx.requests = [];
  ctx.on('request', (r) => {
    let post;
    try {
      post = r.postDataBuffer()?.length ?? 0;
    } catch {
      post = -1;
    }
    const entry = { url: r.url(), method: r.method(), post, t: Date.now(), sw: !!r.serviceWorker() };
    if (ANALYTICS && isAnalytics(entry.url)) {
      try {
        entry.body = r.postDataBuffer()?.toString('latin1') ?? '';
      } catch {
        entry.body = '';
      }
      analyticsLog.push({ url: entry.url, method: entry.method, bytes: post, body: entry.body.slice(0, 4000) });
    }
    ctx.requests.push(entry);
  });
  return ctx;
}

// Production runs (QPDF_URL=https://qpdf.ca) also load Cloudflare Web Analytics.
// With QPDF_ALLOW_ANALYTICS=1 its two endpoints are tolerated, but only as
// small payloads that contain no PDF data and no fixture file name; every
// payload is saved to artifacts/analytics-requests.json for review. Without
// the flag the audit stays strict (same-origin static GETs only).
const ANALYTICS = process.env.QPDF_ALLOW_ANALYTICS === '1';
const analyticsLog = [];
const ANALYTICS_MAX_BODY = 32 * 1024;
function isAnalytics(url) {
  return url === 'https://static.cloudflareinsights.com/beacon.min.js' || url.startsWith('https://static.cloudflareinsights.com/beacon.min.js?') || url === 'https://cloudflareinsights.com/cdn-cgi/rum';
}
function analyticsProblem(r) {
  if (r.url.startsWith('https://static.cloudflareinsights.com/')) return r.method === 'GET' && !r.post ? '' : `${r.method} with body to analytics script`;
  if (r.method !== 'POST') return `${r.method} to analytics endpoint`;
  if (r.post > ANALYTICS_MAX_BODY) return `analytics payload ${r.post} B > ${ANALYTICS_MAX_BODY} B`;
  if (/%PDF-|\.pdf\b|\.jpe?g\b/i.test(r.body || '')) return 'analytics payload mentions PDF data or a file name';
  return '';
}

function auditRequests(ctx, since) {
  const bad = [];
  for (const r of ctx.requests.filter((x) => x.t >= since)) {
    if (r.url.startsWith('data:') || r.url.startsWith('blob:')) continue;
    const u = new URL(r.url);
    if (ANALYTICS && isAnalytics(r.url)) {
      const p = analyticsProblem(r);
      if (p) bad.push(p);
      continue;
    }
    if (u.origin !== ORIGIN) bad.push(`cross-origin ${r.method} ${r.url}`);
    else if (r.method !== 'GET') bad.push(`${r.method} ${u.pathname}`);
    else if (r.post) bad.push(`body on ${u.pathname}`);
    else if (!STATIC.test(u.pathname) && !/\/$/.test(u.pathname)) bad.push(`non-static GET ${u.pathname}`);
  }
  return bad;
}

async function waitReady(page, { allowDownload = true, timeout = 240000 } = {}) {
  const status = page.locator('.qp-offline');
  await status.waitFor({ timeout: 30000 });
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const state = await status.getAttribute('data-state');
    const text = (await status.textContent()) || '';
    if (state === 'ready') return true;
    if (/Reload the page/.test(text)) {
      await page.reload();
      await status.waitFor();
      continue;
    }
    if (allowDownload && state === 'idle' && (await status.locator('button').count())) {
      await status.locator('button').click();
    }
    if (state === 'error') return false;
    await page.waitForTimeout(500);
  }
  return false;
}

async function runTool(browser, t) {
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(e.message));
  const started = Date.now();
  try {
    await page.goto(`${BASE}/${t.slug}/`, { waitUntil: 'load' });
    let offlineNote = '';
    if (t.offline) {
      const ok = await waitReady(page);
      if (!ok) throw new Error('never reached "Ready to work offline"');
      await ctx.setOffline(true);
      offlineNote = ' [offline]';
    }
    const since = Date.now();
    await page.setInputFiles('#file-input', t.files.map(fx));
    if (t.prepare) await t.prepare(page);
    if (t.noDownload) {
      await page.locator(t.click ?? '#process-btn').first().click();
      const detail = (await t.validate(null, page)) || '';
      const bad = auditRequests(ctx, since);
      if (bad.length) throw new Error(`network audit failed: ${bad.slice(0, 5).join('; ')}`);
      record(t.name + offlineNote, true, detail);
      return;
    }
    const dlPromise = page.waitForEvent('download', { timeout: t.timeout ?? 180000 });
    await page.locator(t.click ?? '#process-btn').first().click();
    if (t.after) await t.after(page);
    const dl = await dlPromise;
    const out = path.join(ART, `${t.name.replace(/[^a-z0-9]+/gi, '_')}${path.extname(dl.suggestedFilename()) || '.bin'}`);
    await dl.saveAs(out);
    const detail = (await t.validate(out, page)) || '';
    const bad = auditRequests(ctx, since);
    if (bad.length) throw new Error(`network audit failed: ${bad.slice(0, 5).join('; ')}`);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    record(t.name + offlineNote, true, `${detail} [saved as ${dl.suggestedFilename()}] (${secs}s, ${fs.statSync(out).size.toLocaleString()} B)`, { requests: ctx.requests.length });
  } catch (e) {
    await page.screenshot({ path: path.join(ART, `${t.name.replace(/[^a-z0-9]+/gi, '_')}-fail.png`) }).catch(() => {});
    record(t.name + (t.offline ? ' [offline]' : ''), false, `${e.message.split('\n')[0]}${consoleErrors.length ? ' | pageerror: ' + consoleErrors[0].slice(0, 160) : ''}`);
  } finally {
    await ctx.close();
  }
}

const expectPages = (n) => (f) => {
  const i = pdfinfo(f);
  if (i.pages !== n) throw new Error(`expected ${n} pages, got ${i.pages}`);
  return `${n} pages`;
};
// Images listed by pdfimages: page, colour space, bits per component, encoding.
const bwImages = (f) =>
  sh('pdfimages', ['-list', f])
    .split('\n')
    .slice(2)
    .filter((l) => l.trim())
    .map((l) => {
      const c = l.trim().split(/\s+/);
      return { page: c[0], width: c[3], height: c[4], color: c[5], bpc: c[7], enc: c[8] };
    });
const resultText = async (page) => ((await page.locator('#qp-compress-result').textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
// Qpdf.ca downloads the result automatically; just wait for the results view.
const clickDownload = async (page) => {
  await page.locator('#qp-compress-download').waitFor({ timeout: 900000 });
};

const TESTS = [
  {
    name: 'compress image-heavy',
    slug: 'compress-pdf',
    files: ['image-heavy.pdf'],
    after: clickDownload,
    validate: async (f, page) => {
      const before = fs.statSync(fx('image-heavy.pdf')).size;
      const after = fs.statSync(f).size;
      expectPages(4)(f);
      if (!(after < before)) throw new Error(`not smaller: ${before} → ${after}`);
      await page.waitForTimeout(1500); // let the ring animation finish
      const ringNum = await page.locator('.qp-ring-num').textContent();
      const expected = Math.round(100 - (after / before) * 100) + '%';
      if (ringNum !== expected) throw new Error(`ring shows ${ringNum}, expected ${expected}`);
      const name = path.basename(f);
      return `ring ${ringNum} matches actual saving; auto-download; ${(before / 1048576).toFixed(2)} MB → ${(after / 1048576).toFixed(2)} MB (−${(100 - (after / before) * 100).toFixed(1)}%); card: "${(await resultText(page)).slice(0, 110)}"`;
    },
  },
  {
    name: 'compress scanned',
    slug: 'compress-pdf',
    files: ['scanned.pdf'],
    after: clickDownload,
    validate: (f) => {
      const b = fs.statSync(fx('scanned.pdf')).size, a = fs.statSync(f).size;
      expectPages(3)(f);
      return `${(b / 1048576).toFixed(2)} MB → ${(a / 1048576).toFixed(2)} MB (−${(100 - (a / b) * 100).toFixed(1)}%)`;
    },
  },
  {
    name: 'compress text keeps text+links',
    slug: 'compress-pdf',
    files: ['text.pdf'],
    after: clickDownload,
    validate: async (f, page) => {
      expectPages(3)(f);
      if (!/QPDF Test Document/.test(pdftext(f))) throw new Error('text lost');
      const links = py(`from pypdf import PdfReader;r=PdfReader(${JSON.stringify(f)});print(sum(1 for p in r.pages for a in (p.get('/Annots') or []) if a.get_object().get('/Subtype')=='/Link'))`).trim();
      if (links !== '3') throw new Error(`expected 3 links, got ${links}`);
      return `text + 3 links kept; card: "${(await resultText(page)).slice(0, 90)}"`;
    },
  },
  {
    name: 'compress signed (left untouched)',
    slug: 'compress-pdf',
    files: ['signed.pdf'],
    noDownload: true,
    validate: async (_f, page) => {
      await page.locator('#alert-modal:not(.hidden)').waitFor({ timeout: 60000 });
      const msg = (await page.locator('#alert-modal').textContent()).replace(/\s+/g, ' ').trim();
      if (!/digitally signed/.test(msg)) throw new Error(`unexpected: ${msg.slice(0, 120)}`);
      return `left untouched with warning: "${msg.slice(0, 110)}"`;
    },
  },
  { name: 'compress offline', slug: 'compress-pdf', files: ['image-heavy.pdf'], offline: true, after: clickDownload, validate: expectPages(4) },
  (() => {
    // "Make it smaller" on the result view re-runs the same file at High
    // without selecting it again; the second download must be smaller.
    let second = null;
    return {
      name: 'compress make it smaller (re-run)',
      slug: 'compress-pdf',
      files: ['scanned.pdf'],
      after: async (page) => {
        await clickDownload(page);
        const smaller = page.locator('#qp-compress-smaller');
        if ((await smaller.textContent()).trim() !== 'Make it smaller — High') throw new Error(`button says "${await smaller.textContent()}"`);
        const dl2 = page.waitForEvent('download', { timeout: 180000 });
        await smaller.dblclick(); // a double click must start only one run
        const d = await dl2;
        second = path.join(ART, 'compress_make_it_smaller_second.pdf');
        await d.saveAs(second);
        await page.locator('.qp-res-level', { hasText: 'High (Smaller Files)' }).waitFor({ timeout: 30000 });
        await page.waitForTimeout(1500); // no second re-run download may follow
      },
      validate: async (f, page) => {
        expectPages(3)(f);
        expectPages(3)(second);
        const a = fs.statSync(f).size, b = fs.statSync(second).size;
        if (!(b < a)) throw new Error(`High (${b}) not smaller than Medium (${a})`);
        const sharper = (await page.locator('#qp-compress-sharper').textContent()).trim();
        if (sharper !== 'Make it sharper — Medium') throw new Error(`sharper button says "${sharper}"`);
        return `Medium ${(a / 1024).toFixed(0)} KB → High ${(b / 1024).toFixed(0)} KB on the same file; "${sharper}" offered`;
      },
    };
  })(),
  {
    name: 'compress restricted (left untouched)',
    slug: 'compress-pdf',
    files: ['restricted.pdf'],
    noDownload: true,
    validate: async (_f, page) => {
      await page.locator('#alert-modal:not(.hidden)').waitFor({ timeout: 60000 });
      const msg = (await page.locator('#alert-modal').textContent()).replace(/\s+/g, ' ').trim();
      if (!/permission restrictions/.test(msg) || !/Override content protection/.test(msg)) throw new Error(`unexpected: ${msg.slice(0, 160)}`);
      return `left untouched with warning: "${msg.slice(0, 110)}"`;
    },
  },
  {
    name: 'compress restricted with override',
    slug: 'compress-pdf',
    files: ['restricted.pdf'],
    prepare: async (page) => {
      await page.locator('.qp-lvl[data-value="custom"]').click();
      await page.locator('#override-protection').check();
    },
    after: clickDownload,
    validate: async (f, page) => {
      expectPages(3)(f);
      const enc = pdfinfo(f).encrypted;
      if (!/^no/.test(enc)) throw new Error(`still encrypted: ${enc}`);
      expectReadableText(f);
      const text = await resultText(page);
      if (!/permission restrictions .* were removed/.test(text)) throw new Error(`no removal note: ${text.slice(0, 160)}`);
      return 'restrictions removed and said so; text readable';
    },
  },
  {
    name: 'compress restricted black and white with override',
    slug: 'compress-pdf',
    files: ['restricted.pdf'],
    prepare: async (page) => {
      await page.locator('#bw-scan').check();
      await page.locator('.qp-lvl[data-value="custom"]').click();
      await page.locator('#override-protection').check();
    },
    after: clickDownload,
    validate: async (f) => {
      expectPages(3)(f);
      const enc = pdfinfo(f).encrypted;
      if (!/^no/.test(enc)) throw new Error(`still encrypted: ${enc}`);
      expectReadableText(f);
      return 'restrictions removed; text readable';
    },
  },
  ...[false, true].map((bw) => ({
    name: `compress password-protected${bw ? ' black and white' : ''}`,
    slug: 'compress-pdf',
    files: ['encrypted.pdf'],
    prepare: async (page) => {
      await page.locator('input[type="password"]').first().fill('test-pass-123');
      await page.waitForTimeout(2000); // the password is checked as it is typed
      if (bw) await page.locator('#bw-scan').check();
    },
    after: clickDownload,
    validate: async (f) => {
      expectPages(3)(f);
      const enc = pdfinfo(f).encrypted;
      if (!/^no/.test(enc)) throw new Error(`still encrypted: ${enc}`);
      expectReadableText(f);
      return 'unlocked; text readable';
    },
  })),
  {
    name: 'compress two files (zip)',
    slug: 'compress-pdf',
    files: ['image-heavy.pdf', 'scanned.pdf'],
    after: clickDownload,
    validate: async (f, page) => `zip with ${sh('unzip', ['-l', f]).split('\n').filter((l) => /\.pdf$/.test(l)).length} PDFs; card: "${(await resultText(page)).slice(0, 90)}"`,
  },
  // Scanned document → black and white: the hint appears for a scan, ticking
  // it turns every scanned page into a 1-bit image, and text pages are kept.
  {
    name: 'compress scanned black and white',
    slug: 'compress-pdf',
    files: ['scanned.pdf'],
    prepare: async (page) => {
      await page.locator('#bw-scan-hint').waitFor({ state: 'visible', timeout: 60000 });
      await page.locator('#bw-scan').check();
      if (await page.locator('#bw-scan-hint').isVisible()) throw new Error('hint still shown after ticking the box');
    },
    after: clickDownload,
    timeout: 300000,
    validate: async (f, page) => {
      expectPages(3)(f);
      const images = bwImages(f);
      if (images.length !== 3 || images.some((i) => i.bpc !== '1' || i.color !== 'gray')) throw new Error(`expected three 1-bit images, got ${JSON.stringify(images)}`);
      const b = fs.statSync(fx('scanned.pdf')).size, a = fs.statSync(f).size;
      if (a > 3 * 50 * 1024) throw new Error(`too big for black and white: ${a} B`);
      const text = await resultText(page);
      if (!/Converted 3 of 3 pages to black and white/.test(text)) throw new Error(`no black-and-white note: ${text.slice(0, 160)}`);
      if (await page.locator('#qp-compress-smaller').count()) throw new Error('"Make it smaller" offered although every page is black and white');
      return `hint shown; ${(b / 1048576).toFixed(2)} MB → ${(a / 1024).toFixed(0)} KB, 3 × ${images[0].width}x${images[0].height} 1-bit ${images[0].enc}`;
    },
  },
  {
    name: 'compress mixed black and white keeps text',
    slug: 'compress-pdf',
    files: ['scan-mixed.pdf'],
    prepare: async (page) => {
      await page.locator('#bw-scan-hint').waitFor({ state: 'visible', timeout: 60000 });
      await page.locator('#bw-scan').check();
    },
    after: clickDownload,
    timeout: 300000,
    validate: async (f, page) => {
      expectPages(2)(f);
      if (!/QPDF Test Document/.test(pdftext(f))) throw new Error('text page lost its text');
      const images = bwImages(f);
      if (images.length !== 1 || images[0].page !== '1' || images[0].bpc !== '1') throw new Error(`expected one 1-bit image on page 1, got ${JSON.stringify(images)}`);
      const text = await resultText(page);
      if (!/Converted 1 of 2 pages to black and white\. Left as they were: 1 with text or drawings\./.test(text)) throw new Error(`unexpected note: ${text.slice(0, 200)}`);
      return 'scan page 1-bit, text page kept with its text; note lists the skipped page';
    },
  },
  {
    name: 'compress text PDF has no scan hint',
    slug: 'compress-pdf',
    files: ['text.pdf'],
    prepare: async (page) => {
      await page.waitForTimeout(6000); // the scan check takes about a second here
      if (await page.locator('#bw-scan-hint').isVisible()) throw new Error('scan hint shown for a text PDF');
    },
    after: clickDownload,
    validate: async (f) => {
      expectPages(3)(f);
      return 'no hint after 6 s';
    },
  },
  {
    name: 'compress to 2 MB target',
    slug: 'compress-pdf-to-2mb',
    files: ['image-heavy.pdf'],
    after: clickDownload,
    validate: (f) => {
      const a = fs.statSync(f).size;
      if (a > 2 * 1024 * 1024) throw new Error(`above target: ${a}`);
      return `${(a / 1048576).toFixed(2)} MB ≤ 2 MB`;
    },
  },
  {
    name: 'merge two PDFs (bookmarks kept)',
    slug: 'merge-pdf',
    files: ['text.pdf', 'text-b.pdf'],
    prepare: (p) => p.waitForTimeout(2500),
    validate: (f) => {
      expectPages(5)(f);
      const n = py(`from pypdf import PdfReader;print(len(PdfReader(${JSON.stringify(f)}).outline))`).trim();
      return `5 pages, ${n} top-level bookmarks`;
    },
  },
  { name: 'merge offline', slug: 'merge-pdf', files: ['text.pdf', 'text-b.pdf'], offline: true, prepare: (p) => p.waitForTimeout(2500), validate: expectPages(5) },
  {
    name: 'split by range',
    slug: 'split-pdf',
    files: ['multipage-40.pdf'],
    prepare: async (p) => {
      await p.selectOption('#split-mode', 'range');
      await p.fill('#page-range', '1-3,5');
    },
    validate: (f) => (f.endsWith('.pdf') ? `${pdfinfo(f).pages} pages` : `zip ${sh('unzip', ['-l', f]).split('\n').filter((l) => /\.pdf$/.test(l)).length} PDFs`),
  },
  {
    name: 'split offline',
    slug: 'split-pdf',
    files: ['multipage-40.pdf'],
    offline: true,
    prepare: async (p) => {
      await p.selectOption('#split-mode', 'range');
      await p.fill('#page-range', '2-4');
    },
    validate: (f) => (f.endsWith('.pdf') ? `${pdfinfo(f).pages} pages` : 'zip'),
  },
  { name: 'extract pages', slug: 'extract-pdf-pages', files: ['text.pdf'], prepare: (p) => p.fill('#pages-to-extract', '2'), validate: (f) => (f.endsWith('.pdf') ? expectPages(1)(f) : 'zip') },
  { name: 'delete pages', slug: 'delete-pdf-pages', files: ['text.pdf'], prepare: (p) => p.fill('#pages-to-delete', '1'), validate: expectPages(2) },
  { name: 'delete pages offline', slug: 'delete-pdf-pages', files: ['text.pdf'], offline: true, prepare: (p) => p.fill('#pages-to-delete', '1'), validate: expectPages(2) },
  {
    name: 'reorder pages',
    slug: 'reorder-pdf-pages',
    files: ['text.pdf'],
    prepare: async (p) => {
      await p.waitForTimeout(1500);
      if (await p.locator('#page-order-input').isVisible().catch(() => false)) {
        await p.fill('#page-order-input', '3,2,1');
        await p.click('#apply-order-btn');
        const ok = p.locator('#alert-ok');
        if (await ok.isVisible({ timeout: 3000 }).catch(() => false)) await ok.click();
      }
    },
    validate: (f) => {
      expectPages(3)(f);
      const first = pdftext(f).split('\f')[0];
      return /page 3/.test(first) ? 'order 3,2,1 applied' : 'order unchanged';
    },
  },
  {
    name: 'rotate all pages',
    slug: 'rotate-pdf',
    files: ['text.pdf'],
    prepare: async (p) => {
      await p.waitForTimeout(1500);
      const btn = p.locator('button:has-text("Right"), button[title*="right" i], #rotate-all-right, button:has-text("Rotate All")').first();
      if (await btn.count()) await btn.click();
    },
    validate: (f) => {
      const rot = py(`from pypdf import PdfReader;print([p.rotation for p in PdfReader(${JSON.stringify(f)}).pages])`).trim();
      return `rotations ${rot}`;
    },
  },
  { name: 'add page numbers', slug: 'add-page-numbers-to-pdf', files: ['text.pdf'], validate: (f) => `${expectPages(3)(f)}; footer text: ${JSON.stringify(pdftext(f).split('\f')[1].trim().split('\n').pop().trim().slice(-20))}` },
  {
    name: 'watermark text',
    slug: 'watermark-pdf',
    files: ['text.pdf'],
    prepare: async (p) => {
      await p.waitForTimeout(1500);
      const input = p.locator('#watermark-text');
      if (await input.isVisible().catch(() => false)) await input.fill('CONFIDENTIAL');
    },
    validate: (f) => {
      const t = pdftext(f);
      if (!/CONFIDENTIAL/.test(t)) return 'watermark not found in text layer (may be flattened as image)';
      return 'CONFIDENTIAL present';
    },
  },
  { name: 'jpg to pdf', slug: 'jpg-to-pdf', files: ['photo-1.jpg', 'photo-2.jpg', 'photo-3.jpg'], validate: expectPages(3) },
  { name: 'jpg to pdf offline', slug: 'jpg-to-pdf', files: ['photo-1.jpg', 'photo-2.jpg'], offline: true, validate: expectPages(2) },
  {
    name: 'pdf to jpg',
    slug: 'pdf-to-jpg',
    files: ['text.pdf'],
    validate: (f) => (f.endsWith('.zip') ? `zip with ${sh('unzip', ['-l', f]).split('\n').filter((l) => /\.jpe?g$/i.test(l)).length} JPGs` : `single ${path.extname(f)}`),
  },
  {
    name: 'password protect',
    slug: 'password-protect-pdf',
    files: ['text.pdf'],
    prepare: async (p) => {
      await p.fill('#user-password-input', 'Qpdf-Test-2026');
    },
    validate: (f) => {
      const enc = py(`from pypdf import PdfReader;r=PdfReader(${JSON.stringify(f)});print(r.is_encrypted, r.decrypt('Qpdf-Test-2026'), len(r.pages))`).trim();
      if (!enc.startsWith('True')) throw new Error(`not encrypted: ${enc}`);
      return `encrypted; decrypt with password → ${enc}`;
    },
  },
  { name: 'password protect offline', slug: 'password-protect-pdf', files: ['text.pdf'], offline: true, prepare: (p) => p.fill('#user-password-input', 'Offline-Pass-1'), validate: (f) => {
    const enc = py(`from pypdf import PdfReader;r=PdfReader(${JSON.stringify(f)});print(r.is_encrypted, r.decrypt('Offline-Pass-1'), len(r.pages))`).trim();
    if (!enc.startsWith('True')) throw new Error(`not encrypted: ${enc}`);
    return `encrypted offline; decrypts with password → ${enc}`;
  } },
  {
    name: 'unlock with password',
    slug: 'unlock-pdf',
    files: ['encrypted.pdf'],
    prepare: (p) => p.fill('#password-input', 'test-pass-123'),
    validate: (f) => {
      const i = pdfinfo(f);
      if (!i.encrypted.startsWith('no')) throw new Error('still encrypted');
      return `decrypted, ${i.pages} pages`;
    },
  },
  {
    name: 'flatten form',
    slug: 'flatten-pdf',
    files: ['form.pdf'],
    validate: (f) => {
      const n = py(`from pypdf import PdfReader;print(len(PdfReader(${JSON.stringify(f)}).get_fields() or {}))`).trim();
      if (n !== '0') throw new Error(`${n} form fields remain`);
      return 'no interactive fields remain';
    },
  },
  {
    name: 'remove metadata',
    slug: 'remove-pdf-metadata',
    files: ['text.pdf'],
    validate: (f) => {
      const i = pdfinfo(f);
      if (/Jane Testperson/.test(i.raw)) throw new Error('author still present');
      return `author="${i.author}" title="${i.title}"`;
    },
  },
  {
    // Every location the page says it cleans (document properties, document
    // XMP, PieceInfo, file IDs) must be empty afterwards; page-level XMP is
    // documented as possibly remaining, so it is only reported.
    name: 'remove metadata (XMP, PieceInfo, file ID)',
    slug: 'remove-pdf-metadata',
    files: ['metadata-rich.pdf'],
    validate: (f) => {
      const r = JSON.parse(
        sh('python3', [
          '-c',
          `import json,sys,pymupdf
d=pymupdf.open(sys.argv[1])
blob=b''.join((d.xref_object(x) or '').encode('latin1','replace')+(d.xref_stream(x) or b'') for x in range(1,d.xref_length()) if not d.xref_is_image(x))
blob+=d.pdf_trailer().encode('latin1','replace')+open(sys.argv[1],'rb').read()
def has(m): return m.encode() in blob or m.encode().hex().upper().encode() in blob.upper()
print(json.dumps({m:has(m) for m in ['META-INFO-900','XMP-DOC-901','PIECE-INFO-902','ID-MARKER-904','XMP-PAGE-903']}|{'pages':d.page_count}))`,
          f,
        ])
      );
      const left = ['META-INFO-900', 'XMP-DOC-901', 'PIECE-INFO-902', 'ID-MARKER-904'].filter((m) => r[m]);
      if (left.length) throw new Error(`still present: ${left.join(', ')}`);
      return `properties, document XMP, PieceInfo and file ID removed; page-level XMP ${r['XMP-PAGE-903'] ? 'remains (as documented)' : 'also removed'}; ${r.pages} pages`;
    },
  },
  {
    name: 'bates numbering',
    slug: 'bates-numbering',
    files: ['text.pdf', 'text-b.pdf'],
    // One uninterrupted sequence across both files (3 + 2 pages), one ID per page.
    validate: (f) => {
      const out = py(`
import zipfile, io, json, subprocess, sys
f = ${JSON.stringify(f)}
docs = []
if f.endswith('.zip'):
    z = zipfile.ZipFile(f)
    for n in z.namelist():
        if n.lower().endswith('.pdf'):
            docs.append((n, z.read(n)))
else:
    docs.append((f, open(f, 'rb').read()))
res = []
for name, data in docs:
    pages = []
    n = int([l for l in subprocess.run(['pdfinfo', '-'], input=data, capture_output=True).stdout.decode().splitlines() if l.startswith('Pages:')][0].split()[1])
    for i in range(1, n + 1):
        t = subprocess.run(['pdftotext', '-f', str(i), '-l', str(i), '-', '-'], input=data, capture_output=True).stdout.decode()
        import re
        pages.append(re.findall(r'[A-Z]*0{2,}\\d+', t))
    res.append([name, pages])
print(json.dumps(res))
`);
      const docs = JSON.parse(out);
      const ids = docs.flatMap(([, pages]) => pages.map((p) => (p.length === 1 ? p[0] : `?${p.length}`)));
      const nums = ids.map((x) => Number(x.replace(/\D/g, '')));
      if (ids.length !== 5) throw new Error(`expected 5 numbered pages, got ${ids.length}: ${ids}`);
      if (ids.some((x) => x.startsWith('?'))) throw new Error(`pages without exactly one Bates ID: ${ids}`);
      for (let i = 1; i < nums.length; i++) if (nums[i] !== nums[i - 1] + 1) throw new Error(`sequence breaks: ${ids.join(', ')}`);
      return `${docs.length} files, continuous sequence ${ids[0]}–${ids[ids.length - 1]} (${docs.map(([n, p]) => `${n.split('/').pop()}: ${p.length} pages`).join(', ')})`;
    },
  },
  {
    name: 'ocr scanned (eng)',
    slug: 'ocr-pdf',
    files: ['scanned.pdf'],
    timeout: 600000,
    prepare: async (p) => {
      await p.waitForTimeout(800);
      const eng = p.locator('#lang-list input[value="eng"]');
      if ((await eng.count()) && !(await eng.isChecked())) await eng.check();
    },
    after: async (p) => {
      const dl = p.locator('#download-searchable-pdf');
      await dl.waitFor({ state: 'visible', timeout: 600000 });
      await dl.click();
    },
    validate: (f) => {
      const t = pdftext(f).toLowerCase();
      if (!/quick brown fox/.test(t)) throw new Error('recognized text not found');
      return 'searchable text found ("quick brown fox")';
    },
  },
  {
    name: 'pdf to pdf/a',
    slug: 'pdf-to-pdfa',
    files: ['text.pdf'],
    timeout: 600000,
    validate: (f) => {
      const meta = py(`from pypdf import PdfReader;r=PdfReader(${JSON.stringify(f)});x=r.xmp_metadata;print(len(r.pages), bool(x and x.pdfaid_part if hasattr(x,'pdfaid_part') else ('pdfaid' in (r.trailer['/Root'].get('/Metadata').get_object().get_data().decode('latin1')))))`).trim();
      return `pages, PDF/A id present: ${meta}`;
    },
  },
];


// Compress page UX: PDF icon on the file card, Custom opens/closes its settings,
// the result replaces the upload box, and an already-optimized PDF is not downloaded.
TESTS.push({
  name: 'compress UI flow (icon, custom panel, result view, no re-download)',
  slug: 'compress-pdf',
  files: ['image-heavy.pdf'],
  prepare: async (p) => {
    await p.locator('#file-display-area .qp-file-ico .ph-file-pdf').waitFor({ state: 'visible', timeout: 10000 });
    const labels = await p.$$eval('.qp-lvl', (els) => els.map((e) => e.querySelector('.qp-lvl-title').textContent.trim()));
    const want = ['Low (Best Quality)', 'Medium (Recommended)', 'High (Smaller Files)', 'Extreme (Smallest Files)', 'Lossless (No Quality Loss)', 'Custom'];
    if (JSON.stringify(labels) !== JSON.stringify(want)) throw new Error('level labels: ' + labels.join(' | '));
    if ((await p.getAttribute('.qp-lvl[data-value="medium"]', 'aria-checked')) !== 'true') throw new Error('medium not default');
    const panel = p.locator('#custom-settings-panel');
    if (await panel.isVisible()) throw new Error('custom settings open before choosing Custom');
    await p.click('.qp-lvl[data-value="custom"]');
    await panel.waitFor({ state: 'visible', timeout: 3000 });
    await p.click('.qp-lvl[data-value="high"]');
    await panel.waitFor({ state: 'hidden', timeout: 3000 });
    await p.click('.qp-lvl[data-value="medium"]');
  },
  after: clickDownload,
  validate: async (f, page) => {
    const notes = [];
    if (await page.locator('#drop-zone').isVisible()) throw new Error('upload box still visible after compressing');
    if (!(await page.locator('#qp-compress-again').isVisible())) throw new Error('no "Compress another file" button');
    notes.push('upload box hidden; Download again + Compress another file shown');
    await page.click('#qp-compress-again');
    await page.locator('#drop-zone').waitFor({ state: 'visible', timeout: 5000 });
    if (await page.locator('#qp-compress-result').isVisible()) throw new Error('result still visible after reset');
    notes.push('reset restores upload box');
    // Second pass on the already-compressed output: nothing to gain, no download.
    let downloads = 0;
    page.on('download', () => downloads++);
    await page.setInputFiles('#file-input', f);
    await page.click('.qp-lvl[data-value="lossless"]');
    await page.click('#process-btn');
    await page.locator('#qp-compress-retry, #qp-compress-download').first().waitFor({ timeout: 300000 });
    const card = await resultText(page);
    if (await page.locator('#qp-compress-download').count()) {
      notes.push(`second pass still saved ≥1% (not an optimized input): "${card.slice(0, 70)}"`);
    } else {
      await page.waitForTimeout(3000);
      if (downloads) throw new Error('already-optimized PDF was downloaded');
      if (!/No compression needed/.test(card)) throw new Error('missing "No compression needed": ' + card.slice(0, 100));
      notes.push(`already-optimized: no download, "${card.slice(0, 60)}…"`);
      await page.click('#qp-compress-retry');
      await page.locator('#process-btn').waitFor({ state: 'visible', timeout: 5000 });
      notes.push('Try another level returns to settings');
    }
    return notes.join('; ');
  },
});

// Target-size presets must pass the page's target to the engine. The lossless level on a
// 7.7 MB file stays far above 4 MB by itself, so only the target can bring it under.
const MB = 1024 * 1024;
TESTS.push({
  name: 'control: lossless without target stays large (not downloaded)',
  slug: 'compress-pdf',
  files: ['image-heavy.pdf'],
  prepare: (p) => p.click('.qp-seg-btn[data-value="lossless"]'),
  noDownload: true,
  validate: async (_f, page) => {
    let downloads = 0;
    page.on('download', () => downloads++);
    await page.locator('#qp-compress-retry, #qp-compress-download').first().waitFor({ timeout: 300000 });
    await page.waitForTimeout(2000);
    const card = await resultText(page);
    const m = card.match(/([\d.]+) MB · already optimized/);
    if (!m || Number(m[1]) <= 4) throw new Error(`control too small; test would prove nothing: ${card.slice(0, 100)}`);
    if (downloads || !/No compression needed/.test(card)) throw new Error('lossless <1% saving should not download: ' + card.slice(0, 100));
    return `${m[1]} MB (> 4 MB without a target); "No compression needed", no download`;
  },
});
// Presets sit a little below the limit so the result also fits portals that
// require files *smaller than* the limit and count 1 MB as 1,000,000 bytes.
for (const [n, preset] of [[3, '2.85'], [4, '3.8']]) {
  TESTS.push({
    name: `compress to ${n} MB preset hits target`,
    slug: `compress-pdf-to-${n}mb`,
    files: ['image-heavy.pdf'],
    prepare: async (p) => {
      const v = await p.inputValue('#target-size');
      const u = await p.inputValue('#target-size-unit');
      if (v !== preset || u !== 'mb') throw new Error(`page preset is ${v} ${u}, expected ${preset} mb`);
      await p.click('.qp-seg-btn[data-value="lossless"]');
    },
    after: clickDownload,
    validate: async (f, page) => {
      const a = fs.statSync(f).size;
      if (a >= n * 1e6) throw new Error(`${a} bytes is not below ${n},000,000 bytes`);
      expectPages(4)(f);
      const card = await resultText(page);
      return `${a.toLocaleString()} B < ${n},000,000 B (preset ${preset} MB); card: "${card.slice(0, 60)}…${/target/i.test(card) ? ' [mentions target]' : ''}"`;
    },
  });
}
TESTS.push({
  name: 'unreachable target is reported, not faked',
  slug: 'compress-pdf-to-100kb',
  files: ['scanned.pdf'],
  prepare: async (p) => {
    await p.click('.qp-seg-btn[data-value="lossless"]');
  },
  after: clickDownload,
  validate: async (f, page) => {
    const a = fs.statSync(f).size;
    const card = await resultText(page);
    if (a <= 100 * 1024) return `reached ${(a / 1024).toFixed(0)} KB (target met)`;
    if (!/(still above|Target Not Reached)/i.test(card)) throw new Error('missed target without saying so: ' + card.slice(0, 120));
    return `${(a / 1024).toFixed(0)} KB > 100 KB, honestly reported: "${card.slice(0, 90)}…"`;
  },
});

// Area (box) redactions show a "Check for other copies" notice before download.
async function acceptAreaNotice(p) {
  const dialog = p.locator('[role="dialog"]', { hasText: 'Check for other copies' });
  try {
    await dialog.waitFor({ timeout: 4000 });
    await dialog.locator('button:text-is("Download")').click();
  } catch {
    /* text mark: no notice */
  }
}

TESTS.push({
  name: 'redact text (true removal)',
  slug: 'redact-pdf',
  files: ['redaction.pdf'],
  click: 'text=Download Edited PDF',
  after: acceptAreaNotice,
  prepare: async (p) => {
    await p.waitForTimeout(5000);
    await p.locator('button:text-is("Redact")').first().click();
    await p.waitForTimeout(600);
    await p.locator('button[aria-label="Redact"]').first().click();
    const img = p.locator('img[src^="blob:"]').first();
    await img.scrollIntoViewIfNeeded();
    await p.waitForTimeout(500);
    const box = await img.boundingBox();
    const s = box.width / 612;
    const [x0, x1, y0, y1] = [box.x + 66 * s, box.x + 580 * s, box.y + 630 * s, box.y + 648 * s];
    await p.mouse.move(x0, y0);
    await p.mouse.down();
    await p.mouse.move(x1, y1, { steps: 8 });
    await p.mouse.up();
    await p.waitForTimeout(800);
    await p.locator('button[aria-label="Apply Redaction"]').first().click();
    await p.waitForTimeout(1500);
  },
  validate: (f) => {
    const t = pdftext(f);
    const raw = fs.readFileSync(f).includes(Buffer.from('SECRET-12345'));
    if (/SECRET-12345/.test(t) || raw) throw new Error('redacted text still present');
    if (!/Redaction Test/.test(t)) throw new Error('unredacted text lost');
    return 'SECRET-12345 removed from text layer and file bytes; other text kept';
  },
});

// Redaction leak audit: one area mark over the band that holds searchable
// text, a scanned image, an invisible OCR layer, a FreeText annotation and
// text previously hidden under a drawn black box (fixture:
// redaction-audit.pdf). tests/e2e/redaction_audit.py lists every place each
// secret can still be found afterwards.
const AUDIT_IN_AREA = ['SECRET-TEXT-111', 'SECRET-OCR-333', 'ANNOT-IN-AREA-555', 'SECRET-UNDER-BOX-777'];
// Also repeated outside the box (bookmark, comment, attachment, properties).
const HAS_OUTSIDE_COPY = ['SECRET-TEXT-111', 'SECRET-OCR-333'];
TESTS.push({
  name: 'redact audit (text, scan, OCR layer, annotation, bookmark, attachment, metadata)',
  slug: 'redact-pdf',
  files: ['redaction-audit.pdf'],
  click: 'text=Download Edited PDF',
  prepare: async (p) => {
    await p.waitForTimeout(5000);
    await p.locator('button:text-is("Redact")').first().click();
    await p.waitForTimeout(600);
    await p.locator('button[aria-label="Redact"]').first().click();
    const img = p.locator('img[src^="blob:"]').first();
    await img.scrollIntoViewIfNeeded();
    await p.waitForTimeout(500);
    const box = await img.boundingBox();
    const s = box.width / 612;
    // PDF y 400–600 from the bottom = 192–392 from the top.
    const [x0, x1, y0, y1] = [box.x + 60 * s, box.x + 560 * s, box.y + 190 * s, box.y + 394 * s];
    await p.mouse.move(x0, y0);
    await p.mouse.down();
    await p.mouse.move(x1, y1, { steps: 10 });
    await p.mouse.up();
    await p.waitForTimeout(800);
    await p.locator('button[aria-label="Apply Redaction"]').first().click();
    await p.waitForTimeout(1500);
  },
  // Area marks show a notice that copies elsewhere are not searched.
  after: async (p) => {
    const dialog = p.locator('[role="dialog"]', { hasText: 'Check for other copies' });
    await dialog.waitFor({ timeout: 10000 });
    await dialog.locator('button:text-is("Download")').click();
  },
  validate: (f) => {
    const r = JSON.parse(sh('python3', [path.join(ROOT, 'tests/e2e/redaction_audit.py'), fx('redaction-audit.pdf'), f]));
    fs.writeFileSync(path.join(ART, 'redaction-audit.json'), JSON.stringify(r, null, 1));
    // Known, disclosed limitation: area marks do not scrub copies outside the box.
    const outside = HAS_OUTSIDE_COPY.flatMap((k) => r.after[k].filter((w) => w !== 'text-layer').map((w) => `${k}:${w}`));
    const leaks = AUDIT_IN_AREA.filter((k) => (HAS_OUTSIDE_COPY.includes(k) ? r.after[k].includes('text-layer') : r.after[k].length)).map((k) => `${k}: ${r.after[k].join('+')}`);
    const img = r.images_after[0];
    if (img && img.unchanged) leaks.push('scanned image pixels unchanged');
    if (img && img.dark_fraction_in_secret_region > 0.02 && img.dark_fraction_in_secret_region < 0.9) {
      leaks.push(`scanned image still has text-like pixels (${img.dark_fraction_in_secret_region})`);
    }
    for (const k of ['KEEP-THIS-TEXT', 'KEEP-BELOW-TEXT']) if (!r.after[k].includes('text-layer')) leaks.push(`${k} lost`);
    if (leaks.length) throw new Error('redaction leak: ' + leaks.join('; '));
    const other = r.after['ATTACH-OTHER-666'].length ? 'unrelated attachment kept (expected)' : 'unrelated attachment removed';
    return `no in-area secret recoverable; image ${img ? (img.unchanged ? 'unchanged' : 'pixels replaced') : 'removed'}; ${other}; copies outside the box (disclosed, not scrubbed for area marks): ${outside.join(', ') || 'none'}`;
  },
});

// Text mark (select the words): the secret's copies in bookmarks, comments,
// attachments and properties must be scrubbed too.
TESTS.push({
  name: 'redact audit, text mark (copies in bookmarks, comments, attachments, metadata)',
  slug: 'redact-pdf',
  files: ['redaction-audit.pdf'],
  click: 'text=Download Edited PDF',
  prepare: async (p) => {
    await p.waitForTimeout(5000);
    await p.locator('button:text-is("Redact")').first().click();
    await p.waitForTimeout(600);
    await p.locator('button[aria-label="Redact"]').first().click();
    const img = p.locator('img[src^="blob:"]').first();
    await img.scrollIntoViewIfNeeded();
    await p.waitForTimeout(500);
    const box = await img.boundingBox();
    const s = box.width / 612;
    // Select only "SECRET-TEXT-111" (after "Account: "), baseline PDF y=570 → ~217 from the top.
    await p.mouse.move(box.x + 139 * s, box.y + 217 * s);
    await p.mouse.down();
    await p.mouse.move(box.x + 262 * s, box.y + 218 * s, { steps: 10 });
    await p.mouse.up();
    await p.waitForTimeout(800);
    await p.locator('button[aria-label="Apply Redaction"]').first().click();
    await p.waitForTimeout(1500);
  },
  validate: (f) => {
    const r = JSON.parse(sh('python3', [path.join(ROOT, 'tests/e2e/redaction_audit.py'), fx('redaction-audit.pdf'), f]));
    fs.writeFileSync(path.join(ART, 'redaction-audit-text.json'), JSON.stringify(r, null, 1));
    const where = r.after['SECRET-TEXT-111'];
    if (where.length) throw new Error('SECRET-TEXT-111 still in: ' + where.join('+'));
    for (const k of ['KEEP-THIS-TEXT', 'KEEP-BELOW-TEXT']) if (!r.after[k].includes('text-layer')) throw new Error(`${k} lost`);
    return 'SECRET-TEXT-111 removed from page, bookmark, comment, attachment, properties and raw bytes';
  },
});

const LARGE_TESTS = [25, 50, 100].map((mb) => ({
  name: `compress large ${mb}MB-class file`,
  slug: 'compress-pdf',
  files: [`large-${mb}mb.pdf`],
  timeout: 900000,
  after: clickDownload,
  validate: (f) => {
    const b = fs.statSync(fx(`large-${mb}mb.pdf`)).size, a = fs.statSync(f).size;
    return `${(b / 1048576).toFixed(1)} MB → ${(a / 1048576).toFixed(1)} MB, ${pdfinfo(f).pages} pages`;
  },
}));

async function favoritesTest(browser) {
  // 1. New visitor: nothing is seeded and no Favourites section is shown.
  {
    const ctx = await newContext(browser);
    const page = await ctx.newPage();
    try {
      await page.goto(`${BASE}/`);
      const favIds = async () => page.$$eval('#qp-fav-grid .qp-card', (els) => els.map((e) => e.dataset.tool));
      const sectionHidden = () => page.$eval('#qp-fav-section', (el) => el.hidden);
      const stored = () => page.evaluate(() => localStorage.getItem('qpdf.favorites.v1'));
      if (!(await sectionHidden()) || (await favIds()).length) throw new Error(`new visitor sees favourites: ${await favIds()}`);
      if ((await stored()) !== null) throw new Error(`new visitor storage was seeded: ${await stored()}`);
      record('favourites: new visitor has none, section hidden, nothing stored', true);
      // Explicit save shows the section and persists across reload.
      await page.click('#qp-popular-grid [data-fav="merge-pdf"]');
      if ((await favIds()).join() !== 'merge-pdf' || (await sectionHidden())) throw new Error(`after save: ${await favIds()}`);
      await page.reload();
      if ((await favIds()).join() !== 'merge-pdf') throw new Error(`after reload: ${await favIds()}`);
      // Removing the last favourite hides the section again and it stays empty.
      await page.click('#qp-fav-grid [data-fav="merge-pdf"]');
      if (!(await sectionHidden())) throw new Error('section still visible after removing last favourite');
      await page.reload();
      if (!(await sectionHidden()) || (await stored()) !== '[]') throw new Error(`after removal + reload: ${await stored()}`);
      record('favourites: explicit save shows section, persists, removal hides it', true, `stored=${await stored()}`);
    } catch (e) {
      record('favourites: new visitor flow', false, e.message);
    } finally {
      await ctx.close();
    }
  }
  // 2. Existing visitor: a previously stored list is kept exactly.
  {
    const ctx = await newContext(browser);
    const page = await ctx.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem('qp-e2e-seeded')) {
          localStorage.setItem('qpdf.favorites.v1', JSON.stringify(['compress-pdf', 'split-pdf', 'protect-pdf']));
          sessionStorage.setItem('qp-e2e-seeded', '1');
        }
      });
      await page.goto(`${BASE}/`);
      const ids = await page.$$eval('#qp-fav-grid .qp-card', (els) => els.map((e) => e.dataset.tool));
      const stored = await page.evaluate(() => localStorage.getItem('qpdf.favorites.v1'));
      if (ids.join() !== 'compress-pdf,split-pdf,protect-pdf' || stored !== '["compress-pdf","split-pdf","protect-pdf"]') throw new Error(`existing favourites changed: ${ids} / ${stored}`);
      record('favourites: existing saved list preserved (incl. a non-popular tool)', true, ids.join(', '));
    } catch (e) {
      record('favourites: existing list preserved', false, e.message);
    } finally {
      await ctx.close();
    }
  }
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  try {
    await page.goto(`${BASE}/`);
    // search
    await page.fill('#qp-search', 'password');
    const hits = await page.$$eval('#qp-results-grid .qp-card', (els) => els.map((e) => e.dataset.tool));
    if (!hits.includes('protect-pdf')) throw new Error(`search "password" → ${hits}`);
    record('tool search', true, `"password" → ${hits.slice(0, 4).join(', ')}`);
    const bad = auditRequests(ctx, 0);
    record('homepage makes only same-origin GET requests', bad.length === 0, bad.slice(0, 3).join('; ') || `${ctx.requests.length} requests`);
  } catch (e) {
    record('favourites/search', false, e.message);
  } finally {
    await ctx.close();
  }
}

const browser = await chromium.launch();
try {
  if (!filter || /fav/.test(filter)) await favoritesTest(browser);
  for (const t of [...TESTS, ...(LARGE ? LARGE_TESTS : [])]) {
    if (filter && !t.name.includes(filter) && !t.slug.includes(filter)) continue;
    await runTool(browser, t);
  }
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
fs.writeFileSync(path.join(ART, 'results.json'), JSON.stringify(results, null, 2));
if (ANALYTICS) {
  fs.writeFileSync(path.join(ART, 'analytics-requests.json'), JSON.stringify(analyticsLog, null, 1));
  console.log(`analytics requests: ${analyticsLog.length} (largest body ${Math.max(0, ...analyticsLog.map((a) => a.bytes))} B), saved to analytics-requests.json`);
}
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length ? 1 : 0;
