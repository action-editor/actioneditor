/**
 * An LLM backend an editor plugin answers (registry.ts is the seam).
 *
 * The plugin host supplies one thing, a `PluginLLMTransport`: send this
 * request to the plugin, hand back what it writes. Everything else is here:
 * what a plugin may declare (`parsePluginLLMBackend`), the size and time
 * limits, stopping, and turning whatever the plugin does into the errors the
 * engine and its callers already handle. This file knows nothing about
 * plugin.json, MessagePorts or permissions: the host
 * (packages/actioneditor-editor/services/plugins/llm-backends.ts) reads
 * `contributes.llmBackends`, calls `registerPluginLLMBackend(def, transport)`
 * when the plugin is switched on and holds `ai.backend`, and the function it
 * returns when it is switched off. Its transport sends each request over the
 * plugin's own line and hands the pieces the plugin sends before its answer
 * to `onDelta`; the backend passes them on to the caller's
 * `CompletionOptions.onDelta`.
 *
 * Privacy rule: a plugin's model is used only when the person picked it. It is
 * never a default and never a fallback for another backend (registry.ts says
 * where that is kept); a prompt sent here leaves the app for the plugin, and
 * the backend's `notice` says so.
 *
 * The reply is untrusted text. It is size-capped, never evaluated and never
 * parsed here; JSON mode asks for JSON in the prompt and strips a code fence,
 * the way claude-plan-backend.ts does, and the caller parses it as it parses
 * any model's answer.
 *
 * Pure: runs under `tsx` on Node. Tests: test/plugin-llm-backend.test.ts, and
 * test/plugin-llm-contribution.test.ts for the path from plugin.json.
 */

import {
	getLLMBackend,
	isPluginLLMBackendId,
	type LLMBackendModel,
	registerLLMBackend,
	type LLMBackendRegistration,
	unregisterLLMBackend,
} from "./registry";
import type {
	CompletionOptions,
	LLMBackend,
	PluginLLMBackendId,
	ProgressCallback,
} from "./types";

// ─── What crosses to the plugin ──────────────────────────────────────────────

/** One completion, as plain JSON: only what `LLMBackend.complete` already carries. */
export interface PluginLLMRequest {
	/** One of the model ids the plugin declared. */
	model: string;
	prompt: string;
	systemPrompt?: string;
	/** The answer must be JSON. The prompt already says so. */
	json: boolean;
	/** A JSON Schema the answer must satisfy, when the caller has one. The prompt already carries it. */
	schema?: Record<string, unknown>;
	maxTokens?: number;
	temperature?: number;
	/** The caller lets a thinking model reason first. Absent: answer directly. */
	thinking?: boolean;
}

export interface PluginLLMUsage {
	inputTokens?: number;
	outputTokens?: number;
}

export interface PluginLLMResult {
	/** The whole answer. */
	text: string;
	usage?: PluginLLMUsage;
}

/**
 * The plugin host's side: deliver `input` to the plugin and resolve with its
 * answer. `onDelta` takes pieces of the answer as they arrive, in order
 * (optional to call). The pieces count toward the size cap and toward the
 * caps on how many there may be and how fast (`PluginLLMLimits`), so an
 * endless or flooding stream is cut off; a piece that arrives after the
 * request ended is dropped. When `signal` aborts, stop the plugin's work; the
 * backend has already stopped waiting. Reject with an `Error` whose message is
 * one plain sentence.
 */
export interface PluginLLMTransport {
	request(
		input: PluginLLMRequest,
		onDelta: (text: string) => void,
		signal: AbortSignal,
	): Promise<PluginLLMResult>;
}

// ─── Limits ──────────────────────────────────────────────────────────────────

export interface PluginLLMLimits {
	/** Prompt, system prompt and schema together, in characters. */
	maxRequestChars: number;
	/** The answer, in characters: the final text, and the streamed pieces added up. */
	maxReplyChars: number;
	/** How long one answer may take. */
	timeoutMs: number;
	/** How many streamed pieces one answer may come in. */
	maxChunks: number;
	/** Streamed pieces a second, and how many may come at once. */
	maxChunksPerSecond: number;
}

export const PLUGIN_LLM_LIMITS: Readonly<PluginLLMLimits> = {
	maxRequestChars: 400_000,
	maxReplyChars: 200_000,
	timeoutMs: 5 * 60_000,
	// The SDK sends what a plugin emits at most about 30 times a second, so neither is met through it.
	maxChunks: 20_000,
	maxChunksPerSecond: 200,
};

