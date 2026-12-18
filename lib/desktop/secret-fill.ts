/**
 * Putting a stored secret into a request the desktop app makes for a plugin.
 *
 * A plugin never reads a key. It writes `{{secret:name}}` in a header or in a
 * text body, and the main process fills it in just before the request leaves,
 * and only when the request goes to a place that secret was declared for
 * (`sendTo` in the manifest). Everything here works on names; a value appears
 * only in the filled request, never in an error.
 *
 * Where a request goes is named the manifest's way and by the manifest's own
 * function (`networkTargetStringOf`): `api.example.com` for https to that
 * host, `local:8188` for a program on this computer, `lan:192.168.1.20:8188`
 * for a device on the home network. There is no second rule here.
 *
 * Pure, so the rules are tested without a store (test/secret-fill.test.ts).
 * The store is desktop/src/secrets.ts.
 */
import { networkTargetStringOf } from "./plugin-manifest";

export interface SecretSpec {
	name: string;
	/**
	 * Where this secret may be sent, as the manifest writes it:
	 * `api.example.com`, `local:8188`, `lan:192.168.1.20:8188`.
	 */
	sendTo: readonly string[];
}

export interface SecretRequest {
	url: string;
	headers?: Record<string, string> | null;
	/** Only a string body is filled. Anything else (a file handle, bytes) is passed on untouched. */
	body?: unknown;
}

export type SecretFillError =
	/** A placeholder in the address. */
	| "in-url"
	/** A placeholder in a header's name, or one that is not `{{secret:name}}`. */
	| "malformed"
	/** No secret of that name is declared. */
	| "unknown"
	/** Where the request goes is not in that secret's `sendTo`. */
	| "host"
	/** Declared, and the user has not entered it. */
	| "unset"
	/** The request would carry the secret unencrypted to a named host, or goes somewhere no plugin may send one. */
	| "insecure"
	/** The stored value cannot go in a header (a line break in it). */
	| "value";

export type SecretFillResult =
	| {
			ok: true;
			headers: Record<string, string>;
			body: unknown;
			/** The names filled in, in the order first met, for the log. */
			used: string[];
			/** Takes the filled values out of a line of text, for a log line or an error that might echo one. */
			redact: (text: string) => string;
	  }
	| { ok: false; code: SecretFillError; secret: string | null; error: string };

