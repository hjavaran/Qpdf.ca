// Cloudflare Workers (static assets). Two ways to use it:
//
// 1) Static site with no Worker code of its own — point wrangler at this file:
//      "main": "node_modules/agent-markdown/worker.mjs"   (or the vendored path)
//      "assets": { "directory": "./dist", "binding": "ASSETS",
//                  "run_worker_first": ["/*", "!/_astro/*", "!/assets/*"] }
//
// 2) Site that already has a Worker — wrap it:
//      import { withAgentMarkdown } from 'agent-markdown/worker.mjs';
//      import app from './app.js';
//      export default withAgentMarkdown(app);
import { handleRequest } from './src/runtime.mjs';

export function withAgentMarkdown(handler, options = {}) {
  return {
    ...(handler || {}),
    async fetch(request, env, ctx) {
      const next = () => (handler && handler.fetch ? handler.fetch(request, env, ctx) : env.ASSETS.fetch(request));
      return handleRequest(request, {
        fetchAsset: (url) => env.ASSETS.fetch(new Request(url, { method: 'GET' })),
        next,
        options,
      });
    },
  };
}

export default withAgentMarkdown();
export { prefersMarkdown, markdownCandidates } from './src/runtime.mjs';
