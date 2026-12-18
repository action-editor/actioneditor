/**
 * The request and response classes the route handlers (app/**\/route.ts) and
 * proxy.ts are written against, and `after` for work that outlasts a reply.
 * They add cookies, a parsed URL, `json()`, `redirect()`, `rewrite()` and
 * `next()` to the web's own Request and Response; the methods have the shape
 * of Next.js's `next/server`, which the handlers were written for.
 */

export type CookieOptions = {
	domain?: string;
	expires?: Date | number;
	httpOnly?: boolean;
	maxAge?: number;
	path?: string;
	sameSite?: boolean | "lax" | "strict" | "none";
	secure?: boolean;
	partitioned?: boolean;
	priority?: "low" | "medium" | "high";
};

export type ResponseCookie = CookieOptions & { name: string; value: string };
export type RequestCookie = { name: string; value: string };

export function parseCookieHeader(header: string | null): Map<string, string> {
	const out = new Map<string, string>();
	if (!header) return out;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq < 0) continue;
		const name = part.slice(0, eq).trim();
		if (!name || out.has(name)) continue;
		let value = part.slice(eq + 1).trim();
		if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
		try {
			out.set(name, decodeURIComponent(value));
		} catch {
			out.set(name, value);
		}
	}
	return out;
}

export function serializeCookie(cookie: ResponseCookie): string {
	const parts = [`${cookie.name}=${encodeURIComponent(cookie.value)}`];
	parts.push(`Path=${cookie.path ?? "/"}`);
	if (cookie.domain) parts.push(`Domain=${cookie.domain}`);
	if (cookie.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(cookie.maxAge)}`);
	if (cookie.expires !== undefined) {
		parts.push(`Expires=${new Date(cookie.expires).toUTCString()}`);
	}
	if (cookie.httpOnly) parts.push("HttpOnly");
	if (cookie.secure) parts.push("Secure");
	if (cookie.sameSite) {
		const v = cookie.sameSite === true ? "strict" : cookie.sameSite;
		parts.push(`SameSite=${v[0].toUpperCase()}${v.slice(1)}`);
	}
	if (cookie.partitioned) parts.push("Partitioned");
	if (cookie.priority) parts.push(`Priority=${cookie.priority[0].toUpperCase()}${cookie.priority.slice(1)}`);
	return parts.join("; ");
}

/** `set(name, value, options)` or `set({ name, value, ...options })`. */
export function cookieFromArgs(
	args: [string, string, CookieOptions?] | [ResponseCookie],
): ResponseCookie {
	if (typeof args[0] === "string") {
		return { ...(args[2] ?? {}), name: args[0], value: args[1] as string };
	}
	return args[0];
}

class RequestCookies {
	private map: Map<string, string>;
	constructor(private headers: Headers) {
		this.map = parseCookieHeader(headers.get("cookie"));
	}
	get(name: string): RequestCookie | undefined {
		const value = this.map.get(name);
		return value === undefined ? undefined : { name, value };
	}
	getAll(): RequestCookie[] {
		return [...this.map].map(([name, value]) => ({ name, value }));
	}
	has(name: string): boolean {
		return this.map.has(name);
	}
	/** Changes what later readers of this request see (the Supabase session refresh does this). */
	set(...args: [string, string] | [RequestCookie]): this {
		const { name, value } = typeof args[0] === "string" ? { name: args[0], value: args[1] as string } : args[0];
		this.map.set(name, value);
		this.write();
		return this;
	}
	delete(name: string): boolean {
		const had = this.map.delete(name);
		this.write();
		return had;
	}
	private write() {
		this.headers.set(
			"cookie",
			[...this.map].map(([n, v]) => `${n}=${encodeURIComponent(v)}`).join("; "),
		);
	}
}

class ResponseCookies {
	private map = new Map<string, ResponseCookie>();
	constructor(private headers: Headers) {}
	get(name: string): ResponseCookie | undefined {
		return this.map.get(name);
	}
	getAll(): ResponseCookie[] {
		return [...this.map.values()];
	}
	has(name: string): boolean {
		return this.map.has(name);
	}
	set(...args: [string, string, CookieOptions?] | [ResponseCookie]): this {
		const cookie = cookieFromArgs(args);
		this.map.set(cookie.name, cookie);
		this.write();
		return this;
	}
	delete(nameOrOptions: string | (Omit<ResponseCookie, "value" | "expires">)): this {
		const base = typeof nameOrOptions === "string" ? { name: nameOrOptions } : nameOrOptions;
		return this.set({ ...base, value: "", expires: new Date(0) });
	}
	private write() {
		this.headers.delete("set-cookie");
		for (const cookie of this.map.values()) {
			this.headers.append("set-cookie", serializeCookie(cookie));
		}
	}
}

/** The request URL, with a `clone()`. */
export class AppURL extends URL {
	clone(): AppURL {
		return new AppURL(this.href);
	}
}

/**
 * Nitro's Node server (srvx) hands over a Request of its own making. It
 * passes `instanceof`, and the platform's constructor refuses it ("Cannot
 * read properties of undefined"). It keeps the platform's own under
 * `_request`, made the first time it is asked for; any other Request is
 * returned as it is.
 */
function platformRequest(input: Request): Request {
	const own = (input as Request & { _request?: unknown })._request;
	return own instanceof Request ? own : input;
}

export class AppRequest extends Request {
	readonly nextUrl: AppURL;
	readonly cookies: RequestCookies;

	constructor(input: Request | string | URL, init?: RequestInit) {
		// A body can only be passed on with duplex set, and only once.
		if (input instanceof Request) {
			super(platformRequest(input), init);
		} else {
			super(input, init?.body ? ({ ...init, duplex: "half" } as RequestInit) : init);
		}
		this.nextUrl = new AppURL(this.url);
		this.cookies = new RequestCookies(this.headers);
	}
}

const NEXT = "x-middleware-next";
const REWRITE = "x-middleware-rewrite";

type MiddlewareInit = ResponseInit & { request?: { headers?: Headers } | Request };

export class AppResponse<_Body = unknown> extends Response {
	readonly cookies: ResponseCookies;
	/** Request headers a proxy asked to be passed on (AppResponse.next / rewrite). */
	requestHeaders?: Headers;

	constructor(body?: BodyInit | null, init?: ResponseInit) {
		super(body, init);
		this.cookies = new ResponseCookies(this.headers);
	}

	static json<T>(data: T, init?: ResponseInit): AppResponse<T> {
		const headers = new Headers(init?.headers);
		if (!headers.has("content-type")) headers.set("content-type", "application/json");
		return new AppResponse<T>(JSON.stringify(data), { ...init, headers });
	}

	static redirect(url: string | URL, init?: number | ResponseInit): AppResponse {
		const status = typeof init === "number" ? init : (init?.status ?? 307);
		const headers = new Headers(typeof init === "object" ? init.headers : undefined);
		headers.set("location", String(url));
		return new AppResponse(null, { status, headers });
	}

	/** proxy.ts only: carry on to the route. src/server.ts reads the marker. */
	static next(init?: MiddlewareInit): AppResponse {
		const headers = new Headers(init?.headers);
		headers.set(NEXT, "1");
		const res = new AppResponse(null, { ...init, headers });
		res.requestHeaders = init?.request?.headers;
		return res;
	}

	/** proxy.ts only: answer this request with another path's response. */
	static rewrite(destination: string | URL, init?: MiddlewareInit): AppResponse {
		const headers = new Headers(init?.headers);
		headers.set(REWRITE, String(destination));
		const res = new AppResponse(null, { ...init, headers });
		res.requestHeaders = init?.request?.headers;
		return res;
	}
}

/**
 * Work that runs after the response is sent. The host keeps the request alive
 * for a promise handed to its waitUntil: on Workers the one src/server.ts
 * puts in the request's store (30 seconds there). On a plain Node server
 * there is none and the promise just runs.
 *
 * Outside a request (a script, a job, a unit test) it throws: nothing would
 * keep the work alive, so a caller that can run it now
 * catches this and does (lib/source/store/write.ts afterReply).
 */
export function after(task: Promise<unknown> | (() => unknown | Promise<unknown>)): void {
	const ctx = (globalThis as Record<symbol, unknown>)[Symbol.for("@vercel/request-context")] as
		| { get?: () => { waitUntil?: (p: Promise<unknown>) => void } | undefined }
		| undefined;
	const request = ctx?.get?.();
	if (!request) throw new Error("after() was called outside a request: there is no reply to run the work after.");
	const promise = Promise.resolve()
		.then(() => (typeof task === "function" ? task() : task))
		.catch((err) => console.error("[after] task failed", err));
	request.waitUntil?.(promise);
}

export const MIDDLEWARE_NEXT_HEADER = NEXT;
export const MIDDLEWARE_REWRITE_HEADER = REWRITE;
