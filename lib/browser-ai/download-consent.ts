/**
 * Asking before a large model download.
 *
 * A browser model is gigabytes the first time it loads: Qwen 3.5 4B is about
 * 2.7 GB to download and about 3.7 GB of memory while it runs. Every load of
 * a language model (llm-session.ts) or the picture model (browser-understand)
 * comes through here first, and so does every other model of 50 MB or more:
 * Whisper, Kokoro, the translation pairs, CLIP, the video search models and
 * the meaning search model (model-downloads.ts, speech-download.ts). A family's
 * own load checks again without asking (guardDownload), and a load one tab
 * runs for another waits for this tab's open question; a yes is told to the
 * other tabs of the browser. A model whose weights are already in this browser,
 * or on this computer in the desktop app, loads as before. One that is not
 * shows its name, its size and what it is for, and only "Download" starts the
 * download. Work nobody started by hand (the idle preload, the warm-up while
 * the Director chat is open, a hidden editor session) never asks: it loads
 * only what is already here and otherwise fails with DownloadConsentError.
 *
 * A yes holds for the rest of the page's life; a no is remembered for a few
 * seconds, so the retries of one request do not ask again, and a new click
 * (forgetDownloadDeclines) always asks. The question itself is drawn by
 * ModelDownloadConsent, which BrowserAiBoot mounts; with nothing mounted to
 * draw it, the browser's own confirm box asks.
 *
 * A model a person added from a file (`fromFile`, own-model-file.ts) has no
 * download to agree to: its copy is in this browser, or only the person can
 * bring the file back, and the error says that instead of asking.
 */

import { claudePlan } from "@/lib/llm/backends/claude-plan-backend";
import { machineLlm } from "../desktop/machine-programs";
import { getModelById, type ModelEntry, parseModelSizeMb } from "../llm/backends/model-catalog";
import { isOwnFileUrl } from "../llm/backends/own-models";
import { isBuiltinLLMBackendId } from "../llm/backends/registry";
import type { LLMBackendId, LLMBackendRef } from "../llm/backends/types";
import { isGgufCached, isLlmCached } from "./model-storage";
import { estimateLlmBytes } from "./model-sizes";
import { browserAiText, messagePattern, pageBytes, pageLanguageName, pageTextInEveryLocale, translateKnownEnglish } from "../i18n/page-text";
import { LANG_NAME } from "../speech/script-lang";
import { MB } from "./types";

/**
 * "ask": a person started this; show the question when the model is not here.
 * "never": background work; fail without asking when the model is not here.
 * "granted": the person already said yes elsewhere (the AI window loads for the tab that asked).
 */
export type DownloadMode = "ask" | "never" | "granted";

/** One model that may need a download. */
export interface DownloadTarget {
	/** One per model and source: "wllama:qwen3.5-4b". */
	key: string;
	/** "Qwen 3.5 4B". */
	label: string;
	downloadBytes: number | null;
	/** Memory while it runs, weights and working space together. */
	memoryBytes: number | null;
	/** Copied in from the person's own file: there is no address to download it from. */
	fromFile?: boolean;
	/** True when the weights are here already; null when this browser cannot tell. */
	present: () => Promise<boolean | null>;
}

/** The question on screen. */
export interface DownloadAsk {
	readonly id: number;
	readonly key: string;
	readonly label: string;
	/** What the model is for, one sentence. */
	readonly purpose: string | null;
	readonly downloadBytes: number | null;
	readonly memoryBytes: number | null;
	/** The browser says it has no room for the download. */
	readonly lowSpace: boolean;
}

/** The progress line a load shows while its download question is on screen. */
export const DOWNLOAD_WAIT_MESSAGE = "Waiting for your answer about the download…";

/**
 * A running agent job's progress while this page waits on a download
 * question (mcp-relay-client watchDownloadAsk). DOWNLOAD_WAIT_MESSAGE is
 * written to the person; this one is for the agent, which has to tell them
 * to answer in the tab.
 */
export function downloadAskJobProgress(ask: { label: string; downloadBytes: number | null }): {
	phase: string;
	message: string;
	progress: number;
} {
	const mb = ask.downloadBytes && ask.downloadBytes > 0 ? Math.round(ask.downloadBytes / 1_048_576) : null;
	const what = mb ? `${ask.label} (about ${mb} MB)` : ask.label;
	return {
		phase: "waiting_for_person",
		message: `Waiting for the person at the browser tab to allow downloading ${what}. Ask them to click Download in their Action Editor tab, or Not now to cancel this call.`,
		progress: 5,
	};
}

