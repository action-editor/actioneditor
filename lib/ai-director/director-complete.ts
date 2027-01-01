/**
 * One director completion.
 *
 * Built In AI joins the shared question queue (Qwen 3.8 27B, then the Qwen
 * 3.5 9B editor when that box is down, then this browser's Qwen 3.5 4B). A
 * chosen browser model runs here. A person's own key (Claude, OpenAI,
 * Gemini) is asked through our server when it is kept on the account, and by
 * this tab when it is kept on this device. It uses none of our compute, so it
 * spends no trial credit and needs no plan. Every tier takes a JSON Schema, so the
 * storyboard writer, the clip board, and the intent router get the same
 * constrained replies wherever they run.
 */

import { acquireLlm, withLlm } from "../browser-ai/llm-session";
import { type DownloadMode, forgetDownloadDeclines, isDownloadConsentError } from "../browser-ai/download-consent";
import { getDeviceProbe } from "../browser-ai/device-probe";
import { runExclusive } from "../browser-ai/work-gate";
import { getModelById } from "../llm/backends/model-catalog";
import { wllamaGpuWasmSupported } from "../llm/backends/wllama-backend";
import { isMobileBrowser } from "../device/mobile";
import { claudePlan } from "../llm/backends/claude-plan-backend";
import { phoneRefusedMessage } from "../device/phone-local-ai";
import { DeviceRefusedError } from "../browser-ai/device-refused";
import { browserQwenBlockedReason, browserQwenNote } from "./local-fallback";
import {
	BROWSER_DIRECTOR_MODEL_ID,
	BUILTIN_AI_ID,
	BUILTIN_AI_LABEL,
	guestBrowserDirectorModel,
	isBrowserDirectorChoice,
	resolveDirectorModelChoice,
} from "./model-choice";
import { CLOUD_PROMPT_CHARS, CLOUD_SCHEMA_CHARS } from "./cloud-question";
import { OwnKeyError } from "../llm/own-keys/client";
import { completeWithOwnKeyHere, ownKeyProviderName, resolveOwnKeyHere } from "../llm/own-keys/here";
import { forgetUnlockDeclines } from "../llm/own-keys/unlock";
import { OWN_KEY_DIRECTOR_ID, type OwnKeyAnswer } from "../llm/own-keys/uses";
import { announceTrialUsed, type UpgradeRequest, upgradeFromBody } from "../plan/upgrade-offers";
import { getEditorHost } from "@/packages/editor-host";
import type { DeckProfile } from "./slide-deck";

export interface DirectorCompleteOpts {
	prompt: string;
	systemPrompt?: string;
	/** What this prompt and the ones after it begin with: a model in this browser reads it once. */
	beginning?: string;
	maxTokens?: number;
	temperature?: number;
	/** Qwen 3.8 design pass. The writer and every follow-up leave this unset. */
	thinking?: boolean;
	/**
	 * JSON Schema the reply must satisfy. Enforced by the decoder on every tier:
	 * llama-server on the box, llama.cpp inside wllama, WebLLM's grammar engine.
	 * Keep one frozen schema object per call site so grammar caches hit.
	 */
	schema?: Record<string, unknown>;
	/**
	 * The question is written for the cloud model (the open loop's, with every tool by name): when the cloud
	 * does not take it, BrowserAnswersError is thrown instead of asking this browser's model the same.
	 */
	cloudOnly?: boolean;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
}

/** The cloud did not take a `cloudOnly` question: this browser's model answers, and is asked in its own way (director-runtime.ts). */
export class BrowserAnswersError extends Error {
	constructor() {
		super("Built In AI answers in this browser now. Send your message again.");
		this.name = "BrowserAnswersError";
	}
}

/**
 * The director video and turn the user's current message belongs to. Every
 * question asked while answering it shares that turn's trial credit, so the
 * chat sets it once per message instead of threading it through each ask.
 */
let currentTurn: { threadId: string; turn: number } | null = null;
/** The turn's first cloud ask was answered: later asks share its credit and say nothing. */
let turnNoted = false;

/** The person closed the unlock question for this message: its later steps do not ask again. */
let turnKeyLocked = false;

/** The cloud handed one of this message's questions back: the others go to this browser's model at once. */
let turnInBrowser = false;

export function setDirectorTurn(turn: { threadId: string; turn: number } | null): void {
	currentTurn = turn;
	turnInBrowser = false;
	turnNoted = false;
	turnKeyLocked = false;
	// A new message asks about a download again, even right after a "Not now",
	// and about the master password for a key kept on this device.
	if (turn) {
		forgetDownloadDeclines();
		forgetUnlockDeclines();
	}
}