export const PLUGIN_LLM_MAX_MODELS = 8;
export const PLUGIN_LLM_MAX_LABEL = 60;
const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const MIN_CONTEXT_TOKENS = 256;
const MAX_CONTEXT_TOKENS = 4_000_000;
const MAX_ERROR_CHARS = 200;

// ─── What a plugin may declare ───────────────────────────────────────────────

export interface PluginLLMBackendDef {
	/** `owner/name` (registry.ts): for a plugin, `plugin-<plugin id>/<name>`. */
	id: string;
	label: string;
	models: Array<{ id: string; label: string; contextTokens?: number }>;
}

export type ParsedPluginLLMBackend =
	| { ok: true; def: PluginLLMBackendDef }
	| { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function unknownKey(
	value: Record<string, unknown>,
	allowed: readonly string[],
): string | null {
	return Object.keys(value).find((k) => !allowed.includes(k)) ?? null;
}

/** A label a picker can show: a short single line with something in it. */
function labelProblem(value: unknown): string | null {
	if (typeof value !== "string") return "must be text";
	if (value.trim() !== value || !value)
		return "must not be empty or start or end with a space";
	if (value.length > PLUGIN_LLM_MAX_LABEL)
		return `must be ${PLUGIN_LLM_MAX_LABEL} characters or fewer`;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f)
			return "must be one line with no control characters";
	}
	return null;
}

/**
 * Check what a plugin declares as an LLM backend. Strict (a key this does not
 * know is refused) and bounded; the error is one plain sentence naming the field.
 */
export function parsePluginLLMBackend(raw: unknown): ParsedPluginLLMBackend {
	const no = (error: string): ParsedPluginLLMBackend => ({ ok: false, error });
	if (!isRecord(raw))
		return no("An LLM backend must be an object with id, label and models.");
	const extra = unknownKey(raw, ["id", "label", "models"]);
	if (extra)
		return no(`An LLM backend has an unknown key "${extra.slice(0, 40)}".`);
	if (!isPluginLLMBackendId(raw.id)) {
		return no(
			"An LLM backend's id must look like owner/name: lower-case letters, digits and hyphens, 80 characters at most.",
		);
	}
	const labelIssue = labelProblem(raw.label);
	if (labelIssue) return no(`An LLM backend's label ${labelIssue}.`);
	if (!Array.isArray(raw.models) || raw.models.length === 0)
		return no(
			"An LLM backend's models must be a list with at least one model.",
		);
	if (raw.models.length > PLUGIN_LLM_MAX_MODELS)
		return no(
			`An LLM backend's models may list ${PLUGIN_LLM_MAX_MODELS} models at most.`,
		);
	const models: PluginLLMBackendDef["models"] = [];
	for (let i = 0; i < raw.models.length; i++) {
		const m: unknown = raw.models[i];
		const where = `models[${i}]`;
		if (!isRecord(m))
			return no(`${where} must be an object with id and label.`);
		const extraKey = unknownKey(m, ["id", "label", "contextTokens"]);
		if (extraKey)
			return no(`${where} has an unknown key "${extraKey.slice(0, 40)}".`);
		if (typeof m.id !== "string" || !MODEL_ID.test(m.id)) {
			return no(
				`${where}.id must start with a lower-case letter or digit and use only lower-case letters, digits, dots, hyphens and underscores, 40 characters at most.`,
			);
		}
		const modelId = m.id;
		if (models.some((x) => x.id === modelId))
			return no(`${where}.id "${modelId}" is listed twice.`);
		const issue = labelProblem(m.label);
		if (issue) return no(`${where}.label ${issue}.`);
		const model: PluginLLMBackendDef["models"][number] = {
			id: modelId,
			label: m.label as string,
		};
		if (m.contextTokens !== undefined) {
			const n = m.contextTokens;
			if (
				typeof n !== "number" ||
				!Number.isInteger(n) ||
				n < MIN_CONTEXT_TOKENS ||
				n > MAX_CONTEXT_TOKENS
			) {
				return no(
					`${where}.contextTokens must be a whole number from ${MIN_CONTEXT_TOKENS} to ${MAX_CONTEXT_TOKENS}.`,
				);
			}
			model.contextTokens = n;
		}
		models.push(model);
	}
	return { ok: true, def: { id: raw.id, label: raw.label as string, models } };
}

// ─── The backend ─────────────────────────────────────────────────────────────

/** The answer without the ```json fence a model sometimes puts round JSON (claude-plan-backend.ts does the same). */
function unfenced(text: string): string {
	const m = text.trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/);
	return m ? m[1].trim() : text;
}

