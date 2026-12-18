/**
 * Every request a tool server connection sends goes through here. The address was typed by a
 * person and everything after it (metadata addresses, a token endpoint, a redirect) is the word
 * of a server we do not know, so each request is treated as going to a hostile network:
 *
 * - https only, at every address. The desktop app alone may name plain-http addresses
 *   (`plainHttp`): a program on the same computer or a device on the home network, which it
 *   reaches through its own checked requests (lib/desktop/node/tool-server-client.ts).
 * - Public hosts only, and the request is sent to the address that was checked
 *   (requestPublicUrl, lib/rss/public-url.ts).
 * - A redirect is answered, never followed here. The MCP SDK follows one only within the same
 *   origin, by asking again through this same guard.
 * - The connection's secret headers are added only to requests whose origin is the saved
 *   server's origin. Nothing the caller passes can send them elsewhere.
 * - GET and POST only. No listening stream is opened: a GET to the server's own address is
 *   answered 405 here without a request, which the SDK reads as "no stream offered".
 * - Each answer is cut off at `maxBytes`, counted as it arrives.
 * - At most `maxRequests` requests per operation, all under one deadline (`signal`).
 *
 * Server only, or the desktop app's main process. Imports are relative: the desktop app's
 * build has no `@/` alias.
 */
import { PublicUrlRefused, type PublicRequestInit, requestPublicUrl } from "../rss/public-url";

export type ToolServerFailure =
	| "refused"
	| "unreachable"
	| "timeout"
	| "too_large"
	| "unauthorized"
	| "forbidden"
	| "protocol"
	| "tool_missing"
	| "invalid_request";

/** A failure talking to a tool server, with a sentence a person can read. Never carries a secret. */
export class ToolServerError extends Error {
	readonly code: ToolServerFailure;
	constructor(code: ToolServerFailure, message: string) {
		super(message);
		this.name = "ToolServerError";
		this.code = code;
	}
}

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;
export type PublicRequest = (url: string | URL, init?: PublicRequestInit) => Promise<Response>;

/** The most bytes one answer from a tool server may be (a tool result can carry a picture). */
export const TOOL_SERVER_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** The most bytes of one OAuth or metadata answer. */
export const TOOL_SERVER_MAX_METADATA_BYTES = 256 * 1024;
/** The most bytes we send in one request (a tool's arguments). */
export const TOOL_SERVER_MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_MAX_REQUESTS = 16;

export interface GuardedFetchOptions {
	/** The deadline for the whole operation. */
	signal: AbortSignal;
	maxBytes: number;
	maxRequests?: number;
	/** The saved server's origin and the headers that sign in to it. Sent nowhere else. */
	credentials?: { origin: string; headers: Record<string, string> };
	/** The server's own address: a GET there (the SDK's listening stream) is answered 405 here. */
	noStreamUrl?: string;
	/** One checked request. requestPublicUrl unless a test or the desktop app gives its own. */
	request?: PublicRequest;
	/**
	 * Which plain-http addresses may be asked. None unless this is given: the desktop app passes
	 * its rule for a program on this computer or a device on the home network, and its own
	 * `request`, which checks the address again before anything is sent.
	 */
	plainHttp?: (url: URL) => boolean;
}

export interface GuardedFetch {
	fetch: FetchLike;
	/** Rejects when an answer went over `maxBytes`, so a caller waiting on a stream stops waiting. */
	failure: Promise<never>;
	/** What was seen on the way, for saying why a call failed. */
	seen: { requests: number; unauthorized: boolean; wwwAuthenticate: string | null; lastStatus: number | null };
}

const NULL_BODY = new Set([101, 204, 205, 304]);

function headerRecord(init: RequestInit | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!init?.headers) return out;
	new Headers(init.headers as HeadersInit).forEach((value, key) => {
		out[key] = value;
	});
	return out;
}

function bodyOf(init: RequestInit | undefined, headers: Record<string, string>): string | Uint8Array | undefined {
	const body = init?.body;
	if (body === undefined || body === null) return undefined;
	if (typeof body === "string") return body;
	if (body instanceof URLSearchParams) {
		if (!headers["content-type"]) headers["content-type"] = "application/x-www-form-urlencoded";
		return body.toString();
	}
	if (body instanceof Uint8Array) return body;
	throw new ToolServerError("protocol", "That request body cannot be sent to a tool server.");
}

