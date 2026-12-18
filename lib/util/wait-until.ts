/**
 * Work that goes on after the response is sent: a mirror write, a marketing
 * sync, anything the caller should not wait for.
 *
 * A serverless host stops a request's work the moment its response is sent,
 * unless the work was handed to the host's `waitUntil`. src/server.ts puts a
 * reader for the request being served where this looks (Workers, which is
 * where HighLevel AI Studio runs the app: 30 seconds there). On a plain Node
 * server (`pnpm dev`, the desktop copy, a unit test) there is none, and the
 * promise simply runs.
 *
 * The same place `after()` in src/web/http.ts reads. The name of
 * the symbol is the one @vercel/functions used, kept so that both readers and
 * the writer agree; the package itself is no longer a dependency.
 */
const REQUEST_CONTEXT = Symbol.for("@vercel/request-context");

type RequestContext = { get?: () => { waitUntil?: (promise: Promise<unknown>) => void } | undefined };

export function waitUntil(promise: Promise<unknown>): void {
	if (promise === null || typeof promise !== "object" || typeof promise.then !== "function") {
		throw new TypeError(`waitUntil can only be called with a Promise, got ${typeof promise}`);
	}
	const context = (globalThis as Record<symbol, unknown>)[REQUEST_CONTEXT] as RequestContext | undefined;
	context?.get?.()?.waitUntil?.(promise);
}
