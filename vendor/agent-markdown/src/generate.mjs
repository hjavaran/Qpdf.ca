// Build step: for every HTML page in a built site, write a Markdown copy next to it, advertise
// it from the page's <head>, and (optionally) write llms.txt, llms-full.txt and a Pages
// _routes.json so static files never invoke a Function.
import fs from 'node:fs';
import path from 'node:path';
import { htmlToMarkdown } from './to-markdown.mjs';

const LINK_MARK = 'type="text/markdown"';

export function generate(opts) {
  const dir = path.resolve(opts.dir);
  const log = opts.log || (() => {});
  if (!fs.existsSync(dir)) throw new Error(`agent-markdown: directory not found: ${dir}`);
  const exclude = (opts.exclude || []).map((p) => (p instanceof RegExp ? p : globToRegExp(p)));
  const files = walk(dir).filter((f) => f.endsWith('.html'));
  const pages = [];
  let skipped = 0;

  for (const file of files) {
    const rel = `/${path.relative(dir, file).split(path.sep).join('/')}`;
    if (exclude.some((re) => re.test(rel))) { skipped++; continue; }
    const urlPath = rel.endsWith('/index.html') ? rel.slice(0, -'index.html'.length) : rel === '/index.html' ? '/' : rel.replace(/\.html$/, '');
    const mdRel = rel.replace(/\.html$/, '.md');
    const html = fs.readFileSync(file, 'utf8');
    const pageUrl = opts.origin ? new URL(urlPath, opts.origin).href : undefined;
    const { markdown, meta, tokens } = htmlToMarkdown(html, {
      url: pageUrl, contentSelector: opts.contentSelector, skip: opts.skip, images: opts.images,
    });
    if ((meta.noindex && !opts.includeNoindex) || /(^|\/)(404|500)\.html$/.test(rel)) { skipped++; continue; }
    fs.writeFileSync(path.join(dir, mdRel), markdown);
    if (opts.injectLink !== false && !html.includes(LINK_MARK)) {
      const tag = `<link rel="alternate" type="text/markdown" href="${mdRel}">`;
      const i = html.search(/<\/head\s*>/i);
      if (i !== -1) fs.writeFileSync(file, `${html.slice(0, i)}${tag}\n${html.slice(i)}`);
    }
    pages.push({ rel, urlPath, mdRel, meta, tokens, markdown });
  }

  const origin = opts.origin || originFrom(pages);
  const written = [];
  if (opts.llmsTxt !== false && pages.length) {
    const force = opts.llmsTxt === 'always';
    const llmsPath = path.join(dir, 'llms.txt');
    if (force || !fs.existsSync(llmsPath)) { fs.writeFileSync(llmsPath, llmsTxt(pages, origin, opts)); written.push('llms.txt'); }
    const fullPath = path.join(dir, 'llms-full.txt');
    if (force || !fs.existsSync(fullPath)) { fs.writeFileSync(fullPath, llmsFull(pages, origin, opts)); written.push('llms-full.txt'); }
  }
  if (opts.pagesRoutes) {
    const routesPath = path.join(dir, '_routes.json');
    if (opts.pagesRoutes === 'always' || !fs.existsSync(routesPath)) {
      fs.writeFileSync(routesPath, `${JSON.stringify(pagesRoutes(dir, opts.routesExclude), null, 2)}\n`);
      written.push('_routes.json');
    }
  }
  const tokens = pages.reduce((n, p) => n + p.tokens, 0);
  log(`agent-markdown: ${pages.length} Markdown pages (~${tokens.toLocaleString('en')} tokens), ${skipped} skipped${written.length ? `; wrote ${written.join(', ')}` : ''}`);
  return { pages, skipped, written };
}

function walk(d, out = []) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out.sort();
}

function globToRegExp(g) {
  const re = g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${re.startsWith('/') ? '' : '/'}${re}$`);
}

function originFrom(pages) {
  for (const p of pages) { try { if (p.meta.url) return new URL(p.meta.url).origin; } catch { /* next */ } }
  return '';
}

const LANG_NAMES = { en: 'English', pl: 'Polski (Polish)', fa: 'فارسی (Persian)', fr: 'Français (French)', es: 'Español (Spanish)', de: 'Deutsch (German)', ar: 'العربية (Arabic)', zh: '中文 (Chinese)', ru: 'Русский (Russian)', uk: 'Українська (Ukrainian)', tr: 'Türkçe (Turkish)', pt: 'Português (Portuguese)', it: 'Italiano (Italian)', hi: 'हिन्दी (Hindi)', pa: 'ਪੰਜਾਬੀ (Punjabi)', ko: '한국어 (Korean)', ja: '日本語 (Japanese)', tl: 'Tagalog' };

function llmsTxt(pages, origin, opts) {
  const home = pages.find((p) => p.urlPath === '/') || pages[0];
  const name = opts.siteName || home.meta.siteName || home.meta.title;
  const summary = opts.summary || home.meta.description;
  const byLang = new Map();
  for (const p of pages) {
    const l = (p.meta.lang || '').split('-')[0].toLowerCase();
    if (!byLang.has(l)) byLang.set(l, []);
    byLang.get(l).push(p);
  }
  const homeLang = (home.meta.lang || '').split('-')[0].toLowerCase();
  const langs = [...byLang.keys()].sort((a, b) => (a === homeLang ? -1 : b === homeLang ? 1 : a.localeCompare(b)));
  const line = (p) => `- [${(p.meta.title || p.urlPath).replace(/[[\]]/g, '')}](${origin}${p.mdRel})${p.meta.description ? `: ${p.meta.description}` : ''}`;
  const sections = langs.map((l) => {
    const heading = langs.length > 1 ? (LANG_NAMES[l] || l || 'Pages') : 'Pages';
    return `## ${heading}\n\n${byLang.get(l).map(line).join('\n')}`;
  });
  return `# ${name}\n\n${summary ? `> ${summary}\n\n` : ''}Every page below is available as Markdown (linked) and as HTML at the same address without \`index.md\`. Clients that send \`Accept: text/markdown\` get Markdown from the normal page URL.\n\n${sections.join('\n\n')}\n`;
}

function llmsFull(pages, origin, opts) {
  const home = pages.find((p) => p.urlPath === '/') || pages[0];
  const name = opts.siteName || home.meta.siteName || home.meta.title;
  const body = pages.map((p) => `---\n\nURL: ${origin}${p.urlPath}\n\n${p.markdown.replace(/^---\n[\s\S]*?\n---\n\n/, '').trim()}`).join('\n\n');
  return `# ${name}: full text\n\n> Every public page of ${origin || 'this site'} as Markdown, in one file. Index: ${origin}/llms.txt\n\n${body}\n`;
}

// Functions run for pages only; files that are never pages (images, fonts, CSS, JS, feeds)
// are served straight from static assets without invoking (or billing) a Function.
export function pagesRoutes(dir, extra = []) {
  const exclude = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name.startsWith('_') && !e.isDirectory()) continue; // _headers, _redirects, _routes.json
    if (e.isDirectory()) {
      const hasPages = walk(path.join(dir, e.name)).some((f) => f.endsWith('.html'));
      if (!hasPages) exclude.push(`/${e.name}/*`);
    } else if (!/\.(html|md)$/.test(e.name)) exclude.push(`/${e.name}`);
  }
  const all = [...exclude, ...extra];
  return { version: 1, include: ['/*'], exclude: all.slice(0, 99) };
}
