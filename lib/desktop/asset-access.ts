/**
 * Who the desktop app's loopback asset server answers (desktop/src/assets.ts).
 *
 * The server holds model and font files, the user's library media, and the
 * doors to FFmpeg, captions and the language model. It listens on 127.0.0.1,
 * which every program and every browser tab on the computer can reach, so
 * "it is only loopback" is not a lock. Two things are decided here for each
 * request: whether to answer at all, and which CORS headers to send, since
 * those decide whether a web page may read the answer.
 *
 * Pure, so the rules are tested without a server (test/asset-access.test.ts).
 * The app's two origins are passed in (desktop/src/origins.ts).
 */

/** Files that are the same for everyone and public on the network already: model weights and fonts. */
export const PUBLIC_FILE_PREFIXES: readonly string[] = ["/models/", "/fonts/"];

export type AssetCaller =
	/** The Host header is not this server's own address. */
	| "bad-host"
	/** No Origin header: a native program, a `<video>` or `<img>`, a navigation, the artifact helper. */
	| "no-origin"
	/** One of the app's two origins. */
	| "app"
	/** `Origin: null`: a request the session redirected here from another site, or a sandboxed frame. */
	| "opaque"
	/** Some other web page. */
	| "other";

export interface AssetAccessInput {
	/** The request's Host header. */
	host: string | null | undefined;
	/** The request's Origin header; absent is not the same as the string "null". */
	origin: string | null | undefined;
	method: string | null | undefined;
	/** The path of the request, without the query, already normalised (`new URL(...).pathname`). */
	path: string;
	/** The port this server listens on. */
	port: number | string;
	/** The origins the app's window may show. */
	appOrigins: readonly string[];
}

export interface AssetAccess {
	/** False: answer `status` with `headers` and nothing else. */
	serve: boolean;
	/** 403 when refused; 200 stands for "go on to the route". */
	status: 200 | 403;
	caller: AssetCaller;
	/** Headers for the answer, whatever its status. Lower-case names. */
	headers: Record<string, string>;
}

/** True for a path under one of the public file routes. */
export function isPublicFilePath(path: string): boolean {
	return PUBLIC_FILE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Every answer differs by Origin, and model files are cached for a year: without
 * this a copy cached for one caller (no CORS headers) would be handed to another.
 */
const VARY: Record<string, string> = { vary: "origin" };

/**
 * The bundled editor is served with `Cross-Origin-Embedder-Policy: require-corp`,
 * so a `<video>` or `<img>` there may only show a file from
 * another origin that says it may be embedded. Embedding gives a page pixels on
 * screen, not bytes, and the private routes ask for a key besides.
 */
const EMBEDDABLE: Record<string, string> = { "cross-origin-resource-policy": "cross-origin" };

export function assetAccess(input: AssetAccessInput): AssetAccess {
	const method = (input.method ?? "GET").toUpperCase();
	const reading = method === "GET" || method === "HEAD";

	// 1. Host. A page on evil.example can point its own name at 127.0.0.1 after it
	// loads (DNS rebinding); the browser then treats this server as that page's
	// own origin and sends no Origin header on a GET. The one thing the page
	// cannot forge is the Host header, which still carries its name. Only this
	// server's own address is answered.
	const host = (input.host ?? "").trim().toLowerCase();
	const port = String(input.port);
	if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
		return { serve: false, status: 403, caller: "bad-host", headers: {} };
	}

	const origin = input.origin;

	// 2. No Origin header. Browsers leave it off only for a GET or HEAD made
	// without CORS (an element, a navigation), whose answer a page cannot read,
	// and for requests to the page's own origin, which rule 1 has settled.
	// Everything else without one is a program on this computer, which no
	// header could stop. The routes with private data ask for a per-launch key.
	if (origin === undefined || origin === null || origin === "") {
		return { serve: true, status: 200, caller: "no-origin", headers: { ...VARY, ...EMBEDDABLE } };
	}

	// 3. The app's own two origins: as before, with the origin named instead of
	// `*`. The private-network header is for the live site (https, public)
	// reaching this computer, and is sent to no one else.
	if (input.appOrigins.includes(origin)) {
		return {
			serve: true,
			status: 200,
			caller: "app",
			headers: {
				"access-control-allow-origin": origin,
				...VARY,
				"access-control-allow-methods": "GET,HEAD,POST,PUT,OPTIONS",
				// `*` does not stand for Authorization in the Fetch standard, and /stt, /media and /llm are sent it.
				"access-control-allow-headers": "*, authorization",
				"access-control-expose-headers": "*",
				"access-control-allow-private-network": "true",
				...EMBEDDABLE,
			},
		};
	}

	const publicFile = isPublicFilePath(input.path) && (reading || method === "OPTIONS");

	// 4. `Origin: null`. The app's session answers a Hugging Face or Google Fonts
	// request with a redirect to this server (`configureSession` in
	// desktop/src/main.ts). The request then has crossed two origins, and the
	// browser stops naming the page it came from: it sends `Origin: null`
	// (seen in the running app, Electron 45). A sandboxed frame and a `data:`
	// page send the same, so "null" says nothing about who is asking. It is
	// allowed to read the public files, which anyone can download from their
	// first address, and nothing else: no key route, no write, no
	// private-network header.
	if (origin === "null") {
		if (!publicFile) return { serve: false, status: 403, caller: "opaque", headers: { ...VARY } };
		return {
			serve: true,
			status: 200,
			caller: "opaque",
			headers: {
				"access-control-allow-origin": "null",
				...VARY,
				"access-control-allow-methods": "GET,HEAD",
				"access-control-allow-headers": "*",
				"access-control-expose-headers": "*",
				...EMBEDDABLE,
			},
		};
	}

	// 5. Any other web page. A public file is sent with no CORS headers, so the
	// browser refuses to let the page read it (and the page could have had it
	// from the network anyway). Anything else is refused before a handler runs:
	// a POST or PUT has its effect whether or not the answer can be read.
	if (publicFile) return { serve: true, status: 200, caller: "other", headers: { ...VARY } };
	return { serve: false, status: 403, caller: "other", headers: { ...VARY } };
}