export interface CheckDownloadOptions {
	mode?: DownloadMode;
	purpose?: string | null;
	signal?: AbortSignal;
	/** Called once the question is on screen, before the answer. */
	onAsk?: () => void;
}

/** "about 300 MB" is in the messages; this is the size alone, in the page's language. */
function sizeWords(bytes: number | null): string | null {
	return bytes && bytes > 0 ? pageBytes(bytes) : null;
}

/** An English language name in a model's label or purpose ("Spanish"), in the page's language. */
function languageName(english: string): string {
	const code = Object.entries(LANG_NAME).find(([, name]) => name === english)?.[0];
	return code ? pageLanguageName(code) : english;
}

const mapLanguage = (name: string, value: string) => (name === "source" || name === "target" ? languageName(value) : value);

/**
 * A download target's label in the page's language. Labels stay English in
 * the code (lib/speech/model-errors.ts reads Whisper's); a model's own name
 * ("Qwen 3.5 4B") is not in the messages and is shown as it is.
 */
export function modelLabelText(label: string): string {
	return translateKnownEnglish("browserAi", "labels", label, mapLanguage);
}

/** What a model is for (model-downloads.ts, llm-session.ts) in the page's language. */
export function modelPurposeText(purpose: string): string {
	return translateKnownEnglish("browserAi", "purposes", purpose, mapLanguage);
}

/**
 * The model was not loaded because it is not here: the person said no to the
 * download (`declined`), nobody was asked (background work, a hidden page), or
 * it came from a file whose copy is gone (`fromFile`).
 */
export class DownloadConsentError extends Error {
	override readonly name = "DownloadConsentError";
	readonly declined: boolean;
	readonly label: string;
	readonly downloadBytes: number | null;
	constructor(target: Pick<DownloadTarget, "label" | "downloadBytes" | "fromFile">, declined: boolean) {
		const size = target.fromFile ? null : sizeWords(target.downloadBytes);
		const key = target.fromFile ? "download.fileGone" : `download.${declined ? "declined" : "notHere"}${size ? "Sized" : ""}`;
		super(browserAiText(key, { label: modelLabelText(target.label), ...(size ? { size } : {}) }));
		this.declined = declined;
		this.label = target.label;
		this.downloadBytes = target.downloadBytes;
	}
}

/** The sentences a DownloadConsentError says, matched when only the words crossed (another tab's answer). */
const wordsIn = (...keys: string[]) => keys.flatMap((key) => pageTextInEveryLocale("browserAi", key)).map(messagePattern);
const DECLINED_WORDS = wordsIn("download.declined", "download.declinedSized");
const NOT_HERE_WORDS = wordsIn("download.notHere", "download.notHereSized", "download.fileGone");
const saysAny = (patterns: RegExp[], message: string) => patterns.some((re) => re.test(message));

/**
 * Also true for the error after it crossed to another realm, where only its
 * name survives, or only its words (a task another tab ran comes back as a
 * SharedModelError carrying the message).
 */
export function isDownloadConsentError(
	err: unknown,
): err is Error & { declined?: boolean; label?: string; downloadBytes?: number | null } {
	if (err instanceof DownloadConsentError || (err instanceof Error && err.name === "DownloadConsentError")) return true;
	return err instanceof Error && (saysAny(DECLINED_WORDS, err.message) || saysAny(NOT_HERE_WORDS, err.message));
}

/** Whether a person answered no (true), or nobody was asked (false); null for another error. */
export function downloadConsentDeclined(err: unknown): boolean | null {
	if (!isDownloadConsentError(err)) return null;
	if (typeof err.declined === "boolean") return err.declined;
	return saysAny(DECLINED_WORDS, err.message);
}

/** The question's words, for the dialog and the browser's confirm box alike. */
export function downloadAskLines(ask: Pick<DownloadAsk, "label" | "purpose" | "downloadBytes" | "memoryBytes" | "lowSpace">): {
	title: string;
	lines: string[];
	/** Shown apart from the lines: the browser says there is no room. */
	warning: string | null;
} {
	const lines: string[] = [];
	if (ask.purpose) lines.push(modelPurposeText(ask.purpose));
	const size = sizeWords(ask.downloadBytes);
	lines.push(size ? browserAiText("download.sizeLine", { size }) : browserAiText("download.onceLine"));
	const memory = sizeWords(ask.memoryBytes);
	if (memory) lines.push(browserAiText("download.memoryLine", { size: memory }));
	return {
		title: browserAiText("download.title", { label: modelLabelText(ask.label) }),
		lines,
		warning: ask.lowSpace ? browserAiText("download.lowSpace") : null,
	};
}

