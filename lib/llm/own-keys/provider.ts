/**
 * What a provider of "your own AI key" implements (integrations/anthropic, openai, gemini), and
 * the plumbing the three share: one request with a deadline and error mapping, the retry when a
 * provider refuses part of a request, and JSON Schema adjustments.
 *
 * A provider is plain `fetch`: no vendor SDK. The key arrives as an argument and is used for that
 * one request; a provider never stores it, logs it or puts it in an error.
 *
 * Runs on the server for a key kept on the account (`./index.ts`) and in the tab for a key kept
 * on the device (`./device.ts`). Nothing here or in a provider may import Node or server code:
 * `pnpm check:client` bundles it for the browser. The registry is `./providers.ts`.
 */

import type { OwnKeyModel, OwnKeyProviderId, OwnKeyRequest } from "./uses";

export type OwnKeyProviderErrorKind = "key_refused" | "rate_limited" | "bad_request" | "unavailable";

/** A part of a request a provider or model may refuse; it is left out and the request sent again. */
export type OwnKeyRequestPart = "schema" | "temperature" | "reasoning";

/** A provider said no. `message` is one short line, safe to show the person; it never holds a key. */
export class OwnKeyProviderError extends Error {
	readonly kind: OwnKeyProviderErrorKind;
	/** The provider's HTTP status, or 0 when there was no answer. */
	readonly status: number;
	/** For a `bad_request`: the part of the request the provider named, when it named one. */
	readonly blames: OwnKeyRequestPart | null;
	/** For an answer of no use, such as a refusal: the tokens the provider counts for it all the same. Null when it named none. */
	readonly wrote: number | null;
	constructor(kind: OwnKeyProviderErrorKind, message: string, status = 0, blames: OwnKeyRequestPart | null = null, wrote: number | null = null) {
		super(message);
		this.name = "OwnKeyProviderError";
		this.kind = kind;
		this.status = status;
		this.blames = blames;
		this.wrote = wrote;
	}
}

export type OwnKeyCompletion = {
	text: string;
	inputTokens: number;
	outputTokens: number;
	/** The model stopped at the most it may write, so the text ends too early. Only a caller that needs all of it has to look. */
	cut?: true;
};

export interface OwnKeyProvider {
	id: OwnKeyProviderId;
	label: string;
	/** Where the person makes a key at the provider. */
	keyUrl: string;
	/** A cheap format check, for a clear message before any request. */
	looksLikeKey(key: string): boolean;
	/** Chat-capable models this key can use, best/newest first. Throws OwnKeyProviderError. */
	listModels(key: string, signal?: AbortSignal): Promise<OwnKeyModel[]>;
	/** One answer as text (JSON text when `request.schema` is given). Throws OwnKeyProviderError. */
	complete(key: string, model: string, request: OwnKeyRequest, signal?: AbortSignal): Promise<OwnKeyCompletion>;
	/**
	 * The same provider as a tab must call it, when a browser's request differs from a server's
	 * (a header the provider asks of browsers, or one its cross-origin rules refuse). Left out
	 * when the two are the same. Use `ownKeyProviderInBrowser` (`./providers.ts`), not this field.
	 */
	inBrowser?: OwnKeyProvider;
}

/** How long one provider request may take. */
export const OWN_KEY_TIMEOUT_MS = 120_000;

/**
 * Room added to the output limit for a model that reasons before it answers. Every provider
 * counts reasoning tokens against the limit, so `maxTokens` alone can be spent before a word
 * of the answer is written. Reasoning is asked to be brief; this is the allowance for it.
 */
export const REASONING_HEADROOM_TOKENS = 8192;

export const DEFAULT_MAX_TOKENS = 1024;

