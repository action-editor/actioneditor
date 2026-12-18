/**
 * The checks behind the calls that reach outside the editor: `fetch`,
 * `secrets.*`, `exports.onSend` and what a "Send to…" row hands a plugin.
 *
 * These are the page's checks: they give a plugin's author a clear answer
 * early. They decide nothing about what a plugin may reach or use. That is
 * the app's main process, from its own list (lib/desktop/plugin-fetch.ts,
 * lib/desktop/node/plugin-fetch.ts), which checks every request again.
 *
 * Pure: no DOM, no stores. Tested in test/plugin-network.test.ts.
 */
import { checkedHeaders, PLUGIN_FETCH_METHODS } from "@/lib/desktop/plugin-fetch";
import { PLUGIN_URL_MAX } from "@/lib/desktop/plugin-manifest";
import { PluginCallFailure } from "./line";
import type { BlobLike } from "./media";

/** A Blob up to this size goes to the app inside the call; a larger one is handed over in pieces and streamed from the disk. */
export const PLUGIN_FETCH_INLINE_MAX = 1024 * 1024;
/** How long a plugin's "Send to…" function may run: as long as the app lets a file take to send. */
export const PLUGIN_EXPORT_SEND_MS = 31 * 60_000;
export const PLUGIN_EXPORT_ERROR_MAX = 300;

function record(params: unknown): Record<string, unknown> {
	return params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}

function bad(message: string): never {
	throw new PluginCallFailure("failed", message);
}

function isBlobLike(value: unknown): value is BlobLike {
	if (typeof Blob !== "undefined" && value instanceof Blob) return true;
	// A stand-in in tests; a real message can only carry a real Blob.
	return Boolean(value) && typeof value === "object" && typeof (value as BlobLike).size === "number" && typeof (value as { slice?: unknown }).slice === "function";
}

/** A handle as ./media.ts makes them: a short name, never a path or an address. */
const HANDLE = /^h\d{1,9}_[a-z0-9]{1,16}$/;

export function isPluginHandle(value: unknown): value is string {
	return typeof value === "string" && HANDLE.test(value);
}

export type FetchBodyParam<B extends BlobLike = BlobLike> = null | { kind: "text"; text: string } | { kind: "blob"; blob: B } | { kind: "handle"; handle: string };

export interface FetchParams<B extends BlobLike = BlobLike> {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: FetchBodyParam<B>;
}

/**
 * `fetch`: an address, a method, headers, and a body that is text, a Blob,
 * or a handle (a file from `media.open` or an export handed to
 * `exports.onSend`). The script plugins load turns JSON into text and bytes
 * into a Blob before the call is made.
 */
export function fetchParams<B extends BlobLike = BlobLike>(params: unknown): FetchParams<B> {
	const { url, method, headers, body } = record(params);
	if (typeof url !== "string" || !url) bad("fetch needs an address.");
	if ((url as string).length > PLUGIN_URL_MAX) bad("The address is too long.");
	const verb = method === undefined || method === null ? "GET" : typeof method === "string" ? method.toUpperCase() : "";
	if (!PLUGIN_FETCH_METHODS.includes(verb)) bad(`fetch's method is one of ${PLUGIN_FETCH_METHODS.join(", ")}.`);
	const checked = checkedHeaders(headers);
	if (!checked.ok) bad(checked.error);
	let content: FetchBodyParam<B> = null;
	if (body !== undefined && body !== null) {
		if (verb === "GET" || verb === "HEAD") bad(`A ${verb} request cannot have a body.`);
		const given = record(body);
		const kinds = [given.text, given.blob, given.handle].filter((value) => value !== undefined && value !== null).length;
		if (kinds !== 1) bad("fetch's body is text, a Blob or a handle.");
		if (given.text !== undefined && given.text !== null) {
			if (typeof given.text !== "string") bad("fetch's body is text, a Blob or a handle.");
			content = { kind: "text", text: given.text as string };
		} else if (given.handle !== undefined && given.handle !== null) {
			if (!isPluginHandle(given.handle)) bad("That is not a handle this plugin was given.");
			content = { kind: "handle", handle: given.handle as string };
		} else {
			if (!isBlobLike(given.blob)) bad("fetch's body is text, a Blob or a handle.");
			content = { kind: "blob", blob: given.blob as B };
		}
	}
	return { url: url as string, method: verb, headers: (checked as { headers: Record<string, string> }).headers, body: content };
}

/** As `SECRET_NAME` in lib/desktop/plugin-manifest.ts. */
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;

/** `secrets.*`: the name of a secret the plugin's manifest declares. There is no call that returns its value. */
export function secretNameParam(params: unknown, declared: readonly { name: string }[]): string {
	const { name } = record(params);
	if (typeof name !== "string" || !SECRET_NAME.test(name)) bad("A secret is named as in the plugin's plugin.json.");
	if (!declared.some((secret) => secret.name === name)) bad(`This plugin's plugin.json declares no secret named "${name}".`);
	return name as string;
}

/** `exports.onSend`: one of the destinations the plugin's manifest declares. */
export function exportDestinationParam(params: unknown, declared: readonly { id: string; label: string }[]): { id: string; label: string } {
	const { id } = record(params);
	const found = typeof id === "string" ? declared.find((destination) => destination.id === id) : undefined;
	if (!found) bad('exports.onSend needs the id of one of the "exportDestinations" in the plugin\'s plugin.json.');
	return { id: (found as { id: string }).id, label: (found as { label: string }).label };
}

/** What the plugin's function answered, as the export dialog shows it. `error: null`: it failed and did not say why. */
export type PluginSendAnswer = { ok: true } | { ok: false; error: string | null };

/** The answer of a plugin's `exports.onSend` function: `{ ok: true }`, or `{ ok: false, error }`. Anything else is no answer. */
export function exportSendAnswer(answer: unknown): PluginSendAnswer {
	const { ok, error } = record(answer);
	if (ok === true) return { ok: true };
	const text = typeof error === "string" ? error.trim() : "";
	if (ok === false || text) return { ok: false, error: text ? (text.length > PLUGIN_EXPORT_ERROR_MAX ? `${text.slice(0, PLUGIN_EXPORT_ERROR_MAX)}…` : text) : null };
	return { ok: false, error: null };
}

/** What a "Send to…" row hands the plugin's function: a handle for the file, never the file. */
export interface PluginExportFile {
	handle: string;
	name: string;
	size: number;
	type: string;
}

export function exportFileFor(handle: string, blob: BlobLike, name: string): PluginExportFile {
	// A name, not a path: separators and control characters become "_".
	const shown = Array.from(name, (char) => (char === "/" || char === "\\" || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? "_" : char)).join("");
	return { handle, name: shown.slice(0, 200) || "export", size: blob.size, type: blob.type || "application/octet-stream" };
}
