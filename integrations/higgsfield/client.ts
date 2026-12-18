/**
 * One way to call Higgsfield's API with a person's own key, and one place where its errors become
 * a `ProviderError`.
 *
 * A credential is two values, a key ID and a key secret, sent as `Authorization: Key <id>:<secret>`
 * (docs.higgsfield.ai/docs/authentication; "Do not use a Bearer token"). They travel only in that
 * header, and only to api.higgsfield.ai: never in a URL, a body or a message.
 */
import { type FetchLike, ProviderError, type ProviderErrorCode, type ProviderSecrets } from "@/lib/generators/types";

export const HIGGSFIELD_BASE = "https://api.higgsfield.ai";
const API_HOST = "api.higgsfield.ai";

const TIMEOUT_MS = 30_000;

/**
 * The key ID and secret from what was stored. The Console's code samples show the pair as one
 * string, `KEY_ID:KEY_SECRET`, so a person may paste that whole string into either box: it is
 * split here.
 */
export function credentialsOf(secrets: ProviderSecrets): { id: string; secret: string } {
	let id = typeof secrets?.keyId === "string" ? secrets.keyId.trim() : "";
	let secret = typeof secrets?.keySecret === "string" ? secrets.keySecret.trim() : "";
	if (id.includes(":")) {
		const at = id.indexOf(":");
		const pasted = id.slice(at + 1);
		id = id.slice(0, at);
		if (!secret || secret.includes(":")) secret = pasted;
	}
	if (id && secret.startsWith(`${id}:`)) secret = secret.slice(id.length + 1);
	if (!id || !secret || /\s/.test(id) || /\s/.test(secret)) {
		throw new ProviderError("bad_key", "Enter your Higgsfield key ID and key secret.");
	}
	return { id, secret };
}

export function authHeader(secrets: ProviderSecrets): string {
	const { id, secret } = credentialsOf(secrets);
	return `Key ${id}:${secret}`;
}

/**
 * Headers for downloading a result file. Higgsfield's docs do not say whether output URLs need
 * the key (the samples are plain CDN addresses; the API Terms call media URLs "access-controlled").
 * The key is added only when the file sits on the API host itself, the one place it is already
 * sent. A file on any other host is fetched with no credential.
 */
export function downloadHeaders(url: string, secrets: ProviderSecrets): Record<string, string> | undefined {
	try {
		const u = new URL(url);
		if (u.protocol === "https:" && u.hostname === API_HOST) return { Authorization: authHeader(secrets) };
	} catch {
		// Not an address: nothing to add.
	}
	return undefined;
}

export interface HiggsfieldCall {
	method?: "GET" | "POST";
	/** Starts with "/". Ids in it are encoded by the caller (`seg()`); a model id is a path from our own table. */
	path: string;
	query?: Record<string, string | number | undefined>;
	body?: unknown;
	headers?: Record<string, string>;
	/** A generation submit or its estimate: there a 403 without a key code means the balance is too low. */
	spends?: boolean;
	/** The answer may have no body (cancel answers 202 with none). */
	emptyOk?: boolean;
	/** A shorter wait than the usual 30 seconds, for a call that shares a budget with others. */
	timeoutMs?: number;
}

/** One path segment, safe to put in a URL. */
export function seg(id: string): string {
	// "." and ".." survive encoding and would change the path.
	if (typeof id !== "string" || !id || /^\.+$/.test(id)) throw new ProviderError("not_found", "That is not a Higgsfield request id.");
	return encodeURIComponent(id);
}

interface VendorSaid {
	code: string;
	message: string;
	retryAfterSec?: number;
}

/**
 * Higgsfield's error bodies: `{"detail": "text"}`, `{"detail": {code, message,
 * retry_after_seconds}}`, a validation list in `detail` (its item shape is not documented;
 * `{loc, msg}` and plain strings are read), and for key states
 * `{"code": "api_key_expired", "detail": "text"}`.
 */
function vendorSaid(json: unknown): VendorSaid {
	const root = obj(json);
	const detail = root.detail;
	let code = str(root.code) ?? "";
	let message = str(root.message) ?? "";
	let retryAfterSec: number | undefined;
	if (typeof detail === "string") {
		message = detail;
	} else if (Array.isArray(detail)) {
		message = detail
			.map((entry) => {
				const e = obj(entry);
				const where = list(e.loc)
					.filter((part) => typeof part === "string" && part !== "body")
					.join(".");
				const msg = str(e.msg) ?? (typeof entry === "string" ? entry : "");
				return where && msg ? `${where}: ${msg}` : msg;
			})
			.filter(Boolean)
			.slice(0, 5)
			.join("; ");
	} else if (detail && typeof detail === "object") {
		const d = obj(detail);
		code = str(d.code) ?? code;
		message = str(d.message) ?? message;
		retryAfterSec = num(d.retry_after_seconds);
	}
	return { code, message, retryAfterSec };
}

