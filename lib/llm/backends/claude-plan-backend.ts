/**
 * claude-plan-backend.ts: Claude, on the person's own Claude plan, in place of
 * a model in the tab.
 *
 * The copy of Action Editor published as a Claude artifact cannot download a
 * model (an artifact's network is closed), but Claude offers a page one thing:
 * to ask Claude a question as the person looking at it, spending that person's
 * own Claude usage after they allow it (the artifact "sample" capability).
 * desktop/src/artifact/page-bridge.ts puts that on the page as
 * `window.actionEditorClaude`; while it is there the engine builds this where
 * it would build wllama or WebLLM, so the Director, captions, clip ideas and
 * every other caller of the engine get Claude's answer with nothing to load.
 *
 * It reports itself under the backend it stands in for: the catalogue, the
 * pickers and the routing keep their names for "a model on this device".
 *
 * Claude there keeps nothing between calls and takes no system prompt, so the
 * system prompt goes first as its own turn. Pictures go with the question (the
 * artifact declares `sample: { images: true }`), which is how the picture
 * model's work (describe, ask, compare, the checks on a finished video) runs
 * here: lib/browser-ai/families/vlm.ts builds this in that model's place too.
 */

import type { CompletionOptions, LLMBackend, LLMBackendId, ProgressCallback } from "./types";

type Turn = { role: "user" | "assistant"; content: string };

export type ClaudeEffort = "low" | "medium" | "high";

/**
 * The Claude models a person may name (Claude API ids). Naming none leaves the
 * pick to Claude, by how hard each question is. A named model answers only if
 * the person could pick it in Claude's own chat; otherwise Claude answers with
 * its usual one and says so (`claudeFellBack`).
 */
