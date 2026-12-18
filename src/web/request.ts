/**
 * The headers and cookies of the request being answered: `headers()` and
 * `cookies()`. Server only: it reads the request Start is
 * answering, so it works in a server function, a server route and anything
 * they call.
 */
import {
	type CookieOptions,
	cookieFromArgs,
	parseCookieHeader,
	type RequestCookie,
	type ResponseCookie,
} from "./http";

/**
 * Start's request reader, loaded when first asked for: the package is ESM
 * only, and code that merely imports this file (a unit test of a module that
 * can read cookies) must not need it loaded.
 */
const start = () => import("@tanstack/react-start/server");

export async function headers(): Promise<Headers> {
	const { getRequestHeaders } = await start();
	return getRequestHeaders() as unknown as Headers;
}

export async function cookies() {
	const { getRequestHeaders, setCookie: setResponseCookie } = await start();
	const requestHeaders = getRequestHeaders() as unknown as Headers;
	const map = parseCookieHeader(requestHeaders.get("cookie"));
	const store = {
		get(name: string): RequestCookie | undefined {
			const value = map.get(name);
			return value === undefined ? undefined : { name, value };
		},
		getAll(): RequestCookie[] {
			return [...map].map(([name, value]) => ({ name, value }));
		},
		has(name: string): boolean {
			return map.has(name);
		},
		set(...args: [string, string, CookieOptions?] | [ResponseCookie]) {
			const { name, value, ...options } = cookieFromArgs(args);
			map.set(name, value);
			setResponseCookie(name, value, {
				path: "/",
				...options,
				expires: options.expires === undefined ? undefined : new Date(options.expires),
			} as Parameters<typeof setResponseCookie>[2]);
			return store;
		},
		delete(name: string) {
			map.delete(name);
			setResponseCookie(name, "", { path: "/", expires: new Date(0) });
			return store;
		},
	};
	return store;
}

/** The request being answered, or null outside one (a unit test, a script). */
export async function currentRequest(): Promise<Request | null> {
	try {
		const { getRequest } = await start();
		return (getRequest() as Request | undefined) ?? null;
	} catch {
		return null;
	}
}

/** Preview mode. This app never turns it on. */
export async function draftMode() {
	return { isEnabled: false, enable() {}, disable() {} };
}
