#!/usr/bin/env node
// Usage: agent-markdown <build-dir> [options]
//   --origin <url>        Site origin for absolute links (default: from each page's canonical)
//   --pages-routes        Write _routes.json for Cloudflare Pages (static files skip Functions)
//   --no-llms             Do not create llms.txt / llms-full.txt (they are never overwritten)
//   --llms-always         Overwrite existing llms.txt / llms-full.txt
//   --no-link             Do not add <link rel="alternate" type="text/markdown"> to pages
//   --include-noindex     Also convert pages marked noindex
//   --content <selector>  Element holding the main content (default: main, [role=main], article, body)
//   --skip <selector>     Extra elements to leave out (repeatable)
//   --exclude <glob>      Pages to leave out, e.g. "/drafts/**" (repeatable)
//   --site-name <name>    Name used in a generated llms.txt
import { generate } from '../src/generate.mjs';

const args = process.argv.slice(2);
const opts = { skip: [], exclude: [], log: (m) => console.log(m) };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const val = () => { const v = args[++i]; if (v === undefined) fail(`${a} needs a value`); return v; };
  switch (a) {
    case '--origin': opts.origin = val(); break;
    case '--pages-routes': opts.pagesRoutes = true; break;
    case '--no-llms': opts.llmsTxt = false; break;
    case '--llms-always': opts.llmsTxt = 'always'; break;
    case '--no-link': opts.injectLink = false; break;
    case '--include-noindex': opts.includeNoindex = true; break;
    case '--content': opts.contentSelector = val(); break;
    case '--skip': opts.skip.push(val()); break;
    case '--exclude': opts.exclude.push(val()); break;
    case '--site-name': opts.siteName = val(); break;
    case '-h': case '--help': console.log('Usage: agent-markdown <build-dir> [--origin URL] [--pages-routes] [--no-llms] [--no-link] [--content SEL] [--skip SEL] [--exclude GLOB]'); process.exit(0); break;
    default:
      if (a.startsWith('-')) fail(`unknown option ${a}`);
      if (opts.dir) fail('only one build directory');
      opts.dir = a;
  }
}
if (!opts.dir) fail('missing build directory (e.g. dist)');
try { generate(opts); } catch (e) { fail(e.message); }

function fail(m) { console.error(`agent-markdown: ${m}`); process.exit(1); }