let catalogPromise: Promise<string> | null = null;

export function directorToolCatalogText(): Promise<string> {
	if (typeof window === "undefined") return Promise.resolve("");
	// A guest's catalog also holds the tools of desktop plugins, which come and go with them: read at each ask.
	if (!getEditorHost().director.accountTools) catalogPromise = null;
	if (!catalogPromise) {
		// A guest's catalog is what this tab can run: the static browser-tool
		// list plus the tools over what this browser holds (guest-tools.ts).
		catalogPromise = !getEditorHost().director.accountTools
			? import("./guest-tools").then((m) => m.guestToolCatalogText()).catch(() => "")
			: fetch("/api/ai-director/tools", { credentials: "include" })
			.then(async (res) => {
				if (!res.ok) return "";
				const data = (await res.json()) as { catalog?: string };
				return typeof data.catalog === "string" ? data.catalog : "";
			})
			.catch(() => "");
	}
	return catalogPromise;
}

/**
 * Warm the Director's browser model (the menu calls this when a model is
 * picked). Loads through the shared session so the ledger counts it and the
 * task surfaces reuse the same load; the lease is released at once.
 *
 * `download`: "never" (the default) warms only a model already in this
 * browser, so showing the menu never starts a download; "ask" when the person
 * just picked the model, which shows its size and loads after a yes.
 */
export async function ensureDirectorLocalModel(
	modelId: string,
	onProgress?: (pct: number) => void,
	opts: { download?: DownloadMode } = {},
): Promise<void> {
	const entry = getModelById(modelId);
	if (!entry || entry.backend === "remote") {
		throw new Error("That model only runs on the GPU box.");
	}
	const lease = await acquireLlm({
		task: "director",
		modelId,
		backendId: entry.backend,
		reason: "director:warm",
		priority: "background",
		noFallback: true,
		download: opts.download ?? "never",
		onProgress: (pct) => onProgress?.(Math.round(pct * 100)),
	});
	lease.release();
}

/**
 * The Director's reply when its browser model was not downloaded: what
 * happened and what to do, on one line under 240 characters so the chat shows
 * it as written.
 */
export function notDownloadedReply(
	err: { declined?: boolean; message: string },
	label: string,
	size: string | null,
	builtinHint: boolean,
): string {
	const sized = size ? ` (${size}, kept for next time)` : "";
	const base = err.declined
		? `I need ${label} to answer in this browser, and it was not downloaded. Send your message again and choose Download to get it${sized}.`
		: `I need ${label} to answer here, and it is not downloaded in this browser yet${size ? ` (${size})` : ""}.`;
	return builtinHint ? `${base} Or choose ${BUILTIN_AI_LABEL} in the model menu above.` : base;
}

/** llama.cpp's words for a prompt over the model's limit: "request (9200 tokens) exceeds the available context size (8192 tokens), try increasing it". */
const isTooLongError = (err: unknown) => err instanceof Error && /exceeds the available context size/i.test(err.message);

export function tooLongReply(label: string): string {
	return `Your message and this project's timeline are more than ${label} can read at once. Choose another model in the menu above.`;
}

/**
 * One completion on a browser model. The lease holds the model for the whole
 * generation, and the work gate makes it the only heavy job in the browser, so
 * an idle transcription pauses instead of competing for the CPU.
 */