// ── Page state ───────────────────────────────────────────────────────────────

/** How long a no stands before the same model is asked about again (the retries of one request). */
export const DECLINE_QUIET_MS = 5_000;
/** How long a "the weights are here" answer is trusted without looking again. */
const PRESENT_MEMO_MS = 60_000;

const agreed = new Set<string>();
const declinedAt = new Map<string, number>();
const presentAt = new Map<string, number>();
/**
 * Checks still deciding, per model: each settles true once the model may load
 * (here already, or a yes) and false otherwise. A load that runs for another
 * tab waits on them (downloadAllowed's waitForAnswer), so a second tab asking
 * while the first tab's question is up gets the first tab's answer, not a
 * "not downloaded".
 */
const deciding = new Map<string, Set<Promise<boolean>>>();

/** What the tabs of one browser tell each other: a yes for a model holds in all of them. */
type ConsentNews = { type: "agreed"; key: string };

interface ConsentChannel {
	post(news: ConsentNews): void;
	close(): void;
}

interface ConsentDeps {
	now(): number;
	/** No page: a test or a worker boot. Nothing downloads into a browser there. */
	noPage(): boolean;
	/** A box's Chrome: our own machine, which downloads what its work needs. */
	boxPage(): boolean;
	/** A hidden editor session: nobody can see a question there. */
	hiddenPage(): boolean;
	/**
	 * A page run for someone elsewhere (a Space's editor tab, driven for a
	 * node-link job): nobody is in front of it, so it never answers a question
	 * itself; the question waits for the job's answer, from the person who sent it.
	 */
	remotePage(): boolean;
	hasRoomFor(bytes: number): Promise<boolean | null>;
	confirm(text: string): boolean;
	/** The other tabs of this browser; null where there are none to tell (a test, a worker). */
	openChannel(onNews: (news: ConsentNews) => void): ConsentChannel | null;
}

type PageWindow = { __isSaladWorker?: boolean; __editorRealmRole?: string; __askRemotePerson?: boolean };

function pageWindow(): PageWindow | null {
	return typeof window === "undefined" ? null : (window as unknown as PageWindow);
}

const defaultDeps: ConsentDeps = {
	now: () => Date.now(),
	noPage: () => typeof window === "undefined",
	boxPage: () => pageWindow()?.__isSaladWorker === true,
	hiddenPage: () => pageWindow()?.__editorRealmRole === "session",
	remotePage: () => pageWindow()?.__askRemotePerson === true,
	hasRoomFor: async (bytes) => {
		const { hasRoomFor } = await import("./model-storage");
		return hasRoomFor(bytes);
	},
	confirm: (text) => {
		try {
			return typeof window !== "undefined" && typeof window.confirm === "function" && window.confirm(text);
		} catch {
			return false;
		}
	},
	openChannel: (onNews) => {
		if (typeof window === "undefined" || typeof BroadcastChannel === "undefined") return null;
		try {
			const ch = new BroadcastChannel("ec-model-download-consent");
			ch.onmessage = (ev: MessageEvent) => {
				const news = ev.data as Partial<ConsentNews> | null;
				if (news?.type === "agreed" && typeof news.key === "string") onNews({ type: "agreed", key: news.key });
			};
			// Node's BroadcastChannel (a test with a page stand-in) would hold the
			// process open; browsers have no unref and keep the channel as is.
			(ch as { unref?: () => void }).unref?.();
			return { post: (news) => ch.postMessage(news), close: () => ch.close() };
		} catch {
			return null;
		}
	},
};

let deps: ConsentDeps = defaultDeps;
let channel: ConsentChannel | null | undefined;

/** Another tab's yes: it holds here too, and answers this tab's question about the same model. */
function hearNews(news: ConsentNews): void {
	if (news.type !== "agreed") return;
	agreed.add(news.key);
	declinedAt.delete(news.key);
	const p = queue.find((q) => q.ask.key === news.key);
	if (p) settle(p, true);
}

function tellOtherTabs(news: ConsentNews): void {
	if (channel === undefined) channel = deps.openChannel(hearNews);
	try {
		channel?.post(news);
	} catch {
		/* the other tabs ask for themselves */
	}
}

/** Listen for the other tabs' answers from the page's first question on. */
function listenToOtherTabs(): void {
	if (channel === undefined) channel = deps.openChannel(hearNews);
}

