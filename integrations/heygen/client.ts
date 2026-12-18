/**
 * One way to call HeyGen's v3 API with a person's own key, and one place where its errors become
 * a `ProviderError`. v1 and v2 were retired on 2026-10-31: every path here starts with /v3.
 *
 * The key travels only in the `X-Api-Key` header. It is never put in a URL, a body or a message.
 */
import { type FetchLike, ProviderError, type ProviderErrorCode, type ProviderSecrets } from "@/lib/generators/types";

export const HEYGEN_BASE = "https://api.heygen.com";

const TIMEOUT_MS = 30_000;

/** A success answer: `data`, and on lists `has_more` + `next_token`. */
export interface HeygenEnvelope<T> {
	data: T;
	has_more?: boolean;
	next_token?: string | null;
}

export interface HeygenCall {
	method?: "GET" | "POST";
	/** Starts with /v3/. Ids in it are already encoded by the caller (`seg()`). */
	path: string;
	query?: Record<string, string | number | undefined>;
	body?: unknown;
	/** Sent as `Idempotency-Key` on creates. */
	idempotencyKey?: string;
}

/** One path segment, safe to put in a URL. */
export function seg(id: string): string {
	return encodeURIComponent(id);
}

export function apiKeyOf(secrets: ProviderSecrets): string {
	const key = typeof secrets?.apiKey === "string" ? secrets.apiKey.trim() : "";
	if (!key) throw new ProviderError("bad_key", "Enter your HeyGen API key.");
	return key;
}

/** 403 codes that say "this key or account may not do this one thing", not "this key is refused". */
const NOT_ALLOWED_CODES = new Set(["insufficient_api_key_scope", "resource_access_denied", "api_endpoint_disabled"]);

function vendorError(json: unknown): { code: string; message: string; param: string } {
	const root = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
	const err = root.error;
	if (err && typeof err === "object") {
		const e = err as Record<string, unknown>;
		return {
			code: typeof e.code === "string" ? e.code : "",
			message: typeof e.message === "string" ? e.message : "",
			param: typeof e.param === "string" ? e.param : "",
		};
	}
	const message = typeof err === "string" ? err : typeof root.message === "string" ? root.message : "";
	return { code: typeof root.code === "string" ? root.code : "", message, param: "" };
}

/**
 * The one mapping from a HeyGen failure to core's words.
 * 401 → bad_key. 403 → bad_key, except the three codes that mean the key is fine but may not do
 * this (a scope it was not given, someone else's resource, a disabled endpoint) → unsupported.
 * 402 → no_credit. 404 → not_found. 410 (a retired endpoint) → unsupported. 429 → rate_limited.
 * 409 (the same request is still in flight) and 5xx → unavailable. Any other 4xx → invalid_request.
 */
export function heygenError(status: number, json: unknown, retryAfter: string | null, key = ""): ProviderError {
	const v = vendorError(json);
	const said = scrub(v.message, key).slice(0, 400);
	const tail = said ? ` HeyGen said: ${said}` : "";
	let code: ProviderErrorCode;
	let message: string;
	if (status === 401) {
		code = "bad_key";
		message = `HeyGen refused this API key.${tail}`;
	} else if (status === 403 && NOT_ALLOWED_CODES.has(v.code)) {
		code = "unsupported";
		message = said || "This HeyGen API key is not allowed to do that.";
	} else if (status === 403) {
		code = "bad_key";
		message = `HeyGen refused this API key.${tail}`;
	} else if (status === 402) {
		code = "no_credit";
		message = `This HeyGen account cannot pay for that. API credits are bought separately from a HeyGen web plan.${tail}`;
	} else if (status === 404) {
		code = "not_found";
		message = said || "HeyGen could not find that.";
	} else if (status === 410) {
		code = "unsupported";
		message = said || "HeyGen has retired that endpoint.";
	} else if (status === 429) {
		code = "rate_limited";
		const secs = Number(retryAfter);
		message =
			Number.isFinite(secs) && secs > 0
				? `HeyGen is limiting requests. Try again in ${Math.ceil(secs)} seconds.`
				: "HeyGen is limiting requests. Try again in a moment.";
	} else if (status === 409 || status >= 500) {
		code = "unavailable";
		message = `HeyGen could not take the request just now. Try again in a moment.${status === 409 ? tail : ""}`;
	} else {
		code = "invalid_request";
		message = said ? (v.param ? `${said} (${v.param})` : said) : "HeyGen refused the request.";
	}
	return new ProviderError(code, message, status);
}

function scrub(text: string, key: string): string {
	return key ? text.split(key).join("***") : text;
}

/** Call HeyGen and return the whole answer (`data`, and the paging fields on a list). */
export async function heygenCall<T = unknown>(
	secrets: ProviderSecrets,
	call: HeygenCall,
	fetchImpl: FetchLike = fetch,
): Promise<HeygenEnvelope<T>> {
	const key = apiKeyOf(secrets);
	const url = new URL(call.path, HEYGEN_BASE);
	for (const [name, value] of Object.entries(call.query ?? {})) {
		if (value !== undefined && value !== "") url.searchParams.set(name, String(value));
	}
	const headers: Record<string, string> = { "X-Api-Key": key, Accept: "application/json" };
	if (call.body !== undefined) headers["Content-Type"] = "application/json";
	if (call.idempotencyKey) headers["Idempotency-Key"] = call.idempotencyKey;

	let res: Response;
	let text: string;
	try {
		res = await fetchImpl(url.toString(), {
			method: call.method ?? "GET",
			headers,
			body: call.body === undefined ? undefined : JSON.stringify(call.body),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		text = await res.text();
	} catch {
		// A refused connection, a dropped one or the timeout. Nothing of the error is passed on.
		throw new ProviderError("unavailable", "HeyGen did not answer. Try again in a moment.");
	}
	let json: unknown = null;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = null;
	}
	if (!res.ok) throw heygenError(res.status, json, res.headers.get("retry-after"), key);
	if (!json || typeof json !== "object") {
		throw new ProviderError("unavailable", "HeyGen sent an answer that could not be read.", res.status);
	}
	return json as HeygenEnvelope<T>;
}

/** Call HeyGen and return `data`. */
export async function heygenData<T = unknown>(secrets: ProviderSecrets, call: HeygenCall, fetchImpl?: FetchLike): Promise<T> {
	return (await heygenCall<T>(secrets, call, fetchImpl)).data;
}

// ── Small readers for vendor JSON, shared by the other files ─────────────────

export type Json = Record<string, unknown>;

export function obj(v: unknown): Json {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}

export function str(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v : undefined;
}

export function num(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function list(v: unknown): unknown[] {
	return Array.isArray(v) ? v : [];
}

/** HeyGen's unix seconds as an ISO date. */
export function isoFromUnix(v: unknown): string | undefined {
	const n = num(v);
	return n && n > 0 ? new Date(n * 1000).toISOString() : undefined;
}

const MIME_BY_EXT: Record<string, string> = {
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
};

/** The file extension of a URL's path or of a file name, lower case, or "". */
export function extOf(urlOrName: string): string {
	let path = urlOrName;
	try {
		path = new URL(urlOrName).pathname;
	} catch {
		// a bare file name
	}
	const m = /\.([A-Za-z0-9]{2,5})$/.exec(path);
	return m ? m[1].toLowerCase() : "";
}

/** A mime type read from a URL's (or name's) extension; `fallback` when it has none we know. */
export function mimeFrom(urlOrName: string | undefined, fallback: string): string {
	return (urlOrName && MIME_BY_EXT[extOf(urlOrName)]) || fallback;
}
