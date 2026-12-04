// HTML page -> clean Markdown for AI agents. Dependency-free; designed for the HTML that static
// site generators (Astro, custom builds) produce. Keeps the main content, drops chrome
// (navigation, forms, scripts, decorative SVG, visually-hidden text) and returns metadata.

import { parseHTML, compileSelector, find, findAll, textContent } from './html.mjs';

export const DEFAULT_SKIP = [
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed', 'video', 'audio',
  'map', 'dialog', 'form', 'input', 'select', 'textarea', 'button', 'label', 'legend', 'nav', 'link', 'meta',
  '[hidden]', '[aria-hidden=true]', '.sr-only', '.visually-hidden', '.screen-reader-text', '.skip-link',
  '[data-agent-markdown=skip]',
];
// Skipped only when the whole <body> is converted (no <main>/<article> found).
const BODY_ONLY_SKIP = ['header', 'footer'];
const DEFAULT_ROOTS = ['main', '[role=main]', 'article', 'body'];

const BLOCK = new Set(['address', 'article', 'aside', 'blockquote', 'body', 'caption', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'html', 'li', 'main', 'menu', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul', '#document', 'center', 'search']);
// Generic inline wrappers that CSS often lays out as separate lines; a space is inserted between
// two adjacent ones so "<span>$600,000+</span><span>Including…</span>" does not glue together.
const SEPARABLE = new Set(['span', 'div', 'p', 'small', 'time', 'bdi', 'strong', 'b', 'em', 'i', 'a', 'img', 'code']);

const LAYOUT = new Set(['span', 'div', 'p']);
// Wrappers that CSS often displays on their own line or with a gap.
const STYLED = new Set(['span', 'div', 'p', 'small', 'time']);
const isEl = (n) => n && n.type === 'element';
// An element exposed to assistive technology as an image, other than <img>/<svg> (e.g. a rating dot
// in a table: <span class="dot" role="img" aria-label="Primary emphasis">): its label is its text.
const imgRoleLabel = (n) => (isEl(n) && n.tag !== 'img' && (n.attrs.role || '').trim().toLowerCase() === 'img' ? clean(n.attrs['aria-label']) : '');
const isBlock = (n) => isEl(n) && BLOCK.has(n.tag) && !imgRoleLabel(n);

export function htmlToMarkdown(html, options = {}) {
  const doc = parseHTML(html);
  const meta = extractMeta(doc, options.url);
  const rootSel = options.contentSelector ? [options.contentSelector] : DEFAULT_ROOTS;
  const skipList = [...DEFAULT_SKIP, ...(options.skip || [])];
  const skipped = compileSelector(skipList.join(','));
  // A <main> or <article> inside a skipped block (an app widget, a [hidden] panel, a dialog)
  // is not the page's content: look for the next candidate instead.
  const inSkipped = (n) => { for (let p = n; p && p.tag !== '#document'; p = p.parent) if (skipped(p)) return true; return false; };
  let root = null;
  for (const s of rootSel) { root = findAll(doc, compileSelector(s)).find((n) => !inSkipped(n)) || null; if (root) break; }
  if (!root) root = doc;
  if (root.tag === 'body' || root === doc) skipList.push(...BODY_ONLY_SKIP);
  const ctx = {
    skip: compileSelector(skipList.join(',')),
    base: meta.url || options.url || '',
    keepImages: options.images !== false,
  };
  let body = renderBlocks(root, ctx).trim();
  body = tidy(body);
  // Make sure the page title is present as a heading if the content has no <h1>.
  if (!/^# /m.test(body) && meta.title) body = `# ${meta.title}\n\n${body}`;
  const front = options.frontMatter === false ? '' : frontMatter(meta, options.extraFrontMatter);
  const markdown = `${front}${body}\n`;
  return { markdown, meta, tokens: estimateTokens(markdown) };
}

export function estimateTokens(s) { return Math.ceil(s.length / 4); }

export function extractMeta(doc, fallbackUrl) {
  const metaBy = (attr, val) => find(doc, (n) => n.tag === 'meta' && (n.attrs[attr] || '').toLowerCase() === val);
  const content = (n) => (n ? (n.attrs.content || '').trim() : '');
  const titleEl = find(doc, (n) => n.tag === 'title');
  const canonical = find(doc, (n) => n.tag === 'link' && (n.attrs.rel || '').toLowerCase().split(/\s+/).includes('canonical'));
  const htmlEl = find(doc, (n) => n.tag === 'html');
  const robots = `${content(metaBy('name', 'robots'))} ${content(metaBy('name', 'googlebot'))}`.toLowerCase();
  const h1 = find(doc, (n) => n.tag === 'h1');
  let url = canonical ? canonical.attrs.href : fallbackUrl || '';
  try { if (url && fallbackUrl) url = new URL(url, fallbackUrl).href; } catch { /* keep */ }
  return {
    title: clean(titleEl ? textContent(titleEl) : '') || content(metaBy('property', 'og:title')) || (h1 ? clean(textContent(h1)) : ''),
    description: content(metaBy('name', 'description')) || content(metaBy('property', 'og:description')),
    url,
    lang: htmlEl ? (htmlEl.attrs.lang || '') : '',
    siteName: content(metaBy('property', 'og:site_name')),
    modified: content(metaBy('property', 'article:modified_time')) || content(metaBy('name', 'last-modified')),
    noindex: /\bnoindex\b|\bnone\b/.test(robots),
  };
}

function frontMatter(meta, extra = {}) {
  const fields = { title: meta.title, description: meta.description, url: meta.url, language: meta.lang, ...extra };
  const lines = Object.entries(fields).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}: ${JSON.stringify(String(v))}`);
  return lines.length ? `---\n${lines.join('\n')}\n---\n\n` : '';
}

const clean = (s) => String(s || '').replace(/\u00ad/g, '').replace(/[\s\u00a0]+/g, ' ').trim();

// ---------------------------------------------------------------------------------------
// Block rendering: walk children, grouping inline runs into paragraphs.

function renderBlocks(node, ctx) {
  const out = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    const t = inlineText(run, ctx);
    if (t) out.push(escapeBlockStart(t));
    run = [];
  };
  for (const c of node.children) {
    if (isEl(c) && ctx.skip(c)) continue;
    if (isBlock(c)) {
      flush();
      const b = renderBlock(c, ctx);
      if (b && b.trim()) out.push(b);
    } else run.push(c);
  }
  flush();
  return out.join('\n\n');
}

function renderBlock(n, ctx) {
  switch (n.tag) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const t = inlineText(n.children, ctx).replace(/\n+/g, ' ');
      return t ? `${'#'.repeat(Number(n.tag[1]))} ${t}` : '';
    }
    case 'p': { const t = inlineText(n.children, ctx); return t ? escapeBlockStart(t) : ''; }
    case 'hr': return '---';
    case 'ul': case 'ol': case 'menu': return renderList(n, ctx);
    case 'dl': return renderDl(n, ctx);
    case 'table': return renderTable(n, ctx);
    case 'pre': return renderPre(n);
    case 'blockquote': { const b = renderBlocks(n, ctx); return b ? b.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n') : ''; }
    case 'details': return renderDetails(n, ctx);
    case 'summary': { const t = inlineText(n.children, ctx); return t ? `**${t}**` : ''; }
    case 'figcaption': case 'caption': { const t = inlineText(n.children, ctx); return t ? `*${t}*` : ''; }
    case 'li': return renderBlocks(n, ctx); // stray <li> outside a list
    default: return renderBlocks(n, ctx);
  }
}

function renderDetails(n, ctx) {
  const parts = [];
  for (const c of n.children) {
    if (isEl(c) && ctx.skip(c)) continue;
    if (isEl(c) && c.tag === 'summary') {
      const hasHeading = !!find(c, (x) => /^h[1-6]$/.test(x.tag));
      const t = hasHeading ? renderBlocks(c, ctx) : inlineText(c.children, ctx);
      if (t) parts.push(hasHeading ? t : `**${t}**`);
    }
  }
  const rest = { ...n, children: n.children.filter((c) => !(isEl(c) && c.tag === 'summary')) };
  const body = renderBlocks(rest, ctx);
  if (body) parts.push(body);
  return parts.join('\n\n');
}

function renderList(n, ctx) {
  const ordered = n.tag === 'ol';
  let i = Number.parseInt(n.attrs.start, 10);
  if (!Number.isFinite(i)) i = 1;
  const items = [];
  for (const c of n.children) {
    if (!isEl(c) || ctx.skip(c)) continue;
    if (c.tag !== 'li') { const b = renderBlock(c, ctx); if (b) items.push(b); continue; }
    const marker = ordered ? `${i++}. ` : '- ';
    let body = renderLi(c, ctx);
    if (!body) continue;
    const pad = ' '.repeat(marker.length);
    body = body.split('\n').map((l, k) => (k === 0 ? marker + l : l ? pad + l : '')).join('\n');
    items.push(body);
  }
  return items.join('\n');
}

// List items: inline runs joined, nested blocks on their own lines (kept tight).
function renderLi(li, ctx) {
  const out = [];
  let run = [];
  const flush = () => { if (run.length) { const t = inlineText(run, ctx); if (t) out.push(t); run = []; } };
  for (const c of li.children) {
    if (isEl(c) && ctx.skip(c)) continue;
    if (isBlock(c)) {
      flush();
      const b = c.tag === 'p' || c.tag === 'div' ? renderBlocks(c, ctx) : renderBlock(c, ctx);
      if (b && b.trim()) out.push(b);
    } else run.push(c);
  }
  flush();
  // Paragraph-separated content inside an item stays readable but compact.
  return out.join('\n').replace(/\n{2,}/g, '\n');
}

function renderDl(n, ctx) {
  const items = [];
  let term = '';
  const visit = (node) => {
    for (const c of node.children) {
      if (!isEl(c) || ctx.skip(c)) continue;
      if (c.tag === 'dt') term = flat(c, ctx);
      else if (c.tag === 'dd') {
        const label = term ? `**${trimColon(term)}:**` : '';
        const blocks = renderLi(c, ctx);
        if (find(c, (x) => x.tag === 'ul' || x.tag === 'ol')) {
          items.push(label ? `- ${label}\n${blocks.split('\n').map((l) => (l ? `  ${l}` : '')).join('\n')}` : blocks);
        } else {
          const d = flat(c, ctx);
          items.push(label ? `- ${label} ${d}` : `- ${d}`);
        }
      }
      else if (c.tag === 'div' || c.tag === 'template') visit(c); // <dl><div><dt/><dd/></div></dl>
    }
  };
  visit(n);
  return items.join('\n');
}
const trimColon = (s) => s.replace(/[:：]\s*$/, '');

function renderTable(n, ctx) {
  const rows = [];
  let hasHead = false;
  let caption = '';
  const visit = (node, inHead) => {
    for (const c of node.children) {
      if (!isEl(c) || ctx.skip(c)) continue;
      if (c.tag === 'caption') caption = flat(c, ctx);
      else if (c.tag === 'thead') { hasHead = true; visit(c, true); }
      else if (c.tag === 'tbody' || c.tag === 'tfoot') visit(c, false);
      else if (c.tag === 'tr') {
        const cells = [];
        let allTh = true;
        for (const td of c.children) {
          if (!isEl(td) || (td.tag !== 'td' && td.tag !== 'th') || ctx.skip(td)) continue;
          if (td.tag !== 'th') allTh = false;
          const span = Math.max(1, Math.min(20, Number.parseInt(td.attrs.colspan, 10) || 1));
          const v = flat(td, ctx).replace(/\|/g, '\\|');
          cells.push(v);
          for (let k = 1; k < span; k++) cells.push('');
        }
        if (cells.length) rows.push({ cells, head: inHead || (allTh && rows.length === 0) });
      }
    }
  };
  visit(n, false);
  if (!rows.length) return '';
  if (rows[0].head) hasHead = true;
  const width = Math.max(...rows.map((r) => r.cells.length));
  const line = (cells) => `| ${Array.from({ length: width }, (_, k) => cells[k] ?? '').join(' | ')} |`;
  const header = hasHead ? rows.shift().cells : Array.from({ length: width }, () => '');
  const out = [line(header), `|${Array.from({ length: width }, () => ' --- ').join('|')}|`, ...rows.map((r) => line(r.cells))];
  return (caption ? `**${caption}**\n\n` : '') + out.join('\n');
}

function renderPre(n) {
  const code = find(n, (x) => x.tag === 'code');
  const lang = ((code && code.attrs.class) || n.attrs['data-language'] || '').match(/(?:^|\s)(?:language|lang)-([\w+#.-]+)/)?.[1] || (n.attrs['data-language'] || '');
  const text = textContent(code || n).replace(/\n$/, '');
  const fence = text.includes('```') ? '````' : '```';
  return `${fence}${lang}\n${text}\n${fence}`;
}

// Flatten an element's whole content to one line (table cells, definition lists).
function flat(node, ctx) {
  const b = renderBlocks(node, ctx);
  return b.replace(/\s*\n+\s*/g, ' ').replace(/^#+\s+/, '').trim();
}

// ---------------------------------------------------------------------------------------
// Inline rendering

function inlineText(nodes, ctx) {
  const s = nodes.map((c, i) => inline(c, ctx, nodes[i - 1])).join('');
  return s
    .replace(/[ \t\u00a0]*\u0000[ \t\u00a0]*/g, '\n') // <br>
    .replace(/[ \t]+/g, ' ')
    .replace(/ +\n/g, '\n').replace(/\n +/g, '\n')
    .trim();
}

function inline(n, ctx, prev) {
  if (n.type === 'text') return n.text.replace(/\u00ad/g, '').replace(/[\s]+/g, ' ').replace(/\u00a0/g, ' ');
  if (!isEl(n)) return '';
  // A dropped element (e.g. an aria-hidden " · " separator) still separates the words around it.
  if (ctx.skip(n)) return /^\s|\s$/.test(textContent(n)) ? ' ' : '';
  let s = inlineEl(n, ctx);
  // Separate adjacent element siblings that would otherwise glue words together.
  if (s && prev && isEl(prev) && SEPARABLE.has(prev.tag) && SEPARABLE.has(n.tag) && !ctx.skip(prev) && /^\S/.test(s)) {
    // Two layout wrappers in a row (label + value, title + summary) read best with a dash.
    const layout = LAYOUT.has(prev.tag) && LAYOUT.has(n.tag) && /[^\s.:;,!?…—–-]$/.test(inlineEl(prev, ctx).trim());
    s = layout ? ` — ${s}` : ` ${s}`;
  } else if (s && prev && prev.type === 'text' && STYLED.has(n.tag) && n.attrs.class && /[\p{L}\p{N}]$/u.test(prev.text) && /^[\p{L}\p{N}]/u.test(s)) {
    // Text followed by a styled wrapper that CSS shows apart ("Title<span class="date">As of…</span>").
    s = ` ${s}`;
  }
  return s;
}

function inlineEl(n, ctx) {
  const kids = () => n.children.map((c, i) => inline(c, ctx, n.children[i - 1])).join('');
  const label = imgRoleLabel(n);
  if (label) return label;
  switch (n.tag) {
    case 'br': return '\u0000';
    case 'wbr': return '';
    case 'img': {
      if (!ctx.keepImages) return '';
      const alt = (n.attrs.alt || '').trim();
      if (!alt) return '';
      const src = abs(n.attrs.src || '', ctx.base);
      return src && !src.startsWith('data:') ? `![${alt.replace(/[[\]]/g, '')}](${src})` : alt;
    }
    case 'a': {
      const t = kids().replace(/\s+/g, ' ').trim();
      const href = (n.attrs.href || '').trim();
      if (!t) return '';
      if (!href || /^(javascript|data):/i.test(href)) return t;
      const url = href.startsWith('#') ? href : abs(href, ctx.base);
      return `[${escapeLinkText(t)}](${url.replace(/[()\s]/g, (c) => encodeURIComponent(c))})`;
    }
    case 'strong': case 'b': return wrap(kids(), '**');
    case 'em': case 'i': case 'cite': case 'dfn': return wrap(kids(), '*');
    case 'del': case 's': case 'strike': return wrap(kids(), '~~');
    case 'code': case 'kbd': case 'samp': case 'tt': {
      const t = textContent(n).replace(/\s+/g, ' ');
      if (!t.trim()) return '';
      const tick = t.includes('`') ? '``' : '`';
      return `${tick}${t}${tick}`;
    }
    case 'q': return `“${kids()}”`;
    case 'sup': { const t = kids(); return /^\d+$/.test(t.trim()) ? `^${t.trim()}` : t; }
    default:
      // Block-level element nested in inline context: keep it on its own line.
      if (BLOCK.has(n.tag)) return ` ${kids()} `;
      return kids();
  }
}

// Escape brackets in link text, but leave an image inside the link (`[![alt](src)](href)`) intact.
function escapeLinkText(t) {
  return t.split(/(!\[[^\]]*\]\([^)\s]*\))/).map((part, i) => (i % 2 ? part : part.replace(/([[\]])/g, '\\$1'))).join('');
}

function wrap(t, mark) {
  const m = t.match(/^(\s*)([\s\S]*?)(\s*)$/);
  if (!m[2]) return t;
  return `${m[1]}${mark}${m[2]}${mark}${m[3]}`;
}

function abs(href, base) {
  if (!base) return href;
  try { return new URL(href, base).href; } catch { return href; }
}

function escapeBlockStart(t) {
  return t.split('\n').map((l) => l.replace(/^(#{1,6}\s|>|[-+*]\s|\d+[.)]\s|```|---$|===$)/, '\\$1')).join('\n');
}

function tidy(md) {
  return md
    .split('\n').map((l) => l.replace(/[ \t]+$/, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export { findAll };
