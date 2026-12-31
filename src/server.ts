/**
 * Every request to the server comes through here. proxy.ts decides it per
 * host first (forwarding the older domains, each site's own front door, short
 * links, the session refresh); then TanStack Start answers it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { requestPublicHref } from "@/lib/auth/request-host";
import { provideRepoFiles } from "@/lib/build/repo-files";
import { prepareServerEnv } from "@/lib/env/prepare";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { withAskedOrigin } from "@/lib/site/app-origin";
import { refreshSiteSettings } from "@/lib/site/settings";
import { withStoreAccount } from "@/lib/source/store/account";
import { provideAsyncLocalStorage } from "@/lib/source/store/server-context";
import { installStoreBilling, withStoreBilling } from "@/lib/store-billing/install";
import { proxy } from "@/proxy";
import {
	MIDDLEWARE_NEXT_HEADER,
	MIDDLEWARE_REWRITE_HEADER,
	AppRequest,
	type AppResponse,
} from "@/src/web/http";
import { pageHeadersFor, RESPONSE_HEADERS, redirectFor, rewriteFor } from "@/src/site-rules";

/**
 * Once, when a server instance starts and before it answers anything: keys
 * entered on the setup page are in the database, not the environment
 * (lib/settings/store.ts), so they are read now and the first request already
 * sees them. Nothing happens on an install that keeps its keys in environment
 * variables (no `SETTINGS_ENCRYPTION_KEY`), and a database that cannot be
 * reached only logs.
 */
let settingsReady: Promise<void> | undefined;

/**
 * Once per server instance: the repository files server code reads, handed to
 * the reader from the bundle (lib/build/repo-files.ts). Loaded on the first
 * request that is not a static file, so they are parsed once and not at all
 * by an instance that only serves assets.
 */
let repoFilesReady: Promise<void> | undefined;
function repoFiles(): Promise<void> {
	repoFilesReady ??= import("virtual:repo-files").then((files) => provideRepoFiles(files.default));
	return repoFilesReady;
}
let settingsApplied = false;
async function readStoredSettings(): Promise<void> {
	if (!process.env.SETTINGS_ENCRYPTION_KEY?.trim()) return;
	try {
		const { applyStoredSettings } = await import("@/lib/settings/store");
		await applyStoredSettings({ force: true });
	} catch (err) {
		console.error("[settings] stored settings could not be read at start", err);
	}
}
function storedSettings(): Promise<void> {
	// Read once already: read again when 30 s old, so a key changed on the setup page reaches this instance.
	if (settingsApplied) {
		if (!process.env.SETTINGS_ENCRYPTION_KEY?.trim()) return Promise.resolve();
		return import("@/lib/settings/store").then(({ refreshStoredSettings }) => refreshStoredSettings());
	}
	// On Workers a request cannot wait on a database read another request
	// started (the runtime ties I/O to the request that began it, and the wait
	// never ends). There, each request that arrives before the settings are in
	// reads them itself; the read is the same and safe to repeat.
	if (ON_WORKERS) {
		return readStoredSettings().then(() => {
			settingsApplied = true;
		});
	}
	settingsReady ??= readStoredSettings().then(() => {
		settingsApplied = true;
	});
	return settingsReady;
}

/**
 * Local development against a site (lib/dev-site/local.ts,
 * docs/local-development.md): once, before anything reads the database, the
 * local development key goes where the database key is read and database
 * calls go to the site's gateway. Only when .env.local asks for it, and never
 * in a production build.
 */
let devSiteReady: Promise<void> | undefined;
function devSite(): Promise<void> | undefined {
	if (!process.env.AE_DEV_SITE && !process.env.AE_DEV_SITE_KEY) return undefined;
	devSiteReady ??= import("@/lib/dev-site/local").then(({ installDevSite }) => installDevSite());
	return devSiteReady;
}

