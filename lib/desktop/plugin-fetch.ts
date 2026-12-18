/**
 * The rules for a request the desktop app makes for a plugin.
 *
 * A plugin's frame has no network. It asks, and the app's main process
 * sends the request, after deciding here:
 *
 * - **who may ask**: a plugin that is installed and switched on, for an
 *   address its manifest names and the user approved (`pluginFetchRefusal`,
 *   which asks `hostAllowed`). Asked from the main process's own records for
 *   every request and again for every redirect, so a call that goes round the
 *   editor's broker is refused all the same;
 * - **what it may send**: a short list of methods, no header a browser would
 *   not let a page set (`Host`, `Cookie`, `Origin`, …), a body that is text,
 *   bytes or a file the app holds (`pluginFetchRequest`);
 * - **where the connection may land**: a named host must not resolve to this
 *   computer or a private address (`connectAddresses`): the socket then opens
 *   to the address that was checked, not to a second lookup's answer;
 * - **how a redirect is followed**: by hand, five at most, each new address
 *   through every rule above (`nextHop`, `headersForHop`);
 * - **what comes back**: the status, the headers without cookies, and a body
 *   up to a size (`responseHeadersForPlugin`, `PLUGIN_FETCH_LIMITS`).
 *
 * Pure, and safe in the page and in Node: nothing but `URL`. The engine that
 * uses these is lib/desktop/node/plugin-fetch.ts. Tested in
 * test/plugin-fetch.test.ts.
 */
import { hostAllowed, networkTargetOf, PLUGIN_URL_MAX, type PluginManifest, type PluginNetworkTarget } from "./plugin-manifest";

export const PLUGIN_FETCH_LIMITS = {
	/** One request, from the lookup to the last byte of the answer. */
	timeoutMs: 30_000,
	/**
	 * A request that sends a file, or a download into the project: a large
	 * file cannot be held to 30 s in all, so the 30 s is counted from the last
	 * byte that moved, with this as the limit on the whole.
	 */
	streamTotalMs: 30 * 60_000,
	maxRedirects: 5,
	/**
	 * The answer a plugin's `fetch` may read: 25 MB. It reaches the plugin as
	 * one block of memory, copied from the app to the editor and from the
	 * editor to the plugin's frame, so it is sized for an API's answer or a
	 * picture. A video comes in through `media.add({ url })`, which goes to
	 * the disk and has its own limit.
	 */
	maxResponseBytes: 25 * 1024 * 1024,
	/** A body sent as text or bytes inside the call itself. Anything larger is a file the app holds. */
	maxInlineBodyBytes: 8 * 1024 * 1024,
	/** A file sent as a body: an export. As `PLUGIN_MEDIA_ADD_MAX_BYTES`. */
	maxFileBodyBytes: 4 * 1024 * 1024 * 1024,
	/** A file fetched into the project (`media.add({ url })`). */
	maxDownloadBytes: 2 * 1024 * 1024 * 1024,
	maxHeaders: 64,
	maxHeaderValueBytes: 8 * 1024,
	/** A file crosses between the editor and the app in pieces of this size. */
	chunkBytes: 4 * 1024 * 1024,
	/** Files the app holds for one plugin at once, and how long one may lie unused. */
	maxHeldFiles: 4,
	heldFileIdleMs: 10 * 60_000,
} as const;

export interface PluginFetchLimits {
	timeoutMs: number;
	streamTotalMs: number;
	maxRedirects: number;
	maxResponseBytes: number;
	maxInlineBodyBytes: number;
	maxFileBodyBytes: number;
	maxDownloadBytes: number;
	maxHeaders: number;
	maxHeaderValueBytes: number;
	chunkBytes: number;
	maxHeldFiles: number;
	heldFileIdleMs: number;
}

export const PLUGIN_FETCH_METHODS: readonly string[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

/** What a request's body may be once it reaches the main process. */
export type PluginFetchBody =
	| null
	| { kind: "text"; text: string }
	| { kind: "bytes"; bytes: Uint8Array }
	/** A file the app already holds for this plugin (`isHeldFileToken`): streamed from the disk. */
	| { kind: "file"; file: string };

export interface PluginFetchRequest {
	url: string;
	method: string;
	/** Names in lower case. */
	headers: Record<string, string>;
	body: PluginFetchBody;
}

export type PluginFetchRequestResult = { ok: true; request: PluginFetchRequest } | { ok: false; error: string };

// ---------------------------------------------------------------- headers

/**
 * The headers a page's own `fetch` may not set (the Fetch standard's
 * forbidden request headers), which a plugin may not set either: they say
 * who is asking, carry cookies, or belong to the connection.
 */
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
	"accept-charset",
	"accept-encoding",
	"access-control-request-headers",
	"access-control-request-method",
	"access-control-request-private-network",
	"connection",
	"content-length",
	"cookie",
	"cookie2",
	"date",
	"dnt",
	"expect",
	"forwarded",
	"host",
	"keep-alive",
	"origin",
	"referer",
	"set-cookie",
	"set-cookie2",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"via",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-real-ip",
]);

