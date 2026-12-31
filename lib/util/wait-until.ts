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

/** The request being served, as the host keeps it. Undefined outside one. */
const requestNow = () => ((globalThis as Record<symbol, unknown>)[REQUEST_CONTEXT] as RequestContext | undefined)?.get?.();

export function waitUntil(promise: Promise<unknown>): void {
	if (promise === null || typeof promise !== "object" || typeof promise.then !== "function") {
		throw new TypeError(`waitUntil can only be called with a Promise, got ${typeof promise}`);
	}
	requestNow()?.waitUntil?.(promise);
}

/**
 * Work that comes to its own end also when its caller hangs up. Workers tells of that through the request's `signal`,
 * and stops the request's work at the same moment, except for what it is given then: that has 30 seconds. The work has
 * to look at the signal itself, and to end soon after it.
 */
export function endInOrder<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	// Read now: when the signal comes, no request is being served.
	const request = requestNow();
	const goOn = () => request?.waitUntil?.(work.catch(() => {}));
	if (signal.aborted) goOn();
	else signal.addEventListener("abort", goOn, { once: true });
	return work;
}