/** Cloudflare Workers (HighLevel AI Studio runs the app there): no disk, no process of its own. */
const ON_WORKERS = (globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent === "Cloudflare-Workers";

/**
 * Work that goes on after the response (`after()` in src/web/http.ts,
 * `waitUntil` from @vercel/functions): both ask the host to keep the request
 * alive through `globalThis[Symbol.for("@vercel/request-context")]`. Vercel
 * puts its own reader there before any of this loads, and it is left alone.
 * Any other host that hands a `waitUntil` over with the request (Workers,
 * through Nitro: without it the runtime drops the work the moment the
 * response is sent) gets a reader of ours, which answers with the `waitUntil`
 * of the request being served. On Workers that work has 30 seconds.
 */
type KeepAlive = (promise: Promise<unknown>) => void;
const REQUEST_CONTEXT = Symbol.for("@vercel/request-context");
const keepAlive = new AsyncLocalStorage<{ waitUntil?: KeepAlive }>();
// The search store sets each request's account with the same class (lib/source/store/server-context.ts).
provideAsyncLocalStorage(AsyncLocalStorage);
installStoreBilling();

function hostWaitUntil(request: Request): KeepAlive | undefined {
	const given = request as Request & {
		waitUntil?: KeepAlive;
		runtime?: { cloudflare?: { context?: { waitUntil?: KeepAlive } } };
	};
	const context = given.runtime?.cloudflare?.context;
	if (typeof context?.waitUntil === "function") return (promise) => context.waitUntil?.(promise);
	if (typeof given.waitUntil === "function") return (promise) => given.waitUntil?.(promise);
	return undefined;
}

/**
 * The person a request's session cookie names, read here so everything the
 * request does in the search store reaches their namespaces and nobody
 * else's. A request with no session (an agent's key, a worker's token) sets
 * its account where it learns whose work it is.
 *
 * Called once the environment is ready (`answer`), never around it: the cookie
 * names the database it was made for, and on AI Studio that address is only in
 * `process.env` after prepareServerEnv. Read a step earlier, the first request
 * of every new server instance had no account, and its store work was refused
 * (seen on the live site 2026-12-25).
 */
function withSessionStoreAccount<T>(request: Request, run: () => Promise<T>): Promise<T> {
	const header = request.headers.get("cookie") ?? "";
	if (!header.includes(`${SESSION_COOKIE}=`)) return run();
	let userId: string | null = null;
	for (const part of header.split(";")) {
		const at = part.indexOf("=");
		if (at > 0 && part.slice(0, at).trim() === SESSION_COOKIE) {
			try {
				userId = readSessionCookie(decodeURIComponent(part.slice(at + 1).trim()));
			} catch {
				userId = null;
			}
			break;
		}
	}
	return userId ? withStoreAccount(userId, run) : run();
}

/**
 * Every request runs inside a store, with the host's `waitUntil` when it has
 * one: `after()` tells a request (schedule the work) from a script or a test
 * (it throws, and the caller runs the work now) by whether there is a store.
 */
function withKeepAlive<T>(request: Request, run: () => T): T {
	const globals = globalThis as Record<symbol, unknown>;
	globals[REQUEST_CONTEXT] ??= { get: () => keepAlive.getStore() };
	return keepAlive.run({ waitUntil: hostWaitUntil(request) }, run);
}

/**
 * Workers refuses to start a timer while a module is loading, and a module
 * first imported in the middle of a request counts as loading. Packages
 * written for Node start a clean-up timer there (did-auth-challenge, under
 * @agentcash/router, sweeps its nonce map every minute), and the refusal
 * fails every request to the route that imports them. Such a timer only
 * tidies memory, and an instance here is short-lived, so it is dropped: the
 * caller gets a timer that never fires. A timer started while a request is
 * being answered is untouched.
 */
if (ON_WORKERS) {
	const start = globalThis.setInterval;
	type Inert = { ref(): Inert; unref(): Inert; hasRef(): boolean; refresh(): Inert; close(): Inert };
	const inert: Inert = { ref: () => inert, unref: () => inert, hasRef: () => false, refresh: () => inert, close: () => inert };
	let told = false;
	(globalThis as { setInterval: unknown }).setInterval = (...args: Parameters<typeof setInterval>) => {
		try {
			return start(...args);
		} catch (err) {
			if (!/global scope/i.test(String((err as Error)?.message))) throw err;
			if (!told) {
				told = true;
				console.warn("[workers] an interval timer set while a module was loading was dropped", new Error().stack);
			}
			return inert;
		}
	};
}

/** What proxy.ts never looks at: built files, images, and the dev server's own paths. */
const SKIP = /^\/(assets\/|_build\/|@|node_modules\/|src\/|favicon\.ico$)|\.(?:svg|png|jpg|jpeg|gif|webp)$/;

/**
 * Rewrites proxy.ts asks for whose destination is a page. The router makes
 * the same rewrite itself (src/router.tsx), in the browser as well, so the
 * page that hydrates is the page the server sent. The request goes on as it
 * came. Everything else proxy.ts rewrites to is a server route, answered here.
 */
function isPageRewrite(pathname: string): boolean {
	return (
		pathname === "/guest" ||
		pathname === "/login" ||
		pathname === "/workspace" ||
		pathname.startsWith("/workspace/")
	);
}

function withHeaders(request: Request, url: string, headers: Headers | undefined): Request {
	if (!headers && url === request.url) return request;
	const hasBody = request.method !== "GET" && request.method !== "HEAD";
	return new Request(url, {
		method: request.method,
		headers: headers ?? request.headers,
		body: hasBody ? request.body : undefined,
		redirect: "manual",
		signal: request.signal,
		...(hasBody ? { duplex: "half" } : {}),
	} as RequestInit);
}

/**
 * A built file that is not there must never be cached. Built files are named
 * by their content and served for a year ("immutable"); while a new version
 * rolls out, a page from it can ask for a file the old one lacks, and a 404
 * carrying that header broke the page in that browser for good (seen
 * 2026-12-11: /admin stopped responding until the three files were fetched
 * again). Without it the next visit asks again and gets the file.
 *
 * AI Studio's own file layer answers /assets/* before this code, so there the
 * page itself recovers: lib/util/missing-asset-recovery.ts.
 */
function uncachedMiss(response: Response): Response {
	const out = copyOf(response);
	out.headers.set("cache-control", "no-store");
	return out;
}

/** The same response with headers that can be changed. Status and all are named: the server's own Response class does not survive being passed as the init. */
function copyOf(response: Response): Response {
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: new Headers(response.headers),
	});
}