/** Headers that carry another method past a server's own checks. */
const METHOD_OVERRIDES: ReadonlySet<string> = new Set(["x-http-method", "x-http-method-override", "x-method-override"]);

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;

/** Whether a plugin may not set this header. Any case. */
export function isForbiddenHeader(name: string): boolean {
	const lower = name.toLowerCase();
	return FORBIDDEN_HEADERS.has(lower) || METHOD_OVERRIDES.has(lower) || lower.startsWith("proxy-") || lower.startsWith("sec-");
}

function byteLength(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			// A pair of code units is one character of four bytes.
			bytes += 4;
			i++;
		} else bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
	}
	return bytes;
}

/** The headers a plugin sent, names lower-cased, or why they cannot be sent. */
export function checkedHeaders(value: unknown, limits: Pick<PluginFetchLimits, "maxHeaders" | "maxHeaderValueBytes"> = PLUGIN_FETCH_LIMITS): { ok: true; headers: Record<string, string> } | { ok: false; error: string } {
	if (value === undefined || value === null) return { ok: true, headers: {} };
	if (typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "A request's headers are an object of names and values." };
	const entries = Object.entries(value as Record<string, unknown>);
	if (entries.length > limits.maxHeaders) return { ok: false, error: `A request can carry ${limits.maxHeaders} headers at most.` };
	const headers: Record<string, string> = Object.create(null) as Record<string, string>;
	for (const [name, raw] of entries) {
		if (!HEADER_NAME.test(name)) return { ok: false, error: "That is not a header's name." };
		const lower = name.toLowerCase();
		if (isForbiddenHeader(lower)) return { ok: false, error: `The header "${lower}" cannot be set by a plugin.` };
		if (typeof raw !== "string") return { ok: false, error: `The header "${lower}" needs text for its value.` };
		// A line break here would start a second header, or a second request.
		if (/[\r\n\0]/.test(raw)) return { ok: false, error: `The header "${lower}" has a line break in it.` };
		if (byteLength(raw) > limits.maxHeaderValueBytes) return { ok: false, error: `The header "${lower}" is too long.` };
		if (Object.hasOwn(headers, lower)) return { ok: false, error: `The header "${lower}" is set twice.` };
		headers[lower] = raw.trim();
	}
	return { ok: true, headers };
}

/** Answer headers a page's `fetch` never shows, which a plugin does not see either. */
const HIDDEN_RESPONSE_HEADERS: ReadonlySet<string> = new Set(["set-cookie", "set-cookie2"]);

/** The answer's headers as the plugin gets them: names in lower case, cookies left out, repeats joined. */
export function responseHeadersForPlugin(headers: Iterable<readonly [string, string]>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of headers) {
		const lower = name.toLowerCase();
		if (HIDDEN_RESPONSE_HEADERS.has(lower)) continue;
		out[lower] = Object.hasOwn(out, lower) ? `${out[lower]}, ${value}` : value;
	}
	return out;
}

// ---------------------------------------------------------------- the request

const HELD_FILE_TOKEN = /^[a-f0-9]{32}$/;

/** The name the app gives a file it holds for a plugin. Never a path. */
export function isHeldFileToken(value: unknown): value is string {
	return typeof value === "string" && HELD_FILE_TOKEN.test(value);
}

function bytesOf(value: unknown): Uint8Array | null {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	return null;
}

function checkedBody(value: unknown, method: string, limits: Pick<PluginFetchLimits, "maxInlineBodyBytes">): { ok: true; body: PluginFetchBody } | { ok: false; error: string } {
	if (value === undefined || value === null) return { ok: true, body: null };
	if (method === "GET" || method === "HEAD") return { ok: false, error: `A ${method} request cannot have a body.` };
	if (typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "That is not a body a request can carry." };
	const body = value as Record<string, unknown>;
	if (body.kind === "text") {
		if (typeof body.text !== "string") return { ok: false, error: "That is not a body a request can carry." };
		if (byteLength(body.text) > limits.maxInlineBodyBytes) return { ok: false, error: "The body is too large to send as text. Send it as a Blob." };
		return { ok: true, body: { kind: "text", text: body.text } };
	}
	if (body.kind === "bytes") {
		const bytes = bytesOf(body.bytes);
		if (!bytes) return { ok: false, error: "That is not a body a request can carry." };
		if (bytes.byteLength > limits.maxInlineBodyBytes) return { ok: false, error: "The body is too large to send in one piece." };
		return { ok: true, body: { kind: "bytes", bytes } };
	}
	if (body.kind === "file") {
		if (!isHeldFileToken(body.file)) return { ok: false, error: "That is not a file the app holds for this plugin." };
		return { ok: true, body: { kind: "file", file: body.file } };
	}
	return { ok: false, error: "That is not a body a request can carry." };
}

