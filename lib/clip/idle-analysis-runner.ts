/**
 * idle-clip-analysis-runner.ts — Background LLM clip analysis service.
 *
 * After a video is transcribed, this runner queues it for LLM analysis
 * and processes it during idle browser time. Uses the same idle detection,
 * cross-tab locking, and activity tracking as the transcription runner.
 */

import { BrowserLLMEngine } from "../llm/engine";
import { detectSegmentsLLM, type LLMDetectedSegment } from "./segment-detection-llm";
import { getDeviceProbe } from "../browser-ai/device-probe";
import { acquireLlm, type LlmLease } from "../browser-ai/llm-session";
import { ownKeyAnswers } from "../browser-ai/own-key-route";
import { runExclusive, WorkGateBusy } from "../browser-ai/work-gate";
import { getPressure } from "../browser-ai/pressure-monitor";
import type { SttWord } from "./segment-detection";

// ─── Types ───────────────────────────────────────────────────────────────────

interface QueueItem {
	id: string;
	name: string;
	transcript_json: {
		words?: SttWord[];
		text?: string;
	};
	duration_seconds: number | null;
	/** Existing clip analysis results (for multi-pass). */
	suggested_clips?: {
		segments?: LLMDetectedSegment[];
		pass?: number;
	};
}

export type AnalysisRunnerStatus = "idle" | "waiting" | "loading-model" | "analyzing" | "paused" | "stopped" | "unsupported";

export interface AnalysisRunnerState {
	status: AnalysisRunnerStatus;
	currentItem: QueueItem | null;
	processedCount: number;
	errorCount: number;
	modelProgress: number;
	modelProgressMessage: string;
	lastError: string | null;
}

type StateListener = (state: AnalysisRunnerState) => void;

// ─── Configuration ───────────────────────────────────────────────────────────

interface RunnerConfig {
	projectId: string;
	/** Seconds of inactivity before starting. Default: 60 (less than transcription since LLM is lighter on I/O) */
	idleTimeoutSec?: number;
	/** Delay between items (ms). Default: 3000 */
	interItemDelayMs?: number;
	/** Seconds to wait after mount before starting any idle checks. Default: 300 (5 min) */
	startupDelaySec?: number;
}

const DEFAULTS = {
	idleTimeoutSec: 60,
	interItemDelayMs: 3000,
	/** Delay before the runner starts its first idle check after mount. */
	startupDelaySec: 300,
} as const;

// ─── Runner ──────────────────────────────────────────────────────────────────

export class IdleClipAnalysisRunner {
	private config: Required<RunnerConfig>;
	private state: AnalysisRunnerState = {
		status: "stopped",
		currentItem: null,
		processedCount: 0,
		errorCount: 0,
		modelProgress: 0,
		modelProgressMessage: "",
		lastError: null,
	};

	private listeners = new Set<StateListener>();
	private abortController: AbortController | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private lastActivity = Date.now();

	private handleActivity = () => { this.lastActivity = Date.now(); };
	private handleVisibility = () => { this.onVisibilityChange(); };

	private startupTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(config: RunnerConfig) {
		this.config = {
			projectId: config.projectId,
			idleTimeoutSec: config.idleTimeoutSec ?? DEFAULTS.idleTimeoutSec,
			interItemDelayMs: config.interItemDelayMs ?? DEFAULTS.interItemDelayMs,
			startupDelaySec: config.startupDelaySec ?? DEFAULTS.startupDelaySec,
		};
	}

	// ── Public API ─────────────────────────────────────────────────────────

	async start(): Promise<void> {
		if (this.state.status !== "stopped") return;

		// wllama runs on the CPU when there is no usable WebGPU, slower but real,
		// so only a phone is "unsupported". CPU mode skips analysis while memory
		// pressure is elevated, since the tab has less to spare.
		const probe = await getDeviceProbe().catch(() => null);
		if (!probe || probe.isMobile) {
			this.updateState({ status: "unsupported" });
			return;
		}
		this.cpuMode = !probe.webgpu || probe.webgpu.software;

		this.updateState({ status: "waiting" });
		this.attachListeners();

		// Defer the first idle check so we don't compete with page load,
		// video rendering, or transcription which are higher priority.
		const delaySec = this.config.startupDelaySec;
		if (delaySec > 0) {
			this.startupTimer = setTimeout(() => {
				this.startupTimer = null;
				if (this.state.status === "waiting") {
					this.scheduleIdleCheck();
				}
			}, delaySec * 1000);
		} else {
			this.scheduleIdleCheck();
		}
	}

	stop(): void {
		this.abortController?.abort();
		this.abortController = null;
		if (this.startupTimer) {
			clearTimeout(this.startupTimer);
			this.startupTimer = null;
		}
		this.detachListeners();
		this.clearIdleTimer();
		this.updateState({ status: "stopped", currentItem: null });
	}