// ── The question queue ───────────────────────────────────────────────────────

interface PendingAsk {
	ask: DownloadAsk;
	waiting: Set<(yes: boolean) => void>;
}

const queue: PendingAsk[] = [];
const listeners = new Set<() => void>();
/** Mounted dialogs, oldest first; the first one draws the question. */
const askers: number[] = [];
let nextAskId = 1;
let nextAskerId = 1;

function emit(): void {
	for (const fn of [...listeners]) {
		try {
			fn();
		} catch {
			/* a listener's problem */
		}
	}
}

export function subscribeDownloadAsks(fn: () => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

/** The question waiting for an answer, if any. */
export function currentDownloadAsk(): DownloadAsk | null {
	return queue[0]?.ask ?? null;
}

/** The question for the dialog `askerId` to draw: only the first mounted dialog draws it. */
export function downloadAskFor(askerId: number): DownloadAsk | null {
	return askers[0] === askerId ? currentDownloadAsk() : null;
}

function settle(p: PendingAsk, yes: boolean): void {
	const i = queue.indexOf(p);
	if (i !== -1) queue.splice(i, 1);
	const waiting = [...p.waiting];
	p.waiting.clear();
	for (const fn of waiting) fn(yes);
	emit();
}

/** The person's answer to question `id`. */
export function answerDownloadAsk(id: number, yes: boolean): void {
	const p = queue.find((q) => q.ask.id === id);
	if (p) settle(p, yes);
}

/**
 * A dialog that can draw the question mounted. Unmounting the last one answers
 * whatever still waits with no: nothing on the page could show it any more.
 */
export function registerDownloadAsker(): { id: number; unregister: () => void } {
	const id = nextAskerId++;
	askers.push(id);
	emit();
	let gone = false;
	return {
		id,
		unregister: () => {
			if (gone) return;
			gone = true;
			const i = askers.indexOf(id);
			if (i !== -1) askers.splice(i, 1);
			// On a remote page the job's answer is still coming, dialog or none.
			if (askers.length === 0 && !deps.remotePage()) {
				for (const p of [...queue]) settle(p, false);
			}
			emit();
		},
	};
}

function waitForAnswer(
	target: DownloadTarget,
	extra: { purpose: string | null; lowSpace: boolean },
	signal: AbortSignal | undefined,
): Promise<boolean> {
	return new Promise<boolean>((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Stopped"));
			return;
		}
		let p = queue.find((q) => q.ask.key === target.key);
		const fresh = !p;
		if (!p) {
			p = {
				ask: {
					id: nextAskId++,
					key: target.key,
					label: target.label,
					purpose: extra.purpose,
					downloadBytes: target.downloadBytes,
					memoryBytes: target.memoryBytes,
					lowSpace: extra.lowSpace,
				},
				waiting: new Set(),
			};
			queue.push(p);
		}
		const pending = p;
		const done = (yes: boolean) => {
			signal?.removeEventListener("abort", onAbort);
			resolve(yes);
		};
		const onAbort = () => {
			pending.waiting.delete(done);
			// Nobody waits on the question any more: take it off the screen unanswered.
			if (pending.waiting.size === 0) {
				const i = queue.indexOf(pending);
				if (i !== -1) queue.splice(i, 1);
				emit();
			}
			reject(new Error("Stopped"));
		};
		pending.waiting.add(done);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (fresh) emit();
	});
}

async function isPresent(target: DownloadTarget): Promise<boolean> {
	// A cleared cache takes a file's copy for good, so that one is looked at every time.
	const at = target.fromFile ? undefined : presentAt.get(target.key);
	if (at !== undefined && deps.now() - at < PRESENT_MEMO_MS) return true;
	let here: boolean | null = null;
	try {
		here = await target.present();
	} catch {
		here = null;
	}
	if (here === true) presentAt.set(target.key, deps.now());
	return here === true;
}

/**
 * Resolve when `target` may load: it is here already, the person agreed, or
 * this is a box. Otherwise ask (mode "ask") and throw DownloadConsentError on
 * a no, or throw at once (mode "never", a hidden page). "Stopped" when
 * `signal` aborts while the question is up.
 */