const OPEN = "{{secret:";
const PLACEHOLDER = /\{\{secret:([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\}\}/g;
export const REDACTED = "[secret]";

/** True when `text` holds a placeholder, or the start of one. */
export function mentionsSecret(text: string): boolean {
	return text.toLowerCase().includes(OPEN);
}

function fail(code: SecretFillError, secret: string | null, error: string): SecretFillResult {
	return { ok: false, code, secret, error };
}

/**
 * Fill `{{secret:name}}` in the header values and the text body of one request.
 *
 * `read` returns the stored value, or null when the user has not entered it.
 * It is called only for a secret that is declared and allowed for this address.
 *
 * The result is for this address alone. A caller that follows a redirect must
 * fill the plugin's original request again for the new address, so a secret
 * is not carried to a host it was not declared for.
 */
export function fillSecrets(
	request: SecretRequest,
	options: { specs: readonly SecretSpec[]; read: (name: string) => string | null },
): SecretFillResult {
	// A key in an address ends up in server logs, proxies and history. Checked as
	// written and percent-decoded: a URL parser encodes the braces in a path.
	let decodedUrl = request.url;
	try {
		decodedUrl = decodeURIComponent(request.url);
	} catch {
		/* checked as written */
	}
	if (mentionsSecret(request.url) || mentionsSecret(decodedUrl)) {
		return fail("in-url", null, "A secret cannot be put in the address of a request. Send it in a header or in the body.");
	}
	let url: URL;
	try {
		url = new URL(request.url);
	} catch {
		return fail("malformed", null, "The request's address is not a URL.");
	}
	const host = url.host;
	// Null for an address no permission could cover: http to a named host or a
	// public number, https on another port, one of the app's own ports.
	const target = networkTargetStringOf(url);

	const specs = new Map<string, SecretSpec>();
	for (const spec of options.specs) specs.set(spec.name, spec);
	const values = new Map<string, string>();
	// Held in an object: it is set from inside the two helpers below.
	const state: { failure: SecretFillResult | null } = { failure: null };

	const valueFor = (name: string): string | null => {
		const known = values.get(name);
		if (known !== undefined) return known;
		const spec = specs.get(name);
		if (!spec) {
			state.failure ??= fail("unknown", name, `This plugin has no secret named "${name}".`);
			return null;
		}
		if (target === null && url.protocol !== "https:" && spec.sendTo.includes(url.hostname)) {
			// The right host, asked for in the clear.
			state.failure ??= fail(
				"insecure",
				name,
				`The secret "${name}" is only sent over https, or to a program on this computer or a device on your home network.`,
			);
			return null;
		}
		if (target === null || !spec.sendTo.includes(target)) {
			state.failure ??= fail("host", name, `The secret "${name}" may not be sent to ${host}.`);
			return null;
		}
		const value = options.read(name);
		if (value === null || value === undefined || value === "") {
			state.failure ??= fail("unset", name, `The secret "${name}" has not been entered yet.`);
			return null;
		}
		values.set(name, value);
		return value;
	};

	const fill = (text: string, where: "header" | "body"): string => {
		const filled = text.replace(PLACEHOLDER, (_all, name: string) => {
			const value = valueFor(name);
			if (value === null) return "";
			if (where === "header" && /[\r\n\0]/.test(value)) {
				state.failure ??= fail("value", name, `The secret "${name}" has a line break in it and cannot be sent in a header.`);
				return "";
			}
			return value;
		});
		// What is left that still opens a placeholder was not one: a bad name, or no closing braces.
		// Looked for in what the plugin wrote, not in the filled text, so a value is never judged.
		if (!state.failure && mentionsSecret(text.replace(PLACEHOLDER, ""))) {
			state.failure = fail("malformed", null, "A secret is written as {{secret:name}}, with a name this plugin declares.");
		}
		return filled;
	};

	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(request.headers ?? {})) {
		if (mentionsSecret(name)) return fail("malformed", null, "A secret cannot be put in the name of a header.");
		headers[name] = fill(String(value), "header");
		if (state.failure) return state.failure;
	}
	let body = request.body;
	if (typeof body === "string") {
		body = fill(body, "body");
		if (state.failure) return state.failure;
	}

	const used = [...values.keys()];
	const filledValues = [...values.values()];
	return { ok: true, headers, body, used, redact: (text) => redactSecrets(text, filledValues) };
}

/**
 * `text` with every one of `values` taken out, for a log line or an error
 * message that might echo a key back (a server that answers "invalid token
 * sk-…"). Also catches the value as it appears in an address and in JSON.
 */
export function redactSecrets(text: string, values: readonly (string | null | undefined)[]): string {
	const forms = new Set<string>();
	for (const value of values) {
		if (!value) continue;
		forms.add(value);
		forms.add(encodeURIComponent(value));
		forms.add(JSON.stringify(value).slice(1, -1));
	}
	let out = text;
	// Longest first: a short value inside a longer one must not leave the rest showing.
	for (const form of [...forms].sort((a, b) => b.length - a.length)) {
		if (form) out = out.split(form).join(REDACTED);
	}
	return out;
}

/**
 * The same for an answer's bytes: a server that repeats a key back ("invalid
 * token sk-…", or an echo of the request) must not be the way a plugin reads
 * it. Every spelling `redactSecrets` knows is replaced with `[secret]`. The
 * same array when nothing was found.
 */
export function redactSecretBytes(bytes: Uint8Array, values: readonly (string | null | undefined)[]): Uint8Array {
	const encoder = new TextEncoder();
	const forms = new Map<string, Uint8Array>();
	for (const value of values) {
		if (!value) continue;
		for (const form of [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]) {
			if (form && !forms.has(form)) forms.set(form, encoder.encode(form));
		}
	}
	if (forms.size === 0) return bytes;
	const mark = encoder.encode(REDACTED);
	let out = bytes;
	// Longest first, as for text.
	for (const needle of [...forms.values()].sort((a, b) => b.length - a.length)) {
		const found: number[] = [];
		for (let at = indexOfBytes(out, needle, 0); at >= 0; at = indexOfBytes(out, needle, at + needle.length)) found.push(at);
		if (found.length === 0) continue;
		const next = new Uint8Array(out.length + found.length * (mark.length - needle.length));
		let from = 0;
		let to = 0;
		for (const at of found) {
			next.set(out.subarray(from, at), to);
			to += at - from;
			next.set(mark, to);
			to += mark.length;
			from = at + needle.length;
		}
		next.set(out.subarray(from), to);
		out = next;
	}
	return out;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from: number): number {
	if (needle.length === 0) return -1;
	const first = needle[0];
	const last = haystack.length - needle.length;
	for (let i = haystack.indexOf(first, from); i >= 0 && i <= last; i = haystack.indexOf(first, i + 1)) {
		let j = 1;
		while (j < needle.length && haystack[i + j] === needle[j]) j++;
		if (j === needle.length) return i;
	}
	return -1;
}