export const CLAUDE_MODELS: ReadonlyArray<{ id: string; label: string }> = [
	{ id: "claude-fable-5-2", label: "Claude Fable 5.2" },
	{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
	{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
	{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
];

/** The person's pick: a model and how much it thinks first. Null is "Automatic". */
export interface ClaudeChoice {
	model: string | null;
	effort: ClaudeEffort | null;
}

const CHOICE_KEY = "ae.claude.choice";
const AUTOMATIC: ClaudeChoice = Object.freeze({ model: null, effort: null });
let choice: ClaudeChoice | null = null;
/** The named model that last did not answer (Claude's usual one did), or null. */
let fellBack: string | null = null;
const listeners = new Set<() => void>();

function tell(): void {
	for (const fn of listeners) fn();
}

export function claudeChoice(): ClaudeChoice {
	if (choice) return choice;
	if (typeof window === "undefined") return AUTOMATIC;
	choice = AUTOMATIC;
	try {
		const saved = JSON.parse(window.localStorage.getItem(CHOICE_KEY) ?? "null") as Partial<ClaudeChoice> | null;
		const model = CLAUDE_MODELS.some((m) => m.id === saved?.model) ? (saved?.model ?? null) : null;
		const effort = saved?.effort === "low" || saved?.effort === "medium" || saved?.effort === "high" ? saved.effort : null;
		choice = { model, effort };
	} catch {
		/* nothing saved, or storage is closed: Automatic */
	}
	return choice;
}

export function setClaudeChoice(next: ClaudeChoice): void {
	choice = { model: next.model, effort: next.effort };
	fellBack = null;
	try {
		window.localStorage.setItem(CHOICE_KEY, JSON.stringify(choice));
	} catch {
		/* kept for this visit only */
	}
	tell();
}

/** The picked model's id when the last answer came from Claude's usual model instead. */
export function claudeFellBack(): string | null {
	return fellBack;
}

export function subscribeClaude(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

/** What the artifact's bridge hands the page (Claude's `sample` function, as it is). */
export interface ClaudePlan {
	complete(
		input: string | Turn[],
		options?: {
			signal?: AbortSignal;
			modelTier?: "quick" | "default" | "complex";
			model?: string;
			effort?: ClaudeEffort;
			cache?: boolean;
			images?: Blob[];
		},
	): Promise<{ text: string; truncated?: boolean; modelApplied?: string }>;
}

/** Claude on the person's plan, when this page is the artifact and Claude offers it. */
export function claudePlan(): ClaudePlan | null {
	if (typeof window === "undefined") return null;
	const plan = (window as unknown as { actionEditorClaude?: ClaudePlan }).actionEditorClaude;
	return plan && typeof plan.complete === "function" ? plan : null;
}

/**
 * Whether this page is the copy published as a Claude artifact (its page
 * carries the artifact's manifest: scripts/artifact/build.mjs). Known from the
 * first render, before Claude has answered whether it may be asked
 * (`claudePlan()` arrives later); for what the artifact should never show.
 */
export function isClaudeArtifact(): boolean {
	return typeof document !== "undefined" && typeof document.getElementById === "function" && document.getElementById("claude-artifacts-manifest") !== null;
}

/**
 * In the artifact, every model question goes to Claude: nothing downloads a
 * model there. Waits up to `ms` for the bridge to hand Claude over (it asks
 * Claude when the page opens), then throws in plain words. Elsewhere it
 * returns at once.
 */
export async function requireClaudeInArtifact(ms = 15_000, signal?: AbortSignal): Promise<void> {
	if (!isClaudeArtifact() || claudePlan()) return;
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (signal?.aborted) throw new Error("Stopped");
		await new Promise((r) => setTimeout(r, 250));
		if (claudePlan()) return;
	}
	throw new Error(
		"Claude is not available to Action Editor here yet. Reopen the app and choose Allow when Claude asks, or use the website.",
	);
}

/** What to tell the person, by Claude's error code. */
const WHY: Record<string, string> = {
	not_granted: "Claude was not allowed for Action Editor. Reopen the app and choose Allow when Claude asks, or use the website.",
	rate_limited: "Claude is busy or your Claude plan has reached its limit for now. Try again in a little while.",
	prompt_too_large: "That is more than Claude takes in one question here. Try with less at a time.",
	refused: "Claude declined to answer that.",
	session_expired: "Your Claude session ended. Reopen Action Editor in Claude.",
	sampling_disabled: "Asking Claude is turned off for this Claude account.",
	capability_disabled: "Asking Claude is turned off for this Claude account.",
};

/** A picture's bytes as the file Claude takes, typed by its first bytes (JPEG unless it says otherwise). */
function pictureBlob(bytes: ArrayBuffer): Blob {
	const b = new Uint8Array(bytes, 0, Math.min(12, bytes.byteLength));
	const type =
		b[0] === 0x89 && b[1] === 0x50
			? "image/png"
			: b[0] === 0x47 && b[1] === 0x49
				? "image/gif"
				: b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45
					? "image/webp"
					: "image/jpeg";
	return new Blob([bytes], { type });
}

/** The answer without the ```json fence Claude sometimes puts round JSON. */
function unfenced(text: string): string {
	const m = text.trim().match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/);
	return m ? m[1].trim() : text;
}

export class ClaudePlanBackend implements LLMBackend {
	readonly name: LLMBackendId;
	notice: string | null = "Answered by Claude, on your own Claude plan.";

	constructor(standsInFor: LLMBackendId) {
		this.name = standsInFor;
	}

	async initialize(_modelId: string, onProgress?: ProgressCallback): Promise<void> {
		if (!claudePlan()) throw new Error("Claude is not available on this page.");
		onProgress?.(1, "Claude is ready (your own Claude plan)");
	}

	async complete(prompt: string, options?: CompletionOptions): Promise<string> {
		const plan = claudePlan();
		if (!plan) throw new Error("Claude is not available on this page.");
		const images = (options?.images ?? []).filter((b) => b.byteLength > 0).map(pictureBlob);
		const wantsJson = Boolean(options?.schema || options?.json);
		let ask = prompt;
		if (options?.schema) {
			ask += `\n\nReply with one JSON value only, no other text and no code fence. It must satisfy this JSON Schema:\n${JSON.stringify(options.schema)}`;
		} else if (options?.json) {
			ask += "\n\nReply with JSON only, no other text and no code fence.";
		}
		const input: Turn[] = [];
		if (options?.systemPrompt?.trim()) input.push({ role: "user", content: options.systemPrompt });
		input.push({ role: "user", content: ask });
		// A short answer (a title, a yes or no) does not need the slower tiers.
		// A question about pictures is never the quick tier's: it has to look.
		const modelTier = options?.thinking ? "complex" : !images.length && (options?.maxTokens ?? 1024) <= 128 ? "quick" : "default";
		try {
			const picked = claudeChoice();
			const { text, modelApplied } = await plan.complete(input, {
				signal: options?.signal,
				// A named model that cannot answer for this person falls back to the tier.
				modelTier,
				...(picked.model ? { model: picked.model } : {}),
				...(picked.effort ? { effort: picked.effort } : {}),
				// A question asked for variety must not replay the last answer; a fixed one may.
				cache: options?.temperature === 0 && !images.length,
				...(images.length ? { images } : {}),
			});
			const missed = picked.model && modelApplied !== picked.model ? picked.model : null;
			if (missed !== fellBack) {
				fellBack = missed;
				tell();
			}
			return wantsJson ? unfenced(text) : text;
		} catch (err) {
			const code = (err as { code?: string } | null)?.code;
			if (code === "cancelled" || options?.signal?.aborted) throw new Error("Stopped");
			throw new Error((code && WHY[code]) || `Claude could not answer${code ? ` (${code})` : ""}. Try again.`);
		}
	}

	async isWebGPUAvailable(): Promise<boolean> {
		return false;
	}

	async dispose(): Promise<void> {
		// Nothing was loaded.
	}
}