	pause(): void {
		if (this.state.status === "stopped" || this.state.status === "unsupported") return;
		this.abortController?.abort();
		this.abortController = null;
		this.clearIdleTimer();
		this.updateState({ status: "paused", currentItem: null });
	}

	resume(): void {
		if (this.state.status !== "paused") return;
		this.updateState({ status: "waiting" });
		this.scheduleIdleCheck();
	}

	subscribe(listener: StateListener): () => void {
		this.listeners.add(listener);
		listener(this.state);
		return () => this.listeners.delete(listener);
	}

	getState(): Readonly<AnalysisRunnerState> {
		return { ...this.state };
	}

	// ── Idle Detection ─────────────────────────────────────────────────────

	private attachListeners(): void {
		const events = ["mousemove", "mousedown", "keydown", "scroll", "touchstart"];
		events.forEach((e) => document.addEventListener(e, this.handleActivity, { passive: true }));
		document.addEventListener("visibilitychange", this.handleVisibility);
	}

	private detachListeners(): void {
		const events = ["mousemove", "mousedown", "keydown", "scroll", "touchstart"];
		events.forEach((e) => document.removeEventListener(e, this.handleActivity));
		document.removeEventListener("visibilitychange", this.handleVisibility);
	}

	private onVisibilityChange(): void {
		if (document.hidden && this.state.status === "analyzing") {
			this.abortController?.abort();
			this.abortController = null;
			this.updateState({ status: "waiting", currentItem: null });
		} else if (!document.hidden && this.state.status === "waiting") {
			this.scheduleIdleCheck();
		}
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	private scheduleIdleCheck(): void {
		this.clearIdleTimer();
		this.idleTimer = setTimeout(() => {
			if (this.state.status !== "waiting") return;
			const idleMs = Date.now() - this.lastActivity;
			if (idleMs >= this.config.idleTimeoutSec * 1000) {
				this.tryProcessNext();
			} else {
				this.scheduleIdleCheck();
			}
		}, 30_000);
	}

	// ── Processing Loop ────────────────────────────────────────────────────

	private async tryProcessNext(): Promise<void> {
		if (this.state.status !== "waiting") return;

		if ("locks" in navigator) {
			try {
				await navigator.locks.request(
					`clip-analysis-runner-${this.config.projectId}`,
					{ ifAvailable: true },
					async (lock) => {
						if (!lock) {
							this.scheduleIdleCheck();
							return;
						}
						await this.processLoop();
					},
				);
			} catch {
				await this.processLoop();
			}
		} else {
			await this.processLoop();
		}
	}

	/** No usable WebGPU: the model runs on the CPU, so this runner stays out of the way more. */
	private cpuMode = false;

	private async processLoop(): Promise<void> {
		// Hold the clipping model for the whole loop as idle work. An interactive
		// request for another model asks this lease to yield; the loop then stops
		// after the current item and the next idle check reloads.
		// Nobody asked for idle analysis, so it never spends the account's own key
		// (detection would take a key lease of its own under this idle one).
		if (ownKeyAnswers("clipping")) {
			this.updateState({ status: "stopped", currentItem: null });
			return;
		}
		const engine = BrowserLLMEngine.getInstance();
		let lease: LlmLease | null = null;
		let yielded = false;
		this.updateState({ status: "loading-model" });
		try {
			lease = await acquireLlm({
				task: "clipping",
				reason: "idle clip analysis",
				priority: "idle",
				onYield: () => {
					yielded = true;
				},
				onProgress: (pct, msg) => {
					this.updateState({ modelProgress: pct, modelProgressMessage: msg });
				},
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			// Busy or over budget is "later", not "broken".
			if (err instanceof WorkGateBusy || /busy|budget|blocked/i.test(msg)) {
				this.updateState({ status: "waiting", currentItem: null });
				this.idleTimer = setTimeout(() => this.tryProcessNext(), 60_000);
				return;
			}
			this.updateState({ status: "stopped", lastError: msg });
			return;
		}
		try {
			await this.analyzeLoop(engine, () => yielded);
		} finally {
			lease.release();
		}
	}

	private async analyzeLoop(engine: BrowserLLMEngine, shouldYield: () => boolean): Promise<void> {

		while (this.state.status === "waiting" || this.state.status === "analyzing" || this.state.status === "loading-model") {
			// Re-check idle
			const idleMs = Date.now() - this.lastActivity;
			if (idleMs < this.config.idleTimeoutSec * 1000) {
				this.updateState({ status: "waiting", currentItem: null });
				this.scheduleIdleCheck();
				return;
			}

			if (document.hidden) {
				this.updateState({ status: "waiting", currentItem: null });
				return;
			}

			// Something interactive wants the model slot, or memory is tight: stop
			// here and let the next idle check pick the queue up again.
			if (shouldYield() || (this.cpuMode ? getPressure() !== "ok" : getPressure() === "critical")) {
				this.updateState({ status: "waiting", currentItem: null });
				this.idleTimer = setTimeout(() => this.tryProcessNext(), 60_000);
				return;
			}

			// Fetch next item
			const item = await this.fetchNextItem();
			if (!item) {
				this.updateState({ status: "waiting", currentItem: null });
				this.idleTimer = setTimeout(() => this.tryProcessNext(), 30_000);
				return;
			}

			// Process
			this.updateState({ status: "analyzing", currentItem: item });
			// pause() / a hidden tab abort and then null this.abortController, so
			// keep our own handle to tell a stop from a real failure.
			const controller = new AbortController();
			this.abortController = controller;

			try {
				await this.updateItemStatus(item.id, "processing");

				const words = item.transcript_json?.words ?? [];
				if (words.length < 10) {
					await this.updateItemStatus(item.id, "done", { model: "n/a", method: "skipped", segments: [], reason: "Too few words" });
					continue;
				}

				// Determine pass number and existing clip ranges for multi-pass
				const existingSegments: LLMDetectedSegment[] = item.suggested_clips?.segments ?? [];
				const passNumber = existingSegments.length > 0
					? Math.max(...existingSegments.map((s) => s.pass ?? 1)) + 1
					: 1;
				const existingClipRanges = existingSegments.map((s) => ({
					start_sec: s.start_sec,
					end_sec: s.end_sec,
				}));

				// Idle work under the gate: if the Director or an export is running,
				// this throws WorkGateBusy and the item goes back to the queue.
				const newSegments = await runExclusive(
					"llm-generate",
					{ priority: "idle", label: "idle clip analysis", ifAvailable: true },
					() =>
						detectSegmentsLLM(words, {
							passNumber,
							existingClipRanges: existingClipRanges.length > 0 ? existingClipRanges : undefined,
						}),
				);

				// Merge new segments with existing ones (additive multi-pass)
				const mergedSegments = [...existingSegments, ...newSegments];

				// Save segments immediately so the user can see clip suggestions right away
				const result = {
					model: engine.modelId,
					method: "llm",
					segments: mergedSegments,
					analyzed_at: new Date().toISOString(),
					pass: passNumber,
				};

				await this.updateItemStatus(item.id, "done", result);
				this.updateState({
					processedCount: this.state.processedCount + 1,
					currentItem: null,
				});
			} catch (err) {
				if (controller.signal.aborted) {
					// Stopped, not failed: hand the item back to the queue instead of
					// leaving it `processing` (the server sweep would requeue it later).
					await this.updateItemStatus(item.id, "queued");
					break;
				}
				if (err instanceof WorkGateBusy) {
					// Pre-empted by the user's own work: back to the queue, try later.
					await this.updateItemStatus(item.id, "queued");
					this.updateState({ status: "waiting", currentItem: null });
					this.idleTimer = setTimeout(() => this.tryProcessNext(), 30_000);
					return;
				}
				const msg = err instanceof Error ? err.message : String(err);
				this.updateState({ errorCount: this.state.errorCount + 1, lastError: msg, currentItem: null });
				await this.updateItemStatus(item.id, "failed", undefined, msg);
			} finally {
				this.abortController = null;
			}

			this.updateState({ status: "waiting" });
			await new Promise((r) => setTimeout(r, this.config.interItemDelayMs));
		}
	}

	// ── API Helpers ────────────────────────────────────────────────────────

	private apiPath = () => "/api/library/media/clip-analysis";

	private async fetchNextItem(): Promise<QueueItem | null> {
		try {
			const res = await fetch(`${this.apiPath()}?status=queued&limit=1`, { credentials: "same-origin" });
			if (!res.ok) return null;
			const data = await res.json();
			return (data.items ?? [])[0] ?? null;
		} catch {
			return null;
		}
	}

	private async updateItemStatus(
		itemId: string,
		status: string,
		suggestedClips?: unknown,
		error?: string,
	): Promise<void> {
		try {
			await fetch(this.apiPath(), {
				method: "PATCH",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ itemId, status, suggestedClips, error }),
			});
		} catch {
			// Non-critical
		}
	}

	// ── State Management ───────────────────────────────────────────────────

	private updateState(partial: Partial<AnalysisRunnerState>): void {
		this.state = { ...this.state, ...partial };
		for (const listener of this.listeners) {
			try { listener(this.state); } catch { /* */ }
		}
	}
}