export function guardedFetch(opts: GuardedFetchOptions): GuardedFetch {
	const request = opts.request ?? requestPublicUrl;
	const maxRequests = opts.maxRequests ?? DEFAULT_MAX_REQUESTS;
	const seen: GuardedFetch["seen"] = { requests: 0, unauthorized: false, wwwAuthenticate: null, lastStatus: null };
	let fail: (err: Error) => void = () => {};
	const failure = new Promise<never>((_, reject) => {
		fail = reject;
	});
	// Nobody may be waiting on it: a rejection with no listener is not an error of the process.
	failure.catch(() => {});

	const noStream = opts.noStreamUrl ? new URL(opts.noStreamUrl).toString() : null;
	// Whose 401 means "the sign-in was refused": the tool server's own, not an authorization server's.
	const serverOrigin = opts.credentials?.origin ?? (noStream ? new URL(noStream).origin : null);

	const fetchImpl: FetchLike = async (input, init) => {
		let url: URL;
		try {
			url = new URL(String(input));
		} catch {
			throw new ToolServerError("refused", "The server gave an address that is not one.");
		}
		if (url.protocol !== "https:" && !(url.protocol === "http:" && opts.plainHttp?.(url) === true)) {
			throw new ToolServerError("refused", "Only https addresses are used for a tool server.");
		}
		const method = (init?.method ?? "GET").toUpperCase();
		if (method === "GET" && noStream && url.toString() === noStream) {
			return new Response(null, { status: 405, statusText: "Method Not Allowed" });
		}
		if (method !== "GET" && method !== "POST") {
			return new Response(null, { status: 405, statusText: "Method Not Allowed" });
		}
		if (seen.requests >= maxRequests) throw new ToolServerError("protocol", "The tool server asked for too many requests.");
		seen.requests += 1;

		const headers = headerRecord(init);
		const body = bodyOf(init, headers);
		const size = typeof body === "string" ? Buffer.byteLength(body) : (body?.byteLength ?? 0);
		if (size > TOOL_SERVER_MAX_REQUEST_BYTES) throw new ToolServerError("invalid_request", "That is too much to send to a tool server in one call.");
		// The secret goes to the saved origin and to no other, whatever address the server named.
		if (opts.credentials && url.origin === opts.credentials.origin) {
			for (const [name, value] of Object.entries(opts.credentials.headers)) headers[name.toLowerCase()] = value;
		}
		headers["user-agent"] = "ActionEditor-ToolServer/1.0";
		const signal = init?.signal ? AbortSignal.any([opts.signal, init.signal]) : opts.signal;

		let res: Response;
		try {
			res = await request(url, { method, headers, ...(body !== undefined ? { body } : {}), signal });
		} catch (err) {
			if (err instanceof ToolServerError) throw err;
			if (err instanceof PublicUrlRefused) {
				throw new ToolServerError("refused", "That address is not a public one, so nothing was sent to it.");
			}
			if (opts.signal.aborted) throw new ToolServerError("timeout", "The tool server took too long to answer.");
			throw new ToolServerError("unreachable", "The tool server could not be reached.");
		}
		seen.lastStatus = res.status;
		if (res.status === 401 && (!serverOrigin || url.origin === serverOrigin)) {
			seen.unauthorized = true;
			seen.wwwAuthenticate = res.headers.get("www-authenticate");
		}
		const declared = Number(res.headers.get("content-length"));
		if (Number.isFinite(declared) && declared > opts.maxBytes) {
			await res.body?.cancel().catch(() => {});
			const err = new ToolServerError("too_large", "The tool server's answer was too large to read.");
			fail(err);
			throw err;
		}
		if (!res.body || NULL_BODY.has(res.status)) {
			return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
		}
		let total = 0;
		const counted = res.body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					total += chunk.byteLength;
					if (total > opts.maxBytes) {
						const err = new ToolServerError("too_large", "The tool server's answer was too large to read.");
						fail(err);
						controller.error(err);
						return;
					}
					controller.enqueue(chunk);
				},
			}),
		);
		return new Response(counted, { status: res.status, statusText: res.statusText, headers: res.headers });
	};

	return { fetch: fetchImpl, failure, seen };
}
