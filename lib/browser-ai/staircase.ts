/**
 * The idle memory staircase, browser side.
 *
 * One 512 MB step at a time, in a disposable worker, during qualifying idle
 * windows (ram-estimate.ts decides when). The worker allocates
 * `WebAssembly.Memory` up to the target, touches one byte per page so the OS
 * commits it, reports the elapsed time, and is terminated; a failure or a
 * step that takes far longer per byte than the first one stops the staircase
 * for a week. Nothing here runs on mobile.
 */

import {
	INITIAL_STAIRCASE,
	type StaircaseContext,
	type StaircaseResult,
	type StaircaseState,
	applyStaircaseResult,
	staircaseDecision,
} from "./ram-estimate";
import { readStoredRamSignals, updateRamSignals } from "./device-probe";
import { recordBrowserAiEvent } from "./telemetry";
import { GB } from "./types";

/** A step that has not answered in this long is a failure. */
const STEP_TIMEOUT_MS = 20_000;

/** Worker source: allocate `target` bytes across 32-bit wasm memories and touch every page. */
const WORKER_SOURCE = `
self.onmessage = (ev) => {
	const target = Number(ev.data && ev.data.target) || 0;
	const PAGE = 65536;
	const MAX_PAGES = 65536; // 4 GB per 32-bit memory
	const t0 = performance.now();
	try {
		const memories = [];
		let remaining = Math.ceil(target / PAGE);
		while (remaining > 0) {
			const pages = Math.min(remaining, MAX_PAGES);
			const mem = new WebAssembly.Memory({ initial: pages, maximum: pages });
			const view = new Uint8Array(mem.buffer);
			for (let i = 0; i < view.length; i += PAGE) view[i] = 1;
			memories.push(mem);
			remaining -= pages;
		}
		self.postMessage({ ok: true, elapsedMs: performance.now() - t0, memories: memories.length });
	} catch (err) {
		self.postMessage({ ok: false, elapsedMs: performance.now() - t0, error: String(err && err.message || err) });
	}
};
`;

/** Run one allocation step in a disposable worker. */
export function runStaircaseStep(targetBytes: number): Promise<StaircaseResult> {
	return new Promise((resolve) => {
		if (typeof Worker === "undefined" || typeof Blob === "undefined") {
			resolve({ targetBytes, ok: false, elapsedMs: 0 });
			return;
		}
		let worker: Worker | null = null;
		let url: string | null = null;
		let done = false;
		const finish = (r: StaircaseResult) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			try {
				worker?.terminate();
			} catch {
				/* ignore */
			}
			if (url) URL.revokeObjectURL(url);
			resolve(r);
		};
		const timer = setTimeout(() => finish({ targetBytes, ok: false, elapsedMs: STEP_TIMEOUT_MS }), STEP_TIMEOUT_MS);
		try {
			url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
			worker = new Worker(url);
			worker.onmessage = (ev: MessageEvent) => {
				const d = ev.data as { ok?: boolean; elapsedMs?: number } | null;
				finish({ targetBytes, ok: d?.ok === true, elapsedMs: typeof d?.elapsedMs === "number" ? d.elapsedMs : 0 });
			};
			worker.onerror = () => finish({ targetBytes, ok: false, elapsedMs: 0 });
			worker.postMessage({ target: targetBytes });
		} catch {
			finish({ targetBytes, ok: false, elapsedMs: 0 });
		}
	});
}

export function readStaircaseState(): StaircaseState {
	return readStoredRamSignals().staircase ?? INITIAL_STAIRCASE;
}

/** Decide, run and record one step if the window qualifies. Returns what happened. */
export async function maybeStaircaseStep(ctx: StaircaseContext): Promise<{ ran: boolean; reason?: string; result?: StaircaseResult }> {
	const state = readStaircaseState();
	const decision = staircaseDecision(state, ctx);
	if (decision.action === "skip") return { ran: false, reason: decision.reason };
	const result = await runStaircaseStep(decision.targetBytes);
	const next = applyStaircaseResult(state, result, Date.now());
	updateRamSignals({ staircase: next });
	recordBrowserAiEvent({
		type: "staircase",
		bytes: decision.targetBytes,
		durationMs: Math.round(result.elapsedMs),
		detail: { ok: result.ok, confirmedBytes: next.confirmedBytes, paused: next.pausedUntil !== null },
	});
	return { ran: true, result };
}

/**
 * The opt-in "Measure my computer" button: run steps back to back until one
 * fails or the cap is reached. Reports progress in GB confirmed.
 */
export async function measureNow(
	ctxBase: Omit<StaircaseContext, "now" | "idleMs">,
	onProgress?: (confirmedBytes: number) => void,
): Promise<StaircaseState> {
	// Forget a previous pause: the user asked for the answer now.
	let state: StaircaseState = { ...readStaircaseState(), pausedUntil: null, lastStepAt: null };
	updateRamSignals({ staircase: state });
	for (let i = 0; i < 64; i += 1) {
		const decision = staircaseDecision(state, { ...ctxBase, now: Date.now(), idleMs: Number.POSITIVE_INFINITY });
		if (decision.action === "skip") break;
		const result = await runStaircaseStep(decision.targetBytes);
		state = applyStaircaseResult(state, result, Date.now());
		// Allow another step straight away.
		state = { ...state, lastStepAt: null };
		updateRamSignals({ staircase: state });
		onProgress?.(state.confirmedBytes);
		recordBrowserAiEvent({
			type: "staircase",
			bytes: decision.targetBytes,
			durationMs: Math.round(result.elapsedMs),
			detail: { ok: result.ok, confirmedBytes: state.confirmedBytes, manual: true },
		});
		if (!result.ok || state.pausedUntil !== null) break;
	}
	return state;
}

export function formatStaircase(state: StaircaseState): string {
	if (state.confirmedBytes <= 0) return "not measured";
	const gb = state.confirmedBytes / GB;
	return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB confirmed`;
}