export async function checkDownload(target: DownloadTarget, opts: CheckDownloadOptions = {}): Promise<void> {
	if (target.fromFile) return guardDownload(target);
	const mode = opts.mode ?? "ask";
	if (mode === "granted") {
		agreed.add(target.key);
		if (!deps.noPage()) tellOtherTabs({ type: "agreed", key: target.key });
		return;
	}
	if (agreed.has(target.key) || deps.noPage() || deps.boxPage()) return;
	listenToOtherTabs();
	let settleDecision: (mayLoad: boolean) => void = () => {};
	const decision = new Promise<boolean>((resolve) => {
		settleDecision = resolve;
	});
	let set = deciding.get(target.key);
	if (!set) {
		set = new Set();
		deciding.set(target.key, set);
	}
	set.add(decision);
	let mayLoad = false;
	try {
		await decide(target, mode, opts);
		mayLoad = true;
	} finally {
		settleDecision(mayLoad);
		set.delete(decision);
		if (set.size === 0 && deciding.get(target.key) === set) deciding.delete(target.key);
	}
}

async function decide(target: DownloadTarget, mode: DownloadMode, opts: CheckDownloadOptions): Promise<void> {
	if (await isPresent(target)) return;
	if (opts.signal?.aborted) throw new Error("Stopped");
	if (mode === "never" || deps.hiddenPage()) throw new DownloadConsentError(target, false);
	const last = declinedAt.get(target.key);
	if (last !== undefined && deps.now() - last < DECLINE_QUIET_MS) throw new DownloadConsentError(target, true);
	let lowSpace = false;
	if (target.downloadBytes) {
		try {
			lowSpace = (await deps.hasRoomFor(target.downloadBytes)) === false;
		} catch {
			lowSpace = false;
		}
	}
	const purpose = opts.purpose ?? null;
	let yes: boolean;
	if (askers.length === 0 && !deps.remotePage()) {
		const { title, lines, warning } = downloadAskLines({ ...target, purpose, lowSpace });
		opts.onAsk?.();
		yes = deps.confirm([title, ...lines, ...(warning ? [warning] : [])].join("\n\n"));
	} else {
		const answer = waitForAnswer(target, { purpose, lowSpace }, opts.signal);
		opts.onAsk?.();
		yes = await answer;
	}
	// Another tab's yes for this model, heard while the hasRoomFor check ran: no question.
	if (!yes && agreed.has(target.key)) yes = true;
	if (!yes) {
		declinedAt.set(target.key, deps.now());
		throw new DownloadConsentError(target, true);
	}
	declinedAt.delete(target.key);
	const fresh = !agreed.has(target.key);
	agreed.add(target.key);
	// The model downloads once for the whole browser: the other tabs need not ask.
	if (fresh) tellOtherTabs({ type: "agreed", key: target.key });
}

/** Wait until no check for `key` is deciding here, or one of them said yes. */
async function settleDecisions(key: string, signal?: AbortSignal): Promise<void> {
	for (;;) {
		const set = deciding.get(key);
		if (!set || set.size === 0 || agreed.has(key)) return;
		if (signal?.aborted) throw new Error("Stopped");
		const decisions = [...set];
		await new Promise<void>((resolve, reject) => {
			const onAbort = () => reject(new Error("Stopped"));
			signal?.addEventListener("abort", onAbort, { once: true });
			void Promise.race(decisions).then(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			});
		});
	}
}

/**
 * The same rule without asking: may `target` load right now? With
 * `waitForAnswer`, a question about it that is up in this tab (or a check
 * still looking) is waited for first: a load this tab runs for another tab
 * goes by this tab's answer, where it used to fail with "not downloaded"
 * while the question was still up.
 */
