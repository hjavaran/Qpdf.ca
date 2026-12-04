// Cloudflare Pages: use as functions/_middleware.js
//
//   import { createPagesMiddleware } from '<path-to>/agent-markdown/pages.mjs';
//   export const onRequest = createPagesMiddleware();
//
// Pair it with the `_routes.json` that `agent-markdown <dist> --pages-routes` writes, so images,
// fonts, CSS and JS never invoke the Function.
import { handleRequest } from './src/runtime.mjs';

export function createPagesMiddleware(options = {}) {
  return (context) => handleRequest(context.request, {
    fetchAsset: (url) => context.env.ASSETS.fetch(new Request(url, { method: 'GET' })),
    next: () => context.next(),
    options,
  });
}

export { prefersMarkdown, markdownCandidates } from './src/runtime.mjs';
