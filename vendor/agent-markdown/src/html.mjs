// Minimal, dependency-free HTML parser for static-site output.
// Produces a small DOM-like tree: { type: 'element', tag, attrs, children, parent } and
// { type: 'text', text, parent }. Tolerant of the usual HTML shortcuts (unclosed <p>, <li>,
// <td>, <dt>/<dd>, <option>), void elements and raw-text elements.

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'noscript', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);
// Elements whose start tag implicitly closes an open <p>.
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul']);

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„',
  laquo: '«', raquo: '»', lsaquo: '‹', rsaquo: '›', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
  euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', deg: '°', plusmn: '±', times: '×', divide: '÷',
  frac12: '½', frac14: '¼', frac34: '¾', sup1: '¹', sup2: '²', sup3: '³', micro: 'µ', larr: '←', rarr: '→',
  uarr: '↑', darr: '↓', harr: '↔', check: '✓', shy: '­', zwnj: '‌', zwj: '‍', lrm: '‎', rlm: '‏',
  iexcl: '¡', iquest: '¿', dagger: '†', Dagger: '‡', prime: '′', Prime: '″', le: '≤', ge: '≥', ne: '≠', asymp: '≈',
  minus: '−', infin: '∞', hearts: '♥', star: '☆', starf: '★', colon: ':', comma: ',', period: '.', excl: '!', quest: '?',
  num: '#', dollar: '$', percnt: '%', lpar: '(', rpar: ')', ast: '*', plus: '+', sol: '/', bsol: '\\', lowbar: '_',
  verbar: '|', vert: '|', lsqb: '[', rsqb: ']', lbrack: '[', rbrack: ']', lcub: '{', rcub: '}', grave: '`', Hat: '^',
  equals: '=', semi: ';', commat: '@', tilde: '˜', NewLine: '\n', Tab: '\t',
  agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ', ccedil: 'ç', egrave: 'è',
  eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì', iacute: 'í', icirc: 'î', iuml: 'ï', ntilde: 'ñ', ograve: 'ò',
  oacute: 'ó', ocirc: 'ô', otilde: 'õ', ouml: 'ö', oslash: 'ø', ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü',
  yacute: 'ý', yuml: 'ÿ', szlig: 'ß', Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å',
  AElig: 'Æ', Ccedil: 'Ç', Egrave: 'È', Eacute: 'É', Ecirc: 'Ê', Euml: 'Ë', Igrave: 'Ì', Iacute: 'Í', Icirc: 'Î',
  Iuml: 'Ï', Ntilde: 'Ñ', Ograve: 'Ò', Oacute: 'Ó', Ocirc: 'Ô', Otilde: 'Õ', Ouml: 'Ö', Oslash: 'Ø', Ugrave: 'Ù',
  Uacute: 'Ú', Ucirc: 'Û', Uuml: 'Ü', Yacute: 'Ý',
};

export function decodeEntities(s) {
  if (!s || s.indexOf('&') === -1) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);?/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff) return m;
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return Object.prototype.hasOwnProperty.call(NAMED, e) ? NAMED[e] : m;
  });
}

const ATTR_RE = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
function parseAttrs(src) {
  const attrs = {};
  if (!src) return attrs;
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(src))) {
    const name = m[1].toLowerCase();
    if (name in attrs) continue;
    const v = m[2] ?? m[3] ?? m[4];
    attrs[name] = v === undefined ? '' : decodeEntities(v);
  }
  return attrs;
}

