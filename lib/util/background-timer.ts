"use client";

/**
 * background-timer.ts — a repeating timer that keeps its pace in a background
 * tab.
 *
 * Chrome clamps a hidden page's timers to once a second, and after five
 * minutes to once a minute. A dedicated worker's timers are not held back, so
 * the ticks come from a small worker and the page only answers them. The relay
 * uses this to keep asking for work for this tab while the person is in
 * another window (an agent driving the editor from a chat, for one).
 *
 * Where a worker cannot be made from a blob (a strict content security policy,
 * an old browser) it falls back to the page's own timer, throttled as above. A
 * frozen tab runs neither.
 */

const WORKER_SOURCE = `
let timer = null;
self.onmessage = (e) => {
	if (timer !== null) { clearInterval(timer); timer = null; }
	const ms = e.data && e.data.ms;
	if (typeof ms === "number" && ms > 0) timer = setInterval(() => self.postMessage(0), ms);
};
`;

export interface BackgroundTimer {
	/** Change the pace. The next tick comes `ms` from now. */
	setIntervalMs: (ms: number) => void;
	stop: () => void;
}

/** Calls `onTick` every `ms` until stopped. */
export function startBackgroundTimer(onTick: () => void, ms: number): BackgroundTimer {
	let worker: Worker | null = null;
	let url: string | null = null;
	let fallback: ReturnType<typeof setInterval> | null = null;
	let stopped = false;

	const useFallback = (everyMs: number) => {
		if (fallback) clearInterval(fallback);
		fallback = setInterval(onTick, everyMs);
	};
	const dropWorker = () => {
		worker?.terminate();
		worker = null;
		if (url) URL.revokeObjectURL(url);
		url = null;
	};

	let current = ms;
	try {
		url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
		worker = new Worker(url);
		worker.onmessage = () => {
			if (!stopped) onTick();
		};
		// A policy that refuses blob workers reports it here, not as a throw.
		worker.onerror = () => {
			dropWorker();
			if (!stopped) useFallback(current);
		};
		worker.postMessage({ ms });
	} catch {
		dropWorker();
		useFallback(ms);
	}

	return {
		setIntervalMs(next: number) {
			if (stopped || next === current) return;
			current = next;
			if (worker) worker.postMessage({ ms: next });
			else useFallback(next);
		},
		stop() {
			stopped = true;
			dropWorker();
			if (fallback) clearInterval(fallback);
			fallback = null;
		},
	};
}
