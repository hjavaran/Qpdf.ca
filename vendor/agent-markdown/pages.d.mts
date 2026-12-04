// Types for pages.mjs.
import type { AgentMarkdownOptions } from './worker.mjs';

export type { AgentMarkdownOptions };

/** Cloudflare Pages middleware (functions/_middleware.js or .ts). */
export function createPagesMiddleware(
  options?: AgentMarkdownOptions,
): (context: { request: Request; env: { ASSETS: { fetch(request: Request): Promise<Response> } }; next(): Promise<Response> }) => Promise<Response>;

export function prefersMarkdown(accept: string | null | undefined): boolean;
export function markdownCandidates(pathname: string): string[];
