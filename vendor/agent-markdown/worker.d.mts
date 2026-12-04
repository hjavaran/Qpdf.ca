// Types for worker.mjs (so TypeScript Workers can import it without `any`).

export interface AgentMarkdownOptions {
  /** Sent as `content-signal` on Markdown responses. '' omits the header. */
  contentSignal?: string;
  /** Path prefixes never touched. Replaces the default ['/api/', '/cdn-cgi/', '/.well-known/']. */
  exclude?: string[];
  /** Add `Vary: Accept` to HTML responses (default true). */
  varyHtml?: boolean;
}

interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}

/** Any Worker module: the wrapper keeps every other handler (scheduled, queue, …) as it is. */
type WorkerModule = {
  fetch?: (request: Request, env: any, ctx: any) => Response | Promise<Response>;
  [handler: string]: unknown;
};

/**
 * Wraps a Worker so `Accept: text/markdown` requests get the page's pre-built Markdown copy from
 * `env.ASSETS`. Everything else goes to the wrapped Worker's fetch, or to `env.ASSETS` when it has none.
 */
export function withAgentMarkdown<T extends WorkerModule>(
  handler?: T,
  options?: AgentMarkdownOptions,
): Omit<T, 'fetch'> & { fetch(request: Request, env: { ASSETS: AssetsBinding } & Record<string, any>, ctx: any): Promise<Response> };

declare const worker: { fetch(request: Request, env: { ASSETS: AssetsBinding }, ctx: any): Promise<Response> };
export default worker;

export function prefersMarkdown(accept: string | null | undefined): boolean;
export function markdownCandidates(pathname: string): string[];
