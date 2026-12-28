/**
 * "Your own models": bring a model into this browser (a download, or a
 * copy of the person's file), load it, and put it through the quality test.
 *
 * One at a time, and kept here rather than in the settings card, so that
 * closing Settings does not end a download of several gigabytes. The model goes
 * on the list first, because the loader finds it there. When the person cancels
 * before its file is complete, it leaves the list again with what was stored of
 * it; once the file is complete it stays, untested.
 *
 * The model loads outside the work gate (a long download must not hold up an
 * export) and is asked its questions inside it, behind other heavy work.
 */

import { wllamaGpuWasmSupported } from "../llm/backends/wllama-backend";
import {
	forgetOwnModel,
	getOwnModel,
	isOwnFileUrl,
	ownContextSize,
	type OwnModel,
	type OwnModelJob,
	type OwnModelTest,
	saveOwnModel,
} from "../llm/backends/own-models";
import { BrowserLLMEngine } from "../llm/engine";
import { getDeviceProbe } from "./device-probe";
import { isDownloadConsentError } from "./download-consent";
import { acquireLlm, switchLlmModel } from "./llm-session";
import { getBudget } from "./model-manager";
import { isGgufCached, readStorageReport } from "./model-storage";
import type { OwnModelDevice } from "./own-model-check";
import { canStoreOwnFiles, copyOwnModelIn, deleteOwnModelFiles, OwnModelRoomError } from "./own-model-file";
import { runOwnModelTest } from "./own-model-test";
import { runExclusive } from "./work-gate";

/** The gate's name for the test; the work list has it in the reader's language (lib/i18n/use-work-labels.ts). */
export const OWN_MODEL_WORK_LABEL = "model test";

export type OwnModelStage =
	/** The person's file is being copied into the browser's storage. */
	| { at: "copy"; pct: number }
	/** `fresh`: it is being downloaded, not read from this browser's storage. */
	| { at: "load"; pct: number; fresh: boolean }
	/** Loaded; other AI work in this browser goes first. */
	| { at: "wait" }
	| { at: "test"; step: number; of: number; job: OwnModelJob };

export interface OwnModelRun {
	id: string;
	stage: OwnModelStage;
	/** Cancelled, and tidying up. */
	stopping: boolean;
}

export type OwnModelRunProblem =
	/** The disk, or the browser's share of it, is full. */
	| "room"
	/** This browser keeps nothing (a private window), or the list is full. */
	| "notKept"
	/** The copy of a chosen file is gone: only the person can bring it back. */
	| "fileGone"
	/** Another model is at work and does not make way. */
	| "busy"
	| "offline"
	| "load"
	/** It loaded, and gave an error to every question. */
	| "test";

export interface OwnModelFailure {
	code: OwnModelRunProblem;
	/** The engine's own words, for "load" and "test". */
	message: string;
}

export type OwnModelRunEnd = { how: "tested"; test: OwnModelTest } | { how: "stopped" } | { how: "failed"; failure: OwnModelFailure };

let current: OwnModelRun | null = null;
let stop: AbortController | null = null;
const failures = new Map<string, OwnModelFailure>();
const listeners = new Set<() => void>();

function emit(): void {
	for (const fn of [...listeners]) {
		try {
			fn();
		} catch {
			/* a listener's problem */
		}
	}
}

export function subscribeOwnModelRun(fn: () => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

/** The run in this tab, or null. The same object until something about it changes. */
export function ownModelRun(): OwnModelRun | null {
	return current;
}

/** Why the last run of a model failed, until it is tried again. */
export function ownModelFailure(id: string): OwnModelFailure | null {
	return failures.get(id) ?? null;
}

function patch(next: Partial<OwnModelRun>): void {
	if (!current) return;
	current = { ...current, ...next };
	emit();
}

/** What the check (own-model-check.ts) weighs a model against. */
export async function ownModelDevice(): Promise<OwnModelDevice> {
	const [probe, storage] = await Promise.all([getDeviceProbe().catch(() => null), readStorageReport()]);
	const gpu = !!probe?.webgpu && !probe.webgpu.software && wllamaGpuWasmSupported();
	const budget = getBudget();
	const free = storage.quotaBytes !== null && storage.usageBytes !== null ? storage.quotaBytes - storage.usageBytes : null;
	return { gpu, memoryBytes: budget ? (gpu ? budget.vramBytes : budget.ramBytes) || null : null, freeBytes: free };
}

class Failed extends Error {
	constructor(
		readonly code: OwnModelRunProblem,
		message = "",
	) {
		super(message);
	}
}

const wordsOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

function failureFor(err: unknown, model: OwnModel): OwnModelFailure {
	if (err instanceof Failed) return { code: err.code, message: err.message };
	if (err instanceof OwnModelRoomError) return { code: "room", message: "" };
	if (isDownloadConsentError(err)) return { code: "fileGone", message: "" };
	if (err instanceof Error && err.name === "FamilyBusyError") return { code: "busy", message: "" };
	if (model.source === "link" && typeof navigator !== "undefined" && navigator.onLine === false) return { code: "offline", message: "" };
	return { code: "load", message: wordsOf(err).slice(0, 300) };
}

/** `work`, or "Stopped" at the moment the person cancels, whatever the engine is in the middle of. */
function orStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("Stopped"));
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

/** How long a cancelled load or answer gets to let go of the model's files. */
const LET_GO_MS = 5_000;

/**
 * Bring `model` here if it is not, load it and test it. `files`: the person's
 * own, for a model from a file. Ends quietly when they cancel. Nothing is
 * chosen for any job: which jobs use the model is the person's to say.
 */