async function completeLocal(
	modelId: string,
	opts: DirectorCompleteOpts,
	label = "AI Director",
	/**
	 * A chat turn: a model that was not downloaded becomes the Director's reply
	 * (notDownloadedReply), pointing at Built In AI when the person picked this
	 * browser model. Other work gets the plain "was not downloaded" error.
	 */
	chat: { builtinHint: boolean } | null = null,
): Promise<string> {
	// On a phone the Director's model loads only when the phone's browser can
	// hold it (lib/device/local-ai-fit.ts). None fits one today: the smallest it can
	// use needs about 2.3 GB, and a phone's browser allows 2 GB at most. A
	// guest is told so, with the cloud as an option; an account's Built In AI
	// answers from the cloud.
	const refusal = phoneRefusedMessage("director-llm");
	if (refusal) {
		throw new DeviceRefusedError(
			!getEditorHost().director.accountTools
				? refusal
				: "Browser models do not run on a phone. Choose Built In AI in the Director's model menu.",
		);
	}
	const entry = getModelById(modelId);
	try {
		return await runExclusive(
			"llm-generate",
			{ priority: "interactive", label, signal: opts.signal },
			// The gate's signal carries the chat's Stop and a cancel from the work list.
			(signal) =>
				withLlm(
					{
						task: "director",
						modelId,
						backendId: entry?.backend,
						reason: "director:complete",
						priority: "interactive",
						signal,
						noFallback: true,
						// A model that is not downloaded yet shows its size and waits for a yes.
						download: "ask",
						onProgress: (pct, message) => {
							const p = Math.round(pct * 100);
							opts.onStatus?.(p > 0 && p < 100 ? `Loading your browser model… ${p}%` : message || "Loading your browser model…");
						},
					},
					async ({ engine }) => {
						if (signal.aborted) throw new Error("Stopped");
						return engine.complete(opts.prompt, {
							systemPrompt: opts.systemPrompt,
							beginning: opts.beginning,
							maxTokens: opts.maxTokens,
							temperature: opts.temperature,
							thinking: opts.thinking === true,
							schema: opts.schema,
							signal,
						});
					},
				),
		);
	} catch (err) {
		if (chat && isTooLongError(err)) throw new Error(tooLongReply(entry?.label ?? modelId));
		if (!chat || !isDownloadConsentError(err)) throw err;
		const size = entry?.sizeLabel ? entry.sizeLabel.replace(/^~\s*/, "about ") : null;
		throw new Error(
			notDownloadedReply(err, entry?.label ?? modelId, size, chat.builtinHint && getEditorHost().director.accountTools),
		);
	}
}

/** How long the chat waits on a queued question before it gives up on it. */
const DIRECTOR_ASK_WAIT_MS = 4 * 60_000;

/**
 * Withdraw a question nobody is waiting for any more, so a GPU box does not spend
 * a completion on it. Best effort: a question that already finished just 404s.
 */
function cancelDirectorAsk(jobId: string): void {
	if (typeof fetch !== "function") return;
	void fetch(`/api/mcp/jobs/${encodeURIComponent(jobId)}?cascade=0`, {
		method: "DELETE",
		credentials: "include",
		keepalive: true,
	}).catch(() => {});
}

/**
 * Load Qwen 3.5 4B in this tab — unless this is a phone, where a 2.7 GB model
 * gets the tab killed. Without WebGPU (or without the JSPI build) it runs on the
 * CPU, slower but real. See local-fallback.ts.
 */
async function completeWithBrowserQwen(opts: DirectorCompleteOpts): Promise<string> {
	const webgpu = await browserGpuUsable();
	const device = { isMobile: isMobileBrowser(), webgpu };
	const blocked = browserQwenBlockedReason(device);
	if (blocked) throw new Error(blocked);
	lastTier = webgpu ? "browser-gpu" : "browser-cpu";
	opts.onStatus?.(browserQwenNote(device) ?? "Loading Built In AI…");
	return completeLocal(BROWSER_DIRECTOR_MODEL_ID, opts, "AI Director", { builtinHint: false });
}

/** This browser's model answers for Built In AI, unless the question was written for the cloud's alone. */
async function answerHere(opts: DirectorCompleteOpts): Promise<string> {
	if (!opts.cloudOnly) return completeWithBrowserQwen(opts);
	lastTier = (await browserGpuUsable()) ? "browser-gpu" : "browser-cpu";
	throw new BrowserAnswersError();
}

/** WebGPU the browser model can use: a real adapter, plus the JSPI build wllama's GPU wasm needs. */
async function browserGpuUsable(): Promise<boolean> {
	try {
		const probe = await getDeviceProbe();
		return !!probe.webgpu && !probe.webgpu.software && wllamaGpuWasmSupported();
	} catch {
		return false;
	}
}

/** What this device can do with the browser model: its graphics card, its processor (slower), or nothing (a phone). */
export async function browserModelFit(): Promise<"gpu" | "cpu" | "none"> {
	if (isMobileBrowser()) return claudePlan() ? "cpu" : "none"; // Claude answers in the artifact
	return (await browserGpuUsable()) ? "gpu" : "cpu";
}

/**
 * One completion on this computer's own model, whatever the Director's menu
 * says: work a person started from a button (the cards of a video) that has
 * to run without a server. `label` names it in the work list.
 */
export function completeOnThisComputer(opts: DirectorCompleteOpts, label = "AI Director"): Promise<string> {
	return completeLocal(BROWSER_DIRECTOR_MODEL_ID, opts, label);
}

/** The cloud model did not take the question: the plan does not cover it (`upgrade`), or no box is up. */
export class CloudNotCoveredError extends Error {
	readonly upgrade: UpgradeRequest | null;
	constructor(message: string, upgrade: UpgradeRequest | null) {
		super(message);
		this.name = "CloudNotCoveredError";
		this.upgrade = upgrade;
	}
}