const TAG_RE = /<(?:!--([\s\S]*?)--\s*>|!\[CDATA\[([\s\S]*?)\]\]>|![^>]*>|\?[^>]*>|\/([A-Za-z][^\s\/>]*)\s*[^>]*>|([A-Za-z][^\s\/>]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>)/g;

function el(tag, attrs, parent) { return { type: 'element', tag, attrs, children: [], parent }; }

export function parseHTML(html) {
  const root = el('#document', {}, null);
  let cur = root;
  const open = (node) => { node.parent = cur; cur.children.push(node); };
  const text = (t) => { if (t) cur.children.push({ type: 'text', text: decodeEntities(t), parent: cur }); };
  const inScope = (tag, stopAt) => {
    for (let n = cur; n && n !== root; n = n.parent) {
      if (n.tag === tag) return n;
      if (stopAt && stopAt.has(n.tag)) return null;
    }
    return null;
  };
  const closeTo = (node) => { cur = node.parent || root; };

  TAG_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = TAG_RE.exec(html))) {
    if (m.index > last) text(html.slice(last, m.index));
    last = TAG_RE.lastIndex;
    if (m[1] !== undefined || m[0].startsWith('<!') || m[0].startsWith('<?')) {
      if (m[2] !== undefined) text(m[2]);
      continue;
    }
    if (m[3]) { // end tag
      const tag = m[3].toLowerCase();
      if (tag === 'br') { open(el('br', {}, cur)); continue; }
      const n = inScope(tag);
      if (n) closeTo(n);
      continue;
    }
    const tag = m[4].toLowerCase();
    const attrs = parseAttrs(m[5]);
    // Implicit end tags.
    if (CLOSES_P.has(tag)) { const p = inScope('p', new Set(['button', 'table', 'td', 'th', 'li', 'dd', 'dt', 'blockquote', 'div', 'section', 'article', 'main', 'aside', 'details'])); if (p) closeTo(p); }
    if (tag === 'li') { const li = inScope('li', new Set(['ul', 'ol', 'menu'])); if (li) closeTo(li); }
    if (tag === 'dt' || tag === 'dd') { const d = inScope('dd', new Set(['dl'])) || inScope('dt', new Set(['dl'])); if (d) closeTo(d); }
    if (tag === 'tr') { const tr = inScope('tr', new Set(['table'])); if (tr) closeTo(tr); }
    if (tag === 'td' || tag === 'th') { const c = inScope('td', new Set(['tr', 'table'])) || inScope('th', new Set(['tr', 'table'])); if (c) closeTo(c); }
    if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') { const s = inScope('thead', new Set(['table'])) || inScope('tbody', new Set(['table'])) || inScope('tfoot', new Set(['table'])); if (s) closeTo(s); }
    if (tag === 'option') { const o = inScope('option', new Set(['select', 'datalist'])); if (o) closeTo(o); }

    const node = el(tag, attrs, cur);
    open(node);
    if (VOID.has(tag) || m[6] === '/') continue;
    if (RAW_TEXT.has(tag)) {
      const endRe = new RegExp(`</${tag}\\s*>`, 'ig');
      endRe.lastIndex = last;
      const e = endRe.exec(html);
      const end = e ? e.index : html.length;
      const raw = html.slice(last, end);
      if (raw) node.children.push({ type: 'text', text: tag === 'title' || tag === 'textarea' ? decodeEntities(raw) : raw, parent: node, raw: true });
      last = e ? endRe.lastIndex : html.length;
      TAG_RE.lastIndex = last;
      continue;
    }
    cur = node;
  }
  if (last < html.length) text(html.slice(last));
  return root;
}

// --- tiny query helpers -----------------------------------------------------------------

// Supports simple selectors: tag, .class, #id, [attr], [attr=value], [attr~=value] and
// compounds of these (e.g. "div.note[hidden]"). Comma-separated lists are accepted.
export function compileSelector(sel) {
  const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const tests = [];
    const re = /([A-Za-z][\w-]*)|\.([\w-]+)|#([\w-]+)|\[\s*([\w:-]+)\s*(?:(~?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\s*\]/gy;
    let m;
    let pos = 0;
    while (pos < s.length && (re.lastIndex = pos, (m = re.exec(s)))) {
      pos = re.lastIndex;
      if (m[1]) { const t = m[1].toLowerCase(); tests.push((n) => n.tag === t); }
      else if (m[2]) { const c = m[2]; tests.push((n) => (n.attrs.class || '').split(/\s+/).includes(c)); }
      else if (m[3]) { const id = m[3]; tests.push((n) => n.attrs.id === id); }
      else if (m[4]) {
        const a = m[4].toLowerCase(); const op = m[5]; const v = m[6] ?? m[7] ?? m[8];
        if (!op) tests.push((n) => a in n.attrs);
        else if (op === '=') tests.push((n) => n.attrs[a] === v);
        else tests.push((n) => (n.attrs[a] || '').split(/\s+/).includes(v));
      }
    }
    if (pos !== s.length) throw new Error(`agent-markdown: unsupported selector "${s}"`);
    return (n) => tests.every((t) => t(n));
  });
  return (n) => n.type === 'element' && parts.some((p) => p(n));
}

export function find(node, match) {
  if (node.type !== 'element') return null;
  if (node.tag !== '#document' && match(node)) return node;
  for (const c of node.children) { const r = find(c, match); if (r) return r; }
  return null;
}

export function findAll(node, match, out = []) {
  if (node.type !== 'element') return out;
  if (node.tag !== '#document' && match(node)) out.push(node);
  for (const c of node.children) findAll(c, match, out);
  return out;
}

export function textContent(node) {
  if (node.type === 'text') return node.text;
  return node.children.map(textContent).join('');
}