export async function runOwnModel(
	model: OwnModel,
	opts: { language: string; files?: readonly File[] | null },
): Promise<OwnModelRunEnd> {
	if (current) return { how: "failed", failure: { code: "busy", message: "" } };
	const controller = new AbortController();
	const { signal } = controller;
	const listed = !!getOwnModel(model.id);
	stop = controller;
	failures.delete(model.id);
	current = { id: model.id, stage: { at: opts.files ? "copy" : "load", pct: 0, fresh: true }, stopping: false };
	emit();

	const work = (async (): Promise<OwnModelTest> => {
		if (opts.files && !canStoreOwnFiles()) throw new Failed("notKept");
		if (!saveOwnModel(getOwnModel(model.id) ?? model)) throw new Failed("notKept");
		if (opts.files) {
			await copyOwnModelIn(model.url, opts.files, {
				signal,
				onProgress: (done, total) => patch({ stage: { at: "copy", pct: Math.floor((100 * done) / total) } }),
			});
		}
		return loadAndTest(model, opts.language, signal, () => controller.abort());
	})();

	try {
		const test = await orStopped(work, signal);
		const now = getOwnModel(model.id);
		// Taken off the list in another tab while it was tested: it stays off.
		if (now) saveOwnModel({ ...now, test });
		return { how: "tested", test };
	} catch (err) {
		if (signal.aborted) {
			patch({ stopping: true });
			await tidyUp(model, work, listed);
			return { how: "stopped" };
		}
		const failure = failureFor(err, model);
		failures.set(model.id, failure);
		console.warn(`[own-model] ${model.label}: ${failure.code}`, err);
		return { how: "failed", failure };
	} finally {
		current = null;
		stop = null;
		emit();
	}
}

async function loadAndTest(model: OwnModel, language: string, signal: AbortSignal, onCancel: () => void): Promise<OwnModelTest> {
	const fresh = (await isGgufCached(model.url)) !== true;
	patch({ stage: { at: "load", pct: 0, fresh } });
	const lease = await acquireLlm({
		modelId: model.id,
		backendId: "wllama",
		reason: "own model: test",
		priority: "interactive",
		// A click: load it even if it crashed before, and nothing else in its place.
		force: true,
		noFallback: true,
		// "Download and test" was the yes.
		download: "granted",
		signal,
		onProgress: (share) => patch({ stage: { at: "load", pct: Math.min(100, Math.floor(share * 100)), fresh } }),
	});
	// Said only when there is a wait: the gate is mostly free.
	const waiting = setTimeout(() => patch({ stage: { at: "wait" } }), 500);
	try {
		return await runExclusive(
			"llm-generate",
			{ priority: "interactive", label: OWN_MODEL_WORK_LABEL, detail: model.label, signal, onCancel },
			async () => {
				clearTimeout(waiting);
				if (lease.engine.modelId !== model.id) throw new Failed("load", "another model took its place");
				try {
					return await runOwnModelTest({
						language,
						contextSize: ownContextSize(model.contextMax),
						signal,
						complete: (prompt, options) => lease.complete(prompt, options),
						onStep: (step, of, job) => patch({ stage: { at: "test", step, of, job } }),
					});
				} catch (err) {
					throw signal.aborted ? err : new Failed("test", wordsOf(err).slice(0, 300));
				}
			},
		);
	} finally {
		clearTimeout(waiting);
		lease.release();
	}
}

/** After a cancel: end the load, and take away a file that is not whole and the entry that was made for it. */
async function tidyUp(model: OwnModel, work: Promise<unknown>, listed: boolean): Promise<void> {
	const engine = BrowserLLMEngine.getInstance();
	// The engine takes no signal while it loads.
	if (engine.status === "loading" && engine.modelId === model.id) engine.dispose();
	await Promise.race([work.catch(() => {}), new Promise((resolve) => setTimeout(resolve, LET_GO_MS))]);
	if ((await isGgufCached(model.url)) === true) return;
	await deleteOwnModelFiles(model.url).catch((err) => console.warn("[own-model] the unfinished file could not be deleted:", err));
	if (!listed) forgetOwnModel(model.id);
}

/** Stop the run in this tab, if there is one. */
export function cancelOwnModel(): void {
	stop?.abort();
}

/**
 * Take a model off the list and delete its file. False when the file is still
 * open somewhere (another tab works with it): the model then stays on the list,
 * as its file stays on the disk.
 */
export async function removeOwnModel(id: string): Promise<boolean> {
	const model = getOwnModel(id);
	if (!model) return true;
	const engine = BrowserLLMEngine.getInstance();
	if (engine.modelId === id) await switchLlmModel();
	try {
		await deleteOwnModelFiles(model.url);
	} catch (err) {
		console.warn(`[own-model] ${model.label} was not deleted:`, err);
		return false;
	}
	failures.delete(id);
	forgetOwnModel(id);
	return true;
}

/** Whether a model can load now without a download or the person's file; null when the browser cannot tell. */
export function ownModelIsHere(model: Pick<OwnModel, "url">): Promise<boolean | null> {
	return isGgufCached(model.url);
}

/** Whether only the person can bring the model back: it came from their file, and the copy is gone. */
export function needsItsFile(model: Pick<OwnModel, "url">, here: boolean | null): boolean {
	return here === false && isOwnFileUrl(model.url);
}

/** Tests only. */
export function _resetOwnModelRunForTests(): void {
	stop?.abort();
	current = null;
	stop = null;
	failures.clear();
	listeners.clear();
}
