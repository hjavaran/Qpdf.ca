// Markdown for AI agents (vendor/agent-markdown). A request that prefers
// `Accept: text/markdown` gets the Markdown copy of the page written at build
// time (scripts/qpdf/postbuild.mjs); every other request is passed through to
// the static site unchanged, plus `Vary: Accept` on HTML. dist/_routes.json
// keeps static files (assets, engines, images, fonts) from running this.
import { createPagesMiddleware } from '../vendor/agent-markdown/pages.mjs';

export const onRequest = createPagesMiddleware();