/**
 * One completion on the cloud model and nowhere else. Spends no trial credit:
 * an account whose plan does not cover cloud work gets CloudNotCoveredError
 * with the upgrade to offer, and the caller decides what happens next.
 */
export async function completeOnCloud(opts: DirectorCompleteOpts): Promise<string> {
	const res = await fetch("/api/ai-director/ask", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			prompt: opts.prompt,
			systemPrompt: opts.systemPrompt ?? null,
			maxTokens: opts.maxTokens ?? null,
			temperature: opts.temperature ?? null,
			thinking: opts.thinking === true,
			...(opts.schema ? { schema: opts.schema } : {}),
		}),
		signal: opts.signal,
	});
	const data = (await res.json().catch(() => null)) as { jobId?: string; text?: string; fallback?: string; error?: string } | null;
	if (res.status === 401) throw new CloudNotCoveredError("This needs an account.", null);
	if (data?.fallback) {
		const upgrade = upgradeFromBody(data);
		throw new CloudNotCoveredError(upgrade ? "Your plan does not include cloud work." : "Our servers are busy right now. Try again in a few minutes.", upgrade);
	}
	if (!res.ok) throw new Error(data?.error || "Built In AI failed");
	if (typeof data?.text === "string" && data.text.trim()) return data.text;
	if (!data?.jobId) throw new Error("Built In AI did not start");
	try {
		return await pollJob(data.jobId, opts);
	} catch (err) {
		cancelDirectorAsk(data.jobId);
		throw err;
	}
}

/** Where the last Built In AI answer came from. A deck started after a fallback is budgeted for the browser. */
let lastTier: "box" | "browser-gpu" | "browser-cpu" = "box";

/**
 * The writer's budget profile for the tier about to answer: the box runs the
 * full writer; a browser model on WebGPU runs it with fewer AI shots; a
 * browser model on the CPU skips the review pass.
 */
export async function directorDeckProfile(): Promise<DeckProfile> {
	const choice = await resolveDirectorModelChoice();
	const deviceModels = !getEditorHost().director.accountTools;
	// An account's key is a cloud model: the full writer, whatever answered last.
	// A guest's key changes who answers and nothing else: the deck is budgeted
	// for the device, as it is for the guest's browser model.
	if (choice === OWN_KEY_DIRECTOR_ID && !deviceModels) return "box";
	const browser = deviceModels || isBrowserDirectorChoice(choice) || lastTier !== "box";
	if (!browser) return "box";
	return (await browserGpuUsable()) ? "gpu4b" : "cpu4b";
}

async function pollJob(jobId: string, opts: DirectorCompleteOpts): Promise<string> {
	const deadline = Date.now() + DIRECTOR_ASK_WAIT_MS;
	while (Date.now() < deadline) {
		if (opts.signal?.aborted) throw new Error("Stopped");
		await new Promise((resolve) => setTimeout(resolve, 1500));
		const res = await fetch(`/api/ai-director/ask?jobId=${encodeURIComponent(jobId)}`, {
			credentials: "include",
			signal: opts.signal,
		});
		const data = (await res.json().catch(() => null)) as {
			status?: string;
			text?: string;
			error?: string;
		} | null;
		if (!res.ok) throw new Error(data?.error || "Built In AI failed");
		if (data?.status === "done") return String(data.text ?? "");
		if (data?.status === "error") throw new Error(data.error || "Built In AI failed");
		opts.onStatus?.(
			data?.status === "running" ? "Built In AI is answering…" : "Sending that to Built In AI…",
		);
	}
	throw new Error("Built In AI is still queued. Try again in a moment.");
}

/** What answers when the key cannot: Built In AI for an account, the browser model for a guest. */
function afterKeyLabel(): string {
	return !getEditorHost().director.accountTools ? "Your browser model" : BUILTIN_AI_LABEL;
}

/**
 * One completion through the person's own key: through our server for a key
 * kept on the account, from this tab for a key kept on this device. Returns
 * null when the key cannot be used (none for the Director any more, the
 * provider refused it, or a device key stayed locked): Built In AI answers
 * that call, or a guest's browser model. A limit or a failure at the provider
 * is the reply, in the provider's own words. `thinking` is a box setting and
 * is not sent.
 */