/** One short line of a provider's message, with anything key-shaped removed. */
export function vendorLine(message: unknown, key?: string): string {
	let text = typeof message === "string" ? message : "";
	if (key) text = text.split(key).join("[key]");
	text = text
		// Providers echo part of a bad key back ("sk-proj-****abcd", "AIza...").
		.replace(/\b(sk|rk|pk)-[A-Za-z0-9_*.\-]{4,}/g, "[key]")
		.replace(/\bAIza[A-Za-z0-9_*.\-]{6,}/g, "[key]")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

/** Which part of the request an error's text names, if any. */
export function blamedPart(text: string): OwnKeyRequestPart | null {
	const t = text.toLowerCase();
	if (/schema|output_config\.format|text\.format|response_format|structured output/.test(t)) return "schema";
	if (/temperature|top_p|top_k|sampling/.test(t)) return "temperature";
	if (/reasoning|effort|thinking/.test(t)) return "reasoning";
	return null;
}

export type VendorError = { message?: unknown; param?: unknown; code?: unknown };

export type ProviderRequestOptions = {
	/** The provider's name, for messages. */
	label: string;
	/** The key in use, so it can be removed from anything the provider echoes. */
	key: string;
	url: string;
	init: RequestInit;
	signal?: AbortSignal;
	/** For a request that takes longer than most. */
	timeoutMs?: number;
	/** The provider's error fields from a failed response's body. */
	readError(body: unknown): VendorError;
	/** A provider's own reading of a failure, where its status alone misleads. */
	classify?(status: number, error: VendorError): OwnKeyProviderErrorKind | null;
};

function kindForStatus(status: number): OwnKeyProviderErrorKind {
	if (status === 401 || status === 403) return "key_refused";
	// 402: the key is good, but its account has no credit left or a bill to pay.
	if (status === 429 || status === 402) return "rate_limited";
	if (status >= 500) return "unavailable";
	return "bad_request";
}

function fallbackMessage(kind: OwnKeyProviderErrorKind, label: string): string {
	if (kind === "key_refused") return `${label} did not accept this key.`;
	if (kind === "rate_limited") return `${label} is limiting this key right now. Try again in a moment.`;
	if (kind === "unavailable") return `${label} is not answering right now. Try again in a moment.`;
	return `${label} did not accept the request.`;
}

/**
 * One JSON request to a provider, ended at the deadline or when `signal` aborts. Returns the
 * parsed body of a 2xx answer; anything else is thrown as an `OwnKeyProviderError`. When the
 * caller's own signal aborts, the abort is rethrown as it is.
 */
export async function providerRequest(options: ProviderRequestOptions): Promise<unknown> {
	const { label, key, url, init, signal } = options;
	const deadline = AbortSignal.timeout(options.timeoutMs ?? OWN_KEY_TIMEOUT_MS);
	const both = signal ? AbortSignal.any([signal, deadline]) : deadline;
	let status = 0;
	let raw = "";
	try {
		// In a tab: no cookies go with the request, and the provider is not told which page sent it.
		const res = await fetch(url, { ...init, signal: both, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer" });
		status = res.status;
		raw = await res.text();
	} catch (err) {
		if (signal?.aborted) throw err;
		if (deadline.aborted) throw new OwnKeyProviderError("unavailable", `${label} took too long to answer.`, 504);
		throw new OwnKeyProviderError("unavailable", `${label} could not be reached.`, 0);
	}
	let body: unknown = null;
	try {
		body = raw ? JSON.parse(raw) : null;
	} catch {
		body = null;
	}
	if (status >= 200 && status < 300) {
		if (body === null) throw new OwnKeyProviderError("unavailable", `${label} sent an answer that could not be read.`, status);
		return body;
	}
	const error = options.readError(body);
	const kind = options.classify?.(status, error) ?? kindForStatus(status);
	const said = vendorLine(error.message, key);
	const message = said ? `${label}: ${said}` : fallbackMessage(kind, label);
	const blames =
		kind === "bad_request"
			? blamedPart(`${typeof error.param === "string" ? error.param : ""} ${typeof error.code === "string" ? error.code : ""} ${said}`)
			: null;
	throw new OwnKeyProviderError(kind, message, status, blames);
}

/** Parts a model refused before, by `<provider>:<model>`, so later requests leave them out from the start. */
const refusedParts = new Map<string, Set<OwnKeyRequestPart>>();

/** Forget what models refused (tests). */
export function forgetRefusedParts(): void {
	refusedParts.clear();
}

/**
 * Send a request, and when the provider answers 400, leave out the part it blames and send it
 * again: the schema (ours are llama.cpp-style and may use keywords a provider refuses; the
 * prompt already asks for JSON and callers parse loosely), the temperature, or the reasoning
 * setting (models differ on both). A 400 that names nothing drops the schema, once. A refused
 * temperature or reasoning setting is remembered for the model; a schema is not, since the
 * next request brings a different one.
 */
export async function completeWithFallbacks<T>(
	memoKey: string,
	wants: Record<OwnKeyRequestPart, boolean>,
	attempt: (use: Record<OwnKeyRequestPart, boolean>) => Promise<T>,
): Promise<T> {
	const known = refusedParts.get(memoKey);
	const use: Record<OwnKeyRequestPart, boolean> = {
		schema: wants.schema,
		temperature: wants.temperature && !known?.has("temperature"),
		reasoning: wants.reasoning && !known?.has("reasoning"),
	};
	for (let retries = 0; ; retries++) {
		try {
			return await attempt({ ...use });
		} catch (err) {
			if (!(err instanceof OwnKeyProviderError) || err.kind !== "bad_request" || retries >= 3) throw err;
			const part = err.blames && use[err.blames] ? err.blames : use.schema ? "schema" : null;
			if (!part) throw err;
			use[part] = false;
			if (part !== "schema") {
				const set = refusedParts.get(memoKey) ?? new Set<OwnKeyRequestPart>();
				set.add(part);
				refusedParts.set(memoKey, set);
			}
		}
	}
}

type Schema = Record<string, unknown>;

const SCHEMA_MAPS = ["properties", "$defs", "definitions", "patternProperties"];
const SCHEMA_LISTS = ["anyOf", "allOf", "oneOf", "prefixItems"];
const SCHEMA_SINGLES = ["items", "not", "if", "then", "else", "contains"];

function isObject(value: unknown): value is Schema {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function describesObject(node: Schema): boolean {
	const type = node.type;
	return type === "object" || (Array.isArray(type) && type.includes("object")) || isObject(node.properties);
}

export type SchemaAdjustments = {
	/** Keywords removed wherever a schema may carry them. */
	drop?: readonly string[];
	/** Set `additionalProperties: false` on every object. */
	closeObjects?: boolean;
	/** Rename `oneOf` to `anyOf` where the schema has no `anyOf` of its own. */
	oneOfToAnyOf?: boolean;
	/** The largest `minItems` kept; a larger one is lowered to it. */
	maxMinItems?: number;
};

/**
 * A copy of a JSON Schema with the keywords one provider refuses taken out. Only schema
 * positions are touched: a property that happens to be named "minimum" is left alone.
 */
export function adjustSchema(schema: Schema, adjust: SchemaAdjustments, depth = 0): Schema {
	if (depth > 32) return schema;
	const out: Schema = {};
	for (const [key, value] of Object.entries(schema)) {
		if (adjust.drop?.includes(key)) continue;
		if (SCHEMA_MAPS.includes(key) && isObject(value)) {
			const map: Schema = {};
			for (const [name, sub] of Object.entries(value)) map[name] = isObject(sub) ? adjustSchema(sub, adjust, depth + 1) : sub;
			out[key] = map;
		} else if (SCHEMA_LISTS.includes(key) && Array.isArray(value)) {
			out[key] = value.map((sub) => (isObject(sub) ? adjustSchema(sub, adjust, depth + 1) : sub));
		} else if (SCHEMA_SINGLES.includes(key) && isObject(value)) {
			out[key] = adjustSchema(value, adjust, depth + 1);
		} else {
			out[key] = value;
		}
	}
	if (adjust.oneOfToAnyOf && Array.isArray(out.oneOf) && out.anyOf === undefined) {
		out.anyOf = out.oneOf;
		delete out.oneOf;
	}
	if (adjust.maxMinItems !== undefined && typeof out.minItems === "number" && out.minItems > adjust.maxMinItems) {
		out.minItems = adjust.maxMinItems;
	}
	if (adjust.closeObjects && describesObject(out)) out.additionalProperties = false;
	return out;
}

/**
 * Whether a schema already has the shape "strict" structured output asks for: an object at the
 * root, and on every object `additionalProperties: false` with every property required.
 */
export function isStrictSchema(schema: Schema, root = true, depth = 0): boolean {
	if (depth > 32) return false;
	if (root && (schema.type !== "object" || schema.anyOf !== undefined)) return false;
	for (const key of ["allOf", "oneOf", "not", "if", "then", "else", "dependentRequired", "dependentSchemas", "patternProperties"]) {
		if (schema[key] !== undefined) return false;
	}
	if (describesObject(schema)) {
		if (schema.additionalProperties !== false) return false;
		const names = isObject(schema.properties) ? Object.keys(schema.properties) : [];
		const required = Array.isArray(schema.required) ? schema.required : [];
		if (!names.every((name) => required.includes(name))) return false;
	}
	for (const key of SCHEMA_MAPS) {
		const map = schema[key];
		if (!isObject(map)) continue;
		for (const sub of Object.values(map)) if (isObject(sub) && !isStrictSchema(sub, false, depth + 1)) return false;
	}
	for (const key of SCHEMA_LISTS) {
		const list = schema[key];
		if (!Array.isArray(list)) continue;
		for (const sub of list) if (isObject(sub) && !isStrictSchema(sub, false, depth + 1)) return false;
	}
	const items = schema.items;
	if (isObject(items) && !isStrictSchema(items, false, depth + 1)) return false;
	return true;
}

/** `maxTokens` as a whole number within what the routes allow. */
export function clampMaxTokens(value: unknown): number {
	const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : DEFAULT_MAX_TOKENS;
	return Math.min(8192, Math.max(16, n));
}

/** A temperature between 0 and 1, or undefined when none was asked for. */
export function clampTemperature(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.min(1, Math.max(0, value));
}

/** A token count from a provider's usage object. */
export function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