/**
 * A request as it arrives in the main process, from a page that is not
 * trusted to have checked anything: its shape, or why it is refused. Says
 * nothing yet about whether this plugin may reach the address
 * (`pluginFetchRefusal`).
 */
export function pluginFetchRequest(raw: unknown, limits: Pick<PluginFetchLimits, "maxHeaders" | "maxHeaderValueBytes" | "maxInlineBodyBytes"> = PLUGIN_FETCH_LIMITS): PluginFetchRequestResult {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "That is not a request." };
	const { url, method, headers, body } = raw as Record<string, unknown>;
	if (typeof url !== "string" || !url) return { ok: false, error: "A request needs an address." };
	if (url.length > PLUGIN_URL_MAX) return { ok: false, error: "The address is too long." };
	const verb = method === undefined || method === null ? "GET" : typeof method === "string" ? method.toUpperCase() : "";
	if (!PLUGIN_FETCH_METHODS.includes(verb)) return { ok: false, error: `A plugin's request is one of ${PLUGIN_FETCH_METHODS.join(", ")}.` };
	const checked = checkedHeaders(headers, limits);
	if (!checked.ok) return checked;
	const content = checkedBody(body, verb, limits);
	if (!content.ok) return content;
	return { ok: true, request: { url, method: verb, headers: checked.headers, body: content.body } };
}

// ---------------------------------------------------------------- who may ask

/** A plugin as the main process's own list has it. Never built from what a page sends. */
export interface PluginFetchParty {
	enabled: boolean;
	grants: readonly string[];
	manifest: Pick<PluginManifest, "permissions">;
}

export interface PluginFetchRefusal {
	/** `refused`: the user has not approved it. `failed`: it could not be a request at all. */
	code: "refused" | "failed";
	error: string;
}

function placeWords(url: URL): string {
	return url.port ? `${url.hostname} (port ${url.port})` : url.hostname;
}

/**
 * Why this plugin may not send a request to this address, or null when it
 * may. `party` is null for a plugin that is not installed. `reservedPorts`
 * are the ports the app itself listens on in this launch, beyond the fixed
 * ones the manifest module knows. `offline` is the app's offline test: only a
 * program on this computer is reached then.
 */