/** A plugin's error message, as one short line a person can read. It is untrusted text. */
function plainReason(err: unknown): string {
	const raw =
		err instanceof Error ? err.message : typeof err === "string" ? err : "";
	let line = "";
	for (const ch of raw) {
		const code = ch.charCodeAt(0);
		line += code < 0x20 || code === 0x7f ? " " : ch;
		if (line.length > MAX_ERROR_CHARS) break;
	}
	line = line.replace(/\s+/g, " ").trim();
	return line.length > MAX_ERROR_CHARS
		? `${line.slice(0, MAX_ERROR_CHARS - 1)}…`
		: line;
}

function usageOf(raw: unknown): PluginLLMUsage | null {
	if (!isRecord(raw)) return null;
	const count = (v: unknown) =>
		typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e9
			? Math.round(v)
			: undefined;
	const inputTokens = count(raw.inputTokens);
	const outputTokens = count(raw.outputTokens);
	if (inputTokens === undefined && outputTokens === undefined) return null;
	return {
		...(inputTokens !== undefined ? { inputTokens } : {}),
		...(outputTokens !== undefined ? { outputTokens } : {}),
	};
}

export class PluginLLMBackend implements LLMBackend {
	readonly name: PluginLLMBackendId;
	/** Said wherever the engine's load note is shown: the prompts leave the app for the plugin. */
	notice: string | null;
	private readonly label: string;
	private readonly models: readonly LLMBackendModel[];
	private readonly transport: PluginLLMTransport;
	private readonly limits: PluginLLMLimits;
	private modelId: string | null = null;
	private usage: PluginLLMUsage | null = null;

	constructor(
		def: PluginLLMBackendDef,
		transport: PluginLLMTransport,
		limits: Partial<PluginLLMLimits> = {},
	) {
		this.name = def.id as PluginLLMBackendId;
		this.label = def.label;
		this.models = def.models;
		this.transport = transport;
		this.limits = { ...PLUGIN_LLM_LIMITS, ...limits };
		this.notice = `Answered by the plugin "${def.label}": what you ask is sent to it.`;
	}

	/** Nothing loads here: the model is the plugin's. Reports ready at once. */
	async initialize(
		modelId: string,
		onProgress?: ProgressCallback,
	): Promise<void> {
		if (!this.models.some((m) => m.id === modelId)) {
			throw new Error(
				`The plugin "${this.label}" does not offer a model called "${modelId.slice(0, 60)}".`,
			);
		}
		this.modelId = modelId;
		onProgress?.(1, `${this.label} is ready`);
	}

	/** What the plugin said the last answer used, when it said. */
	get lastUsage(): PluginLLMUsage | null {
		return this.usage;
	}