/** What proxy.ts set on its own response (cookies, frame and CORS headers) goes on the real one. */
function carryHeaders(from: AppResponse, to: Response): Response {
	const extra: Array<[string, string]> = [];
	from.headers.forEach((value, key) => {
		if (key === MIDDLEWARE_NEXT_HEADER || key === MIDDLEWARE_REWRITE_HEADER) return;
		if (key === "set-cookie") return;
		extra.push([key, value]);
	});
	const cookies = from.headers.getSetCookie();
	if (extra.length === 0 && cookies.length === 0) return to;
	const out = copyOf(to);
	for (const [key, value] of extra) out.headers.set(key, value);
	for (const cookie of cookies) out.headers.append("set-cookie", cookie);
	return out;
}

/** The page headers its address asks for (src/site-rules.ts). */
function withPageHeaders(pathname: string, response: Response): Response {
	const entries = Object.entries(pageHeadersFor(pathname));
	if (entries.length === 0) return response;
	const out = copyOf(response);
	for (const [key, value] of entries) out.headers.set(key, value);
	return out;
}

/** The headers every response gets (src/site-rules.ts), on whatever answered. */
function withResponseHeaders(response: Response): Response {
	const entries = Object.entries(RESPONSE_HEADERS).filter(([key, value]) => response.headers.get(key) !== value);
	if (entries.length === 0) return response;
	let out: Response;
	try {
		out = copyOf(response);
	} catch {
		// A status a Response cannot be made with (a protocol switch): left as it is.
		return response;
	}
	for (const [key, value] of entries) out.headers.set(key, value);
	return out;
}

export default createServerEntry({
	async fetch(arrived, ...rest) {
		// From here on the request has the address the browser asked for (lib/auth/request-host.ts): behind a proxy that ends https it arrives as http.
		const request = withHeaders(arrived, requestPublicHref(arrived), undefined);
		// Links made for it name that address where the owner has named none (lib/site/app-origin.ts).
		return withAskedOrigin(new URL(request.url).origin, async () =>
			// Where the site passes its search store's cost on to users, the request's use is gathered and charged at its end (lib/store-billing).
			withResponseHeaders(await withKeepAlive(arrived, () => withStoreBilling(() => answer(request, ...rest), hostWaitUntil(arrived)))),
		);
	},
});

type Rest = Parameters<typeof handler.fetch> extends [Request, ...infer R] ? R : never;

async function answer(request: Request, ...rest: Rest): Promise<Response> {
	const url = new URL(request.url);
	const { pathname } = url;
	// Grouped secrets, switches and public values (lib/env/prepare.ts), before
	// anything reads the environment, static files and the session cookie included.
	prepareServerEnv(process.env);
	if (SKIP.test(pathname)) {
		const response = await handler.fetch(request, ...rest);
		return pathname.startsWith("/assets/") && response.status === 404 ? uncachedMiss(response) : response;
	}
	await repoFiles();
	await devSite();
	await storedSettings();
	// The site's own settings (lib/site/settings.ts), at most every 30 s.
	await refreshSiteSettings();
	// A signed-in person's request works in their own search store namespaces (lib/source/store/account.ts).
	return withSessionStoreAccount(request, () => route(request, url, ...rest));
}

/** The answer itself, once the environment, the settings and the person's store account are in place. */
async function route(request: Request, url: URL, ...rest: Rest): Promise<Response> {
	const { pathname } = url;
	const moved = redirectFor(pathname);
	if (moved) {
		return new Response(null, { status: 308, headers: { location: new URL(moved + url.search, url).href } });
	}

	// proxy.ts takes and returns the request and response of
	// src/web/http.ts. It also puts a
	// page's nonce on the request it passes on (`x-nonce`, read by
	// src/router.tsx for the SSR's scripts) and the content policy naming it
	// on its response, which carryHeaders below copies onto the real one.
	const runProxy = proxy as unknown as (request: AppRequest) => Promise<AppResponse>;
	const verdict = await runProxy(new AppRequest(request.url, { method: request.method, headers: request.headers }));

	const rewrite = verdict.headers.get(MIDDLEWARE_REWRITE_HEADER);
	if (rewrite) {
		const dest = new URL(rewrite, request.url);
		const target = isPageRewrite(dest.pathname) ? request.url : dest.href;
		const response = await handler.fetch(withHeaders(request, target, verdict.requestHeaders), ...rest);
		return withPageHeaders(pathname, carryHeaders(verdict, response));
	}
	if (verdict.headers.has(MIDDLEWARE_NEXT_HEADER)) {
		// A public address answered by a server route with another path.
		const routed = rewriteFor(pathname);
		const target = routed ? new URL(routed + url.search, url).href : request.url;
		const response = await handler.fetch(withHeaders(request, target, verdict.requestHeaders), ...rest);
		return withPageHeaders(pathname, carryHeaders(verdict, response));
	}
	// A redirect, a 403/404, or a CORS preflight: proxy.ts's own answer.
	return verdict;
}