function scrub(text: string, secrets: readonly string[]): string {
	let out = text;
	for (const value of secrets) if (value.length >= 4) out = out.split(value).join("***");
	return out.replace(/\s+/g, " ").trim().slice(0, 400);
}

const KEY_CODES = new Set(["api_key_expired", "api_key_disabled"]);

/**
 * The one mapping from a Higgsfield failure to core's words.
 * 401 → bad_key. 403 `api_key_expired` / `api_key_disabled` → bad_key. Any other 403 on a submit
 * or an estimate → no_credit (the docs: 403 is "Insufficient balance" there); elsewhere →
 * unsupported (the key works but may not do this: a protected feature). 404 → not_found.
 * 429 → rate_limited. 423 (model blocked for now) and 5xx → unavailable. Any other 4xx (400, 409,
 * 422) → invalid_request, with what Higgsfield said.
 */
export function higgsfieldError(
	status: number,
	json: unknown,
	retryAfter: string | null,
	opts: { spends?: boolean; secrets?: readonly string[] } = {},
): ProviderError {
	const v = vendorSaid(json);
	const said = scrub(v.message, opts.secrets ?? []);
	let code: ProviderErrorCode;
	let message: string;
	if (status === 401 || (status === 403 && KEY_CODES.has(v.code))) {
		code = "bad_key";
		message =
			v.code === "api_key_expired"
				? "This Higgsfield API key has expired. Make a new one in the Higgsfield Console."
				: v.code === "api_key_disabled"
					? "This Higgsfield API key is switched off. Turn it on in the Higgsfield Console, or make a new one."
					: "Higgsfield refused this key ID and secret.";
	} else if (status === 403 && opts.spends) {
		code = "no_credit";
		message = "This Higgsfield account's API balance is too low. Add funds in the Higgsfield Console; a subscription to the Higgsfield app does not include API use.";
	} else if (status === 403) {
		code = "unsupported";
		message = said || "This Higgsfield key is not allowed to do that.";
	} else if (status === 404) {
		code = "not_found";
		message = said || "Higgsfield could not find that for this account.";
	} else if (status === 429) {
		code = "rate_limited";
		const secs = v.retryAfterSec ?? Number(retryAfter);
		const wait = Number.isFinite(secs) && secs > 0 ? ` Try again in ${Math.ceil(secs)} seconds.` : " Try again in a moment.";
		message = v.code === "account_queue_full" ? `Too many Higgsfield generations are waiting in this account.${wait}` : `Higgsfield is limiting requests.${wait}`;
	} else if (status === 423 || status >= 500) {
		code = "unavailable";
		message = status === 423 ? "Higgsfield has blocked this model for now. Try again later or pick another." : "Higgsfield could not take the request just now. Try again in a moment.";
	} else {
		code = "invalid_request";
		message = said || "Higgsfield refused the request.";
	}
	return new ProviderError(code, message, status);
}

/** Call Higgsfield and return the parsed JSON answer (null for an empty one, when `emptyOk`). */
export async function higgsfieldCall(secrets: ProviderSecrets, call: HiggsfieldCall, fetchImpl: FetchLike = fetch): Promise<unknown> {
	const { id, secret } = credentialsOf(secrets);
	const url = new URL(call.path, HIGGSFIELD_BASE);
	for (const [name, value] of Object.entries(call.query ?? {})) {
		if (value !== undefined && value !== "") url.searchParams.set(name, String(value));
	}
	const headers: Record<string, string> = { ...(call.headers ?? {}), Authorization: `Key ${id}:${secret}`, Accept: "application/json" };
	if (call.body !== undefined) headers["Content-Type"] = "application/json";

	let res: Response;
	let text: string;
	try {
		res = await fetchImpl(url.toString(), {
			method: call.method ?? "GET",
			headers,
			body: call.body === undefined ? undefined : JSON.stringify(call.body),
			signal: AbortSignal.timeout(Math.min(TIMEOUT_MS, call.timeoutMs ?? TIMEOUT_MS)),
		});
		text = await res.text();
	} catch {
		// A refused connection, a dropped one or the timeout. Nothing of the error is passed on.
		throw new ProviderError("unavailable", "Higgsfield did not answer. Try again in a moment.");
	}
	let json: unknown = null;
	try {
		json = text ? JSON.parse(text) : null;
	} catch {
		json = null;
	}
	if (!res.ok) throw higgsfieldError(res.status, json, res.headers.get("retry-after"), { spends: call.spends, secrets: [secret, id] });
	if (json === null && !call.emptyOk) {
		throw new ProviderError("unavailable", "Higgsfield sent an answer that could not be read.", res.status);
	}
	return json;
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

/** A public https address no longer than Higgsfield takes (2,083 characters), or undefined. */
export function httpsUrl(v: unknown): string | undefined {
	if (typeof v !== "string") return undefined;
	const value = v.trim();
	if (!value || value.length > 2083) return undefined;
	try {
		return new URL(value).protocol === "https:" ? value : undefined;
	} catch {
		return undefined;
	}
}
