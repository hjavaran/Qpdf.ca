// Content negotiation at the edge: when a client prefers text/markdown, serve the pre-built
// Markdown copy of the page from static assets; otherwise pass the request through untouched
// (apart from `Vary: Accept` on HTML so caches keep the two versions apart).
// Mirrors Cloudflare's Markdown for Agents behaviour (same URL, same response headers).

export const DEFAULTS = {
  // Sent with every Markdown response. Set to '' to omit.
  contentSignal: 'ai-train=yes, search=yes, ai-input=yes',
  // Path prefixes never touched (APIs, form handlers).
  exclude: ['/api/', '/cdn-cgi/', '/.well-known/'],
  // Add `Vary: Accept` to HTML responses.
  varyHtml: true,
};

// Standard q-value negotiation, matching Cloudflare's documented behaviour:
//   text/markdown -> md; "text/markdown, text/html;q=0.9" -> md; text/* -> md; */* -> html.
export function prefersMarkdown(accept) {
  if (!accept) return false;
  accept = accept.toLowerCase();
  if (accept.indexOf('markdown') === -1 && accept.indexOf('text/*') === -1) return false;
  const q = {};
  for (const part of accept.split(',')) {
    const [type, ...params] = part.trim().toLowerCase().split(';');
    if (!type) continue;
    let v = 1;
    for (const p of params) { const [k, val] = p.trim().split('='); if (k === 'q') v = Number.parseFloat(val); }
    if (!Number.isFinite(v)) v = 0;
    q[type.trim()] = Math.max(q[type.trim()] ?? 0, v);
  }
  const md = q['text/markdown'] ?? q['text/x-markdown'] ?? q['text/*'] ?? 0;
  const html = q['text/html'] ?? q['application/xhtml+xml'] ?? q['text/*'] ?? q['*/*'] ?? 0;
  return md > 0 && md >= html;
}

// Where the Markdown copy of a page lives, in the order to try.
export function markdownCandidates(pathname) {
  if (pathname.endsWith('/')) return [`${pathname}index.md`];
  if (pathname.endsWith('.html')) return [`${pathname.slice(0, -5)}.md`];
  const last = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (last.includes('.')) return []; // some other file type
  return [`${pathname}/index.md`, `${pathname}.md`];
}

// The HTML URL a Markdown file stands for (used as rel=canonical).
export function htmlPathFor(mdPath) {
  if (mdPath.endsWith('/index.md')) return mdPath.slice(0, -'index.md'.length);
  return mdPath.slice(0, -3);
}

/**
 * @param {Request} request
 * @param {{ fetchAsset: (url: URL) => Promise<Response>, next: () => Promise<Response>, options?: object }} io
 */
export async function handleRequest(request, { fetchAsset, next, options = {} }) {
  const opts = { ...DEFAULTS, ...options };
  if (request.method !== 'GET' && request.method !== 'HEAD') return next();
  const url = new URL(request.url);
  if (opts.exclude.some((p) => url.pathname.startsWith(p))) return next();

  // Direct requests for a .md copy: make sure the headers are right.
  if (url.pathname.endsWith('.md')) {
    const res = await next();
    if (!res.ok) return res;
    return markdownResponse(res, new URL(htmlPathFor(url.pathname), url), request.method, opts, res);
  }

  // The normal response comes first, so a Markdown request is redirected, or gets a 404, exactly
  // when a browser would (e.g. /about -> /about/), and the Markdown only ever stands in for a page
  // that answers 200 at this very URL (which is then also its canonical address).
  const res = await next();
  if (prefersMarkdown(request.headers.get('accept')) && res.ok && isHtml(res)) {
    for (const p of markdownCandidates(url.pathname)) {
      const asset = await fetchAsset(new URL(p, url));
      if (asset.ok && !isHtml(asset)) {
        await res.body?.cancel();
        return markdownResponse(asset, url, request.method, opts, res);
      }
    }
    // No Markdown copy (e.g. a noindex page): fall through to the normal HTML.
  }

  if (!opts.varyHtml || !isHtml(res)) return res;
  const out = new Response(res.body, res);
  appendVary(out.headers, 'Accept');
  return out;
}

const isHtml = (res) => (res.headers.get('content-type') || '').toLowerCase().includes('text/html');

function appendVary(headers, value) {
  const cur = headers.get('vary');
  if (!cur) headers.set('vary', value);
  else if (!cur.split(',').some((v) => v.trim().toLowerCase() === value.toLowerCase() || v.trim() === '*')) headers.set('vary', `${cur}, ${value}`);
}

// `page` is the response a browser gets at this URL: headers that apply to the page as a whole
// (HSTS, and X-Robots-Tag, e.g. noindex on preview hosts) carry over to its Markdown copy.
async function markdownResponse(asset, canonicalUrl, method, opts, page) {
  const text = await asset.text();
  const headers = new Headers();
  headers.set('content-type', 'text/markdown; charset=utf-8');
  headers.set('vary', 'Accept');
  headers.set('x-markdown-tokens', String(Math.ceil(text.length / 4)));
  headers.set('x-content-type-options', 'nosniff');
  headers.set('link', `<${canonicalUrl.origin}${canonicalUrl.pathname}>; rel="canonical"`);
  if (opts.contentSignal) headers.set('content-signal', opts.contentSignal);
  for (const h of ['cache-control', 'etag', 'last-modified']) {
    const v = asset.headers.get(h);
    if (v) headers.set(h, v);
  }
  for (const h of ['strict-transport-security', 'x-robots-tag']) {
    const v = page.headers.get(h) || asset.headers.get(h);
    if (v) headers.set(h, v);
  }
  if (!headers.has('cache-control')) headers.set('cache-control', 'public, max-age=0, must-revalidate');
  return new Response(method === 'HEAD' ? null : text, { status: 200, headers });
}