	async complete(prompt: string, options?: CompletionOptions): Promise<string> {
		const model = this.modelId;
		if (!model)
			throw new Error(`The plugin "${this.label}" has no model selected.`);
		if (options?.signal?.aborted) throw new Error("Stopped");
		// The bytes of a picture do not cross as plain JSON, and nothing says the plugin's model can see.
		if (options?.images?.length)
			throw new Error(
				`The plugin "${this.label}" answers text only: it cannot be shown pictures.`,
			);

		const wantsJson = Boolean(options?.schema || options?.json);
		let ask = prompt;
		let schemaText = "";
		if (options?.schema) {
			schemaText = JSON.stringify(options.schema);
			ask += `\n\nReply with one JSON value only, no other text and no code fence. It must satisfy this JSON Schema:\n${schemaText}`;
		} else if (options?.json) {
			ask += "\n\nReply with JSON only, no other text and no code fence.";
		}
		const systemPrompt = options?.systemPrompt?.trim()
			? options.systemPrompt
			: undefined;
		if (
			ask.length + (systemPrompt?.length ?? 0) + schemaText.length >
			this.limits.maxRequestChars
		) {
			throw new Error(
				`That is more than the plugin "${this.label}" is sent in one question. Try with less at a time.`,
			);
		}
		const input: PluginLLMRequest = {
			model,
			prompt: ask,
			...(systemPrompt ? { systemPrompt } : {}),
			json: wantsJson,
			// A copy made of plain JSON: nothing of the caller's object crosses to the plugin.
			...(schemaText
				? { schema: JSON.parse(schemaText) as Record<string, unknown> }
				: {}),
			...(typeof options?.maxTokens === "number" &&
			Number.isFinite(options.maxTokens)
				? { maxTokens: options.maxTokens }
				: {}),
			...(typeof options?.temperature === "number" &&
			Number.isFinite(options.temperature)
				? { temperature: options.temperature }
				: {}),
			...(options?.thinking ? { thinking: true } : {}),
		};

		const stop = new AbortController();
		const max = this.limits.maxReplyChars;
		const tooLong = () =>
			new Error(
				`The plugin "${this.label}" sent a longer answer than is accepted (${max} characters at most).`,
			);
		const tooMany = () =>
			new Error(
				`The plugin "${this.label}" sent its answer in too many pieces, or too fast.`,
			);
		let settled = false;
		let streamed = 0;
		let chunks = 0;
		// A bucket of pieces: full at the start, refilled at the rate.
		const perSecond = Math.max(1, this.limits.maxChunksPerSecond);
		let bucket = perSecond;
		let refilledAt = Date.now();
		const forward = options?.onDelta;

		return new Promise<string>((resolve, reject) => {
			const finish = (fn: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				options?.signal?.removeEventListener("abort", onAbort);
				// Whatever ended it, the plugin is told to stop: a late answer is dropped.
				stop.abort();
				fn();
			};
			const onAbort = () => finish(() => reject(new Error("Stopped")));
			const timer = setTimeout(
				() =>
					finish(() =>
						reject(
							new Error(
								`The plugin "${this.label}" did not answer within ${Math.max(1, Math.round(this.limits.timeoutMs / 1000))} seconds.`,
							),
						),
					),
				this.limits.timeoutMs,
			);
			options?.signal?.addEventListener("abort", onAbort, { once: true });
			const onDelta = (piece: string) => {
				// After the answer, a stop or an error: dropped.
				if (settled) return;
				// Counted whatever it holds: a flood of empty pieces is still a flood.
				const now = Date.now();
				bucket = Math.min(
					perSecond,
					bucket + (Math.max(0, now - refilledAt) / 1000) * perSecond,
				);
				refilledAt = now;
				chunks++;
				bucket--;
				if (chunks > this.limits.maxChunks || bucket < 0) {
					finish(() => reject(tooMany()));
					return;
				}
				if (typeof piece !== "string" || !piece) return;
				streamed += piece.length;
				if (streamed > max) {
					finish(() => reject(tooLong()));
					return;
				}
				try {
					forward?.(piece);
				} catch {
					/* the caller's display failed; the answer is still wanted */
				}
			};
			let pending: Promise<PluginLLMResult>;
			try {
				pending = Promise.resolve(
					this.transport.request(input, onDelta, stop.signal),
				);
			} catch (err) {
				pending = Promise.reject(err);
			}
			pending.then(
				(result) => {
					const text: unknown = isRecord(result) ? result.text : undefined;
					if (typeof text !== "string") {
						finish(() =>
							reject(
								new Error(`The plugin "${this.label}" did not send an answer.`),
							),
						);
						return;
					}
					if (text.length > max) {
						finish(() => reject(tooLong()));
						return;
					}
					finish(() => {
						this.usage = usageOf((result as { usage?: unknown }).usage);
						resolve(wantsJson ? unfenced(text) : text);
					});
				},
				(err) => {
					const why = plainReason(err);
					finish(() =>
						reject(
							new Error(
								`The plugin "${this.label}" could not answer${why ? `: ${why}` : "."}`,
							),
						),
					);
				},
			);
		});
	}

	async isWebGPUAvailable(): Promise<boolean> {
		return false;
	}

	/** Nothing was loaded. */
	async dispose(): Promise<void> {
		this.modelId = null;
	}
}

// ─── Registering ─────────────────────────────────────────────────────────────

/**
 * Put a plugin's backend in the registry so the model picker lists its models
 * and the engine can load them. Returns the function that takes it out again
 * (call it when the plugin is switched off). Throws the parse error for a
 * `def` that does not pass `parsePluginLLMBackend`, and what
 * `registerLLMBackend` throws for an id that is taken.
 *
 * Registering only offers the backend: it is used when the person picks one of
 * its models and never otherwise.
 */
export function registerPluginLLMBackend(
	def: PluginLLMBackendDef,
	transport: PluginLLMTransport,
	limits: Partial<PluginLLMLimits> = {},
): () => void {
	const parsed = parsePluginLLMBackend(def);
	if (!parsed.ok) throw new Error(parsed.error);
	if (!transport || typeof transport.request !== "function")
		throw new Error("An LLM backend needs a transport with request().");
	const clean = parsed.def;
	const entry: LLMBackendRegistration = {
		id: clean.id as PluginLLMBackendId,
		label: clean.label,
		models: clean.models.map((m) => ({ ...m })),
		create: () => new PluginLLMBackend(clean, transport, limits),
	};
	registerLLMBackend(entry);
	let registered = true;
	return () => {
		if (!registered) return;
		registered = false;
		// Only this registration: a later one under the same id is someone else's.
		// The engine lets go of a model of this backend when it sees it leave (../engine.ts).
		if (getLLMBackend(entry.id) === entry) unregisterLLMBackend(entry.id);
	};
}