export async function downloadAllowed(
	target: DownloadTarget,
	opts: { waitForAnswer?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
	if (target.fromFile) return deps.noPage() || isPresent(target);
	if (agreed.has(target.key) || deps.noPage() || deps.boxPage()) return true;
	if (opts.waitForAnswer) {
		await settleDecisions(target.key, opts.signal);
		if (agreed.has(target.key)) return true;
	}
	return isPresent(target);
}

/**
 * The last word inside a family's load, which never asks: it runs in the tab
 * that holds the model, maybe for another tab, where nobody would see a
 * question. Whoever started the work asked already where they are.
 */
export async function guardDownload(target: DownloadTarget, signal?: AbortSignal): Promise<void> {
	if (!(await downloadAllowed(target, { waitForAnswer: true, signal }))) throw new DownloadConsentError(target, false);
}

/** A new click or message from the person: the next request asks again, even right after a no. */
export function forgetDownloadDeclines(): void {
	declinedAt.clear();
}

// ── Targets ──────────────────────────────────────────────────────────────────

function downloadBytesOf(entry: ModelEntry | undefined): number | null {
	if (!entry) return null;
	const mb = parseModelSizeMb(entry);
	return mb > 0 ? Math.round(mb * MB) : null;
}

function memoryBytesOf(entry: ModelEntry | undefined): number | null {
	if (!entry || parseModelSizeMb(entry) <= 0) return null;
	// The split between memory and the graphics card changes; the total does not.
	const est = estimateLlmBytes(entry, { gpu: false });
	return Math.round(est.ramBytes + est.vramBytes);
}

/** The language model a load names, or null when nothing downloads (a model on the GPU box). */
export function llmDownloadTarget(choice: {
	modelId: string;
	backendId?: LLMBackendRef | null;
	customGgufUrl?: string | null;
}): DownloadTarget | null {
	// A registered backend's model (lib/llm/backends/registry.ts) is the backend's own: nothing downloads here.
	if (choice.backendId && !isBuiltinLLMBackendId(choice.backendId)) return null;
	const entry = getModelById(choice.modelId);
	const customUrl = choice.customGgufUrl ?? (choice.modelId.startsWith("https://") ? choice.modelId : null);
	const backendId: LLMBackendId | null =
		(isBuiltinLLMBackendId(choice.backendId) ? choice.backendId : null) ?? entry?.backend ?? (customUrl ? "wllama" : null);
	if (!backendId || backendId === "remote") return null;
	// Claude answers in the model's place (claude-plan-backend.ts): nothing is downloaded.
	if (claudePlan()) return null;
	// A pasted file stands in for the catalog's: its size is not known.
	const catalogFile = !customUrl || customUrl === entry?.ggufUrl;
	const fileName = customUrl ? (customUrl.split("?")[0].split("/").pop() ?? "") : "";
	return {
		key: `${backendId}:${choice.modelId}${customUrl && customUrl !== choice.modelId ? `@${customUrl}` : ""}`,
		label: entry?.label ?? (fileName || choice.modelId),
		downloadBytes: catalogFile ? downloadBytesOf(entry) : null,
		memoryBytes: catalogFile ? memoryBytesOf(entry) : null,
		...(entry?.own && isOwnFileUrl(entry.ggufUrl) ? { fromFile: true } : {}),
		present: async () => {
			const cached = await isLlmCached({ modelId: choice.modelId, backendId, customGgufUrl: customUrl });
			if (cached === true) return true;
			// In the desktop app a catalog GGUF runs in the app's own program when the
			// app has the file (desktop-llama-backend.ts), and starting it is the only
			// way to find out. The load that follows reuses the program it started.
			// A person's own model always runs in the tab.
			const llm = machineLlm();
			if (llm && backendId === "wllama" && !customUrl && entry?.ggufUrl && !entry.mmprojUrl && !entry.own) {
				try {
					if ((await llm.start(entry.ggufUrl)).ok) return true;
				} catch {
					/* the app could not say: the tab would download it */
				}
			}
			return cached;
		},
	};
}

/** The picture model `modelId` (a vision entry with its projector file). */
export function vlmDownloadTarget(modelId: string): DownloadTarget | null {
	const entry = getModelById(modelId);
	if (!entry?.ggufUrl) return null;
	// Claude looks at the pictures in the model's place: nothing is downloaded.
	if (claudePlan()) return null;
	const files = [entry.ggufUrl, entry.mmprojUrl].filter((u): u is string => !!u);
	return {
		key: `vlm:${entry.id}`,
		label: entry.label,
		downloadBytes: downloadBytesOf(entry),
		memoryBytes: memoryBytesOf(entry),
		present: async () => {
			// isGgufCached reads every shard of a split file.
			const found = await Promise.all(files.map((url) => isGgufCached(url)));
			if (found.every((f) => f === true)) return true;
			return found.some((f) => f === false) ? false : null;
		},
	};
}

// ── Tests ────────────────────────────────────────────────────────────────────

export function _setDownloadConsentDepsForTests(next: Partial<ConsentDeps> | null): void {
	deps = next ? { ...defaultDeps, ...next } : defaultDeps;
	channel?.close();
	channel = undefined;
}

export function _resetDownloadConsentForTests(): void {
	agreed.clear();
	declinedAt.clear();
	presentAt.clear();
	for (const p of [...queue]) settle(p, false);
	askers.length = 0;
	listeners.clear();
	deciding.clear();
	channel?.close();
	channel = undefined;
	deps = defaultDeps;
}

/** A test's stand-in for another tab of the browser telling this one its yes. */
export function _hearOtherTabForTests(news: ConsentNews): void {
	hearNews(news);
}