async function completeWithOwnKey(opts: DirectorCompleteOpts): Promise<string | null> {
	let answer: OwnKeyAnswer | null = null;
	let name = "your AI key";
	try {
		// A message the person just sent: a locked device key asks for the master
		// password, once per message.
		answer = await resolveOwnKeyHere("director", { ask: !turnKeyLocked, signal: opts.signal });
		if (!answer) {
			opts.onStatus?.(`Your key is no longer set for the AI Director. ${afterKeyLabel()} is answering…`);
			return null;
		}
		name = ownKeyProviderName(answer);
		opts.onStatus?.(`Asking ${name}…`);
		return await completeWithOwnKeyHere(
			answer,
			"director",
			{
				prompt: opts.prompt,
				systemPrompt: opts.systemPrompt,
				maxTokens: opts.maxTokens,
				temperature: opts.temperature,
				schema: opts.schema,
			},
			opts.signal,
		);
	} catch (err) {
		if (opts.signal?.aborted) throw new Error("Stopped");
		if (!(err instanceof OwnKeyError)) {
			throw new Error(`I could not reach ${name}. Check your connection and send that again.`);
		}
		if (err.code === "locked") {
			turnKeyLocked = true;
			opts.onStatus?.(`Your key on this device is locked. ${afterKeyLabel()} is answering…`);
			return null;
		}
		if (err.code === "no_key" || err.code === "key_refused") {
			opts.onStatus?.(
				err.code === "key_refused"
					? `${name} did not accept your key. ${afterKeyLabel()} is answering…`
					: `Your key is no longer set for the AI Director. ${afterKeyLabel()} is answering…`,
			);
			return null;
		}
		// "rate_limited", "failed": one line from the provider, shown as written.
		throw new Error(err.message);
	}
}

/** One prompt. A person's key asks its provider; Built In AI queues; a browser model runs locally. */
export async function completeDirectorPrompt(opts: DirectorCompleteOpts): Promise<string> {
	const choice = await resolveDirectorModelChoice();
	let keyFailed = false;
	if (choice === OWN_KEY_DIRECTOR_ID) {
		const text = await completeWithOwnKey(opts);
		if (text !== null) return text;
		keyFailed = true;
		// A guest has no Built In AI and nothing of theirs goes to our server:
		// the browser model answers, as it does for a guest with no key.
		if (!getEditorHost().director.accountTools) return completeLocal(guestBrowserDirectorModel(), opts, "AI Director", { builtinHint: false });
	} else if (choice !== BUILTIN_AI_ID) {
		return completeLocal(choice, opts, "AI Director", { builtinHint: true });
	}

	const tooLongForCloud = opts.prompt.length > CLOUD_PROMPT_CHARS || (opts.schema ? JSON.stringify(opts.schema).length > CLOUD_SCHEMA_CHARS : false);
	if (turnInBrowser || tooLongForCloud) return answerHere(opts);

	// After a key that did not work, its line stays up until the box reports.
	if (!keyFailed) opts.onStatus?.("Waiting for Built In AI…");
	const res = await fetch("/api/ai-director/ask", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			prompt: opts.prompt,
			systemPrompt: opts.systemPrompt ?? null,
			maxTokens: opts.maxTokens ?? null,
			temperature: opts.temperature ?? null,
			thinking: opts.thinking === true,
			...(opts.schema ? { schema: opts.schema } : {}),
			...(currentTurn ? { trial: { ...currentTurn, first: !turnNoted } } : {}),
		}),
		signal: opts.signal,
	});
	const data = (await res.json().catch(() => null)) as {
		jobId?: string;
		text?: string;
		fallback?: string;
		error?: string;
		upgrade?: unknown;
	} | null;
	// Also the answer when the plan does not cover the cloud director.
	if (data?.fallback === "qwen9b") {
		const out = upgradeFromBody(data)?.trial;
		if (out && !turnNoted) {
			// Once a turn: the free cloud director ran out and this tab answers instead.
			turnNoted = true;
			announceTrialUsed({ bucket: out.bucket, remaining: 0, limit: 0, exhausted: true });
		}
		turnInBrowser = currentTurn !== null;
		return answerHere(opts);
	}
	if (res.ok) turnNoted = true;
	if (!res.ok) throw new Error(data?.error || "Built In AI failed");
	if (typeof data?.text === "string" && data.text.trim()) {
		lastTier = "box";
		return data.text;
	}
	if (!data?.jobId) throw new Error("Built In AI did not start");
	try {
		const text = await pollJob(data.jobId, opts);
		lastTier = "box";
		return text;
	} catch (err) {
		// Whatever happens next, this tab is no longer waiting on that row: the user
		// stopped, the wait ran out, or the answer comes from the browser model.
		cancelDirectorAsk(data.jobId);
		if (opts.signal?.aborted) throw err;
		const message = err instanceof Error ? err.message : String(err);
		if (/still queued/i.test(message)) throw err;
		return answerHere(opts);
	}
}