export function pluginFetchRefusal(input: { party: PluginFetchParty | null; url: string; reservedPorts?: readonly number[]; offline?: boolean }): PluginFetchRefusal | null {
	const { party } = input;
	if (!party) return { code: "refused", error: "That plugin is not installed." };
	if (!party.enabled) return { code: "refused", error: "That plugin is switched off." };
	let url: URL;
	try {
		url = new URL(input.url);
	} catch {
		return { code: "failed", error: "The request's address is not a URL." };
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return { code: "refused", error: "A plugin can only make https requests, or http ones to a program on this computer or a device on your home network." };
	if (url.username || url.password) return { code: "refused", error: "An address with a user name or a password in it is not allowed." };
	if (!hostAllowed(party.manifest, party.grants, url, input.reservedPorts ?? [])) {
		const target = networkTargetOf(url);
		if (!target && url.protocol === "http:") {
			return { code: "refused", error: `This plugin may not send a request to ${placeWords(url)}: http is only for a program on this computer or a device on your home network, and never for one of Action Editor's own ports.` };
		}
		return { code: "refused", error: `This plugin has no permission to send a request to ${placeWords(url)}.` };
	}
	const target = networkTargetOf(url);
	if (input.offline && target?.kind !== "local") return { code: "refused", error: "This computer is offline." };
	return null;
}

// ---------------------------------------------------------------- where the connection lands

export interface ResolvedAddress {
	address: string;
	family: number;
}

export type ConnectAddresses = { ok: true; addresses: { address: string; family: 4 | 6 }[]; port: number; tls: boolean } | { ok: false; error: string };

/**
 * The addresses a request's socket may open to, or why there are none.
 *
 * - A program on this computer: the loopback address the URL names, and no
 *   lookup (the name `localhost` is never asked of a resolver).
 * - A device on the home network: the address in the URL.
 * - A named host: every address the name resolved to (`resolved`), and every
 *   one must be public. A name that answers this computer, the home network
 *   or a cloud's metadata address is refused: that is how a public name is
 *   turned on the things behind the user's router (DNS rebinding). The caller
 *   then connects to these addresses and to no other.
 */
export function connectAddresses(
	url: URL,
	target: PluginNetworkTarget,
	resolved: readonly ResolvedAddress[] | null,
	isPrivateIp: (address: string) => boolean,
): ConnectAddresses {
	if (target.kind === "local") {
		const v6 = url.hostname === "[::1]";
		return { ok: true, addresses: [v6 ? { address: "::1", family: 6 } : { address: "127.0.0.1", family: 4 }], port: target.port, tls: false };
	}
	if (target.kind === "lan") return { ok: true, addresses: [{ address: target.host, family: 4 }], port: target.port, tls: false };
	if (!resolved || resolved.length === 0) return { ok: false, error: `${target.host} could not be found.` };
	const addresses: { address: string; family: 4 | 6 }[] = [];
	for (const record of resolved) {
		if (record.family !== 4 && record.family !== 6) return { ok: false, error: `${target.host} could not be found.` };
		if (isPrivateIp(record.address)) {
			return { ok: false, error: `${target.host} answers from this computer or a private network, so the request was not sent.` };
		}
		addresses.push({ address: record.address, family: record.family });
	}
	return { ok: true, addresses, port: 443, tls: true };
}

// ---------------------------------------------------------------- redirects

const REDIRECTS: readonly number[] = [301, 302, 303, 307, 308];

export type NextHop =
	/** Not a redirect: this is the answer. */
	| { kind: "answer" }
	| { kind: "follow"; url: string; method: string; keepBody: boolean; sameOrigin: boolean }
	| { kind: "refuse"; error: string };

/**
 * What to do with an answer: hand it over, or go where it points. `hop` is
 * how many redirects were followed before this answer. The new address is
 * only worked out here; whether the plugin may reach it is asked again by the
 * caller (`pluginFetchRefusal`), as for the first.
 */
export function nextHop(input: { url: string; method: string; status: number; location: string | null; hop: number; maxRedirects?: number }): NextHop {
	if (!REDIRECTS.includes(input.status)) return { kind: "answer" };
	if (!input.location) return { kind: "answer" };
	if (input.hop >= (input.maxRedirects ?? PLUGIN_FETCH_LIMITS.maxRedirects)) return { kind: "refuse", error: "The request was redirected too many times." };
	let from: URL;
	let to: URL;
	try {
		from = new URL(input.url);
		to = new URL(input.location, from);
	} catch {
		return { kind: "refuse", error: "The request was redirected to something that is not an address." };
	}
	to.hash = "";
	// As a browser does: 303 always becomes a GET, and so does a POST sent on by 301 or 302.
	const toGet = input.status === 303 ? input.method !== "HEAD" : (input.status === 301 || input.status === 302) && input.method === "POST";
	return { kind: "follow", url: to.href, method: toGet ? "GET" : input.method, keepBody: !toGet, sameOrigin: to.origin === from.origin };
}

/**
 * The plugin's own headers as they go to a redirect's address: without the
 * ones that describe a body that is no longer sent, and, to another origin,
 * without `authorization` (as a browser drops it). A `{{secret:…}}` in what
 * is left is filled again for the new address, under that secret's own
 * `sendTo`.
 */
export function headersForHop(headers: Readonly<Record<string, string>>, hop: { keepBody: boolean; sameOrigin: boolean }): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (!hop.keepBody && name.startsWith("content-")) continue;
		if (!hop.sameOrigin && name === "authorization") continue;
		out[name] = value;
	}
	return out;
}

// ---------------------------------------------------------------- sizes

/** Whether an answer that states its length is already known to be over the limit. */
export function declaredTooLarge(contentLength: string | null, maxBytes: number): boolean {
	if (contentLength === null || !/^\d+$/.test(contentLength.trim())) return false;
	return Number(contentLength.trim()) > maxBytes;
}

export function megabytes(bytes: number): string {
	const mb = bytes / (1024 * 1024);
	return mb >= 1024 ? `${Math.round(mb / 102.4) / 10} GB` : `${Math.round(mb)} MB`;
}

/** The size a file the editor is about to hand over may have, or why not. */
export function heldFileSizeRefusal(size: unknown, maxBytes: number): string | null {
	if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return "The file is empty.";
	if (size > maxBytes) return `The file is larger than ${megabytes(maxBytes)}.`;
	return null;
}
