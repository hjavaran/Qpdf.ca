# agent-markdown

Markdown for AI agents on any static site hosted on Cloudflare (Pages or Workers), without the Pro plan. It works like Cloudflare's "Markdown for Agents", except the Markdown is made when the site builds instead of on every request.

- **Build step:** writes a clean Markdown copy of every indexable page (`/about/` → `/about/index.md`) with front matter (title, description, URL, language). It keeps only the main content: navigation, forms, scripts, icons and visually hidden text are left out. It also adds `<link rel="alternate" type="text/markdown">` to each page and creates `llms.txt` / `llms-full.txt` if the site doesn't already have them. On Pages it writes a `_routes.json`.
- **Edge:** a request with `Accept: text/markdown` gets the Markdown at the normal page URL, with the same headers Cloudflare sends (`content-type: text/markdown`, `vary: Accept`, `x-markdown-tokens`, `content-signal`), plus `Link: rel="canonical"` pointing at the HTML page and the page's own `X-Robots-Tag`. Redirects (such as a missing trailing slash) and 404s are answered exactly as for a browser. Browsers get the HTML exactly as before, plus `Vary: Accept`.
- No dependencies. Node 18+. Works with Astro, hand-built sites, or anything that outputs HTML.

## Add it to a site

This repo is private, so sites keep a copy of the package in `vendor/agent-markdown/` (Cloudflare's build servers can't install from a private repo). To add it to a site, or update a site's copy after a change here:

```bash
node scripts/vendor.mjs ../<site-repo>     # writes <site-repo>/vendor/agent-markdown/
```

The commands below use `vendor/agent-markdown/...` paths. If the package is ever published to npm, swap them for `agent-markdown/...`.

### 1. Build step

Run it after the site builds, on the output folder:

```jsonc
// package.json
"scripts": { "build": "astro build && node vendor/agent-markdown/bin/agent-markdown.mjs dist" }          // Workers
"scripts": { "build": "node build.mjs && node vendor/agent-markdown/bin/agent-markdown.mjs dist --pages-routes" } // Pages
```

Or call it from a build script: `import { generate } from './vendor/agent-markdown/src/generate.mjs'; generate({ dir: 'dist', origin: 'https://example.com', pagesRoutes: true });`

Options: `--origin URL`, `--pages-routes`, `--no-llms`, `--llms-always`, `--no-link`, `--include-noindex`, `--content SELECTOR`, `--skip SELECTOR`, `--exclude GLOB`, `--site-name NAME`. Pages marked `noindex`, and `404.html`/`500.html`, are skipped. To leave a block out, add `data-agent-markdown="skip"` to it.

### 2a. Cloudflare Workers (static assets)

```jsonc
// wrangler.jsonc — static site with no Worker code of its own
{
  "main": "vendor/agent-markdown/worker.mjs",
  "assets": {
    "directory": "./dist",
    "binding": "ASSETS",
    "not_found_handling": "404-page",
    "run_worker_first": ["/*", "!/_astro/*", "!/assets/*", "!/images/*"]
  }
}
```

If the site already has a Worker: `export default withAgentMarkdown(worker)` (from `vendor/agent-markdown/worker.mjs`). The wrapper keeps the Worker's other handlers (`scheduled`, …). Two things to check:

- Its own routes (e.g. `/api/*`) are untouched: `/api/`, `/cdn-cgi/` and `/.well-known/` are never negotiated.
- With `"/*"` in `run_worker_first`, every page request now reaches the Worker, so it must hand anything it doesn't handle to `env.ASSETS.fetch(request)`. A router such as Hono returns its own 404 otherwise: add a last catch-all route, e.g. `app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw))`.

TypeScript: `worker.d.mts` and `pages.d.mts` come with the package, so `import { withAgentMarkdown } from '../vendor/agent-markdown/worker.mjs'` type-checks under `strict`.

### 2b. Cloudflare Pages

```js
// functions/_middleware.js
import { createPagesMiddleware } from '../vendor/agent-markdown/pages.mjs';
export const onRequest = createPagesMiddleware();
```

`--pages-routes` writes `_routes.json` so images, fonts, CSS and JS never run the Function. An existing `_routes.json` is never overwritten.

## Cost

Page requests run a tiny Worker (well under 1 ms CPU), so they count toward Workers requests. The Workers Paid plan includes 10 million a month. Static files (images, CSS, JS, fonts) skip the Worker and stay free.

## Check it

```bash
curl -sI -H "Accept: text/markdown" https://example.com/about/   # content-type: text/markdown
curl -s  https://example.com/about/index.md                      # the Markdown copy
npm test                                                          # this package's tests (in this repo)
```

`_headers` and `_redirects` keep working (tested with `wrangler dev` and `wrangler pages dev`).

## Sites using it

| Site | Hosting | Added |
|---|---|---|
| mazurvisa.com | Cloudflare Pages (`functions/_middleware.js`, build hook at the end of `build.mjs`) | 2026-12-04, v1.0.0 |
| wealththeory.ca | Cloudflare Pages (Astro; `functions/_middleware.js` beside existing `/api/*` Functions; generator chained after `astro build` in `package.json`, with `--skip .sr`) | 2026-12-04, v1.0.1 |
| keelsonprivate.ca | Cloudflare Workers (`withAgentMarkdown()` around the site's form Worker, `run_worker_first: ["/*", "!/assets/*"]`, `generate()` at the end of `scripts/build.mjs`) | 2026-12-04, v1.0.2 |
| forvisa.ca | Cloudflare Workers static assets (existing Hono Worker wrapped with `withAgentMarkdown()`, catch-all to `env.ASSETS`; `generate()` at the end of `scripts/postbuild.mjs`) | 2026-12-04, v1.1.0 |
| shamsidate.com | Cloudflare Pages (Astro; `functions/_middleware.js` in front of an existing today-page Function; `generate()` from an Astro integration after the site's postbuild, with a `skip` list for interactive widgets) | 2026-12-04, v1.1.1 |
| qpdf.ca | Cloudflare Pages (`functions/_middleware.js`, `generate()` in `scripts/qpdf/postbuild.mjs`; tool UIs left out with `skip`; the service worker ignores `Vary` for offline pages) | 2026-12-04, v1.1.2 |
