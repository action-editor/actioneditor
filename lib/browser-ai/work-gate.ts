/**
 * One heavy job at a time in this browser.
 *
 * The relay drain, the Director's direct tool calls, the idle transcription
 * and clip-analysis runners, exports and dictation all used to run with no
 * shared gate, so a 4B generation could start while Whisper decoded a chunk
 * and an export encoded frames, and the tab stalled or died.
 *
 * Classes: `llm-generate`, `stt`, `chatterbox`, `diffusion`, `render` and
 * `index` are heavy and mutually exclusive, in this realm by a priority queue
 * and across realms (hidden editor iframes, other tabs of the same site) by a
 * Web Lock. `tts` (Kokoro) is light and runs beside anything: a spoken reply
 * must not wait for the generation it is reading. `load` (a model download)
 * overlaps everything except a render, which needs the bandwidth and the GPU.
 *
 * Idle work (the runners) asks with `ifAvailable`, so it never queues behind
 * the user and never starts under critical memory pressure.
 *
 * Some heavy work cannot take the slot: a transcription is reached from inside
 * jobs that already hold it (dictation, a relayed caption tool), and the gate
 * is not re-entrant. That work is tracked instead (`trackWork`): it is listed,
 * counts as busy, and keeps idle work from starting, without queueing.
 */

import { getPressure } from "./pressure-monitor";
import { PRIORITY_RANK, type LeasePriority } from "./types";

export type WorkClass =
	| "llm-generate"
	| "stt"
	| "tts"
	| "chatterbox"
	| "diffusion"
	| "render"
	| "index"
	| "load";

export const HEAVY_CLASSES: ReadonlySet<WorkClass> = new Set<WorkClass>([
	"llm-generate",
	"stt",
	"chatterbox",
	"diffusion",
	"render",
	"index",
]);

/** The cross-realm lock name. Realms of the same site share it. */
export const WORK_LOCK = "ec-browser-ai-work";

export interface RunExclusiveOptions {
	priority?: LeasePriority;
	label: string;
	/** Shown beside the label in the work list: a file name, a clip. */
	detail?: string;
	/** The mcp_jobs row this work runs for, when a relayed job: the account's job list hides the duplicate and a cancel there stops it here. */
	jobId?: string;
	signal?: AbortSignal;
	/** Run only if nothing heavy is active anywhere; otherwise throw WorkGateBusy at once. */
	ifAvailable?: boolean;
	/**
	 * Stops the job once it is running, when a person cancels it from the work
	 * list (a guest's bar, components/guest-editor/guest-work-bar.tsx). A queued
	 * job can always be dropped. A running one is stoppable when its caller
	 * gave this, or when its `fn` takes the gate's signal (aborted on cancel).
	 */
	onCancel?: () => void;
}

/** The work: `signal` aborts when a person cancels the job from the work list. */
export type WorkFn<T> = (signal: AbortSignal) => Promise<T>;

export type WorkStatus = "running" | "queued";

/** One heavy job in this realm, as the work list shows it. */
export interface WorkItem {
	id: number;
	cls: WorkClass;
	label: string;
	detail: string | null;
	/** The mcp_jobs row this is, for a relayed job. */
	jobId: string | null;
	priority: LeasePriority;
	status: WorkStatus;
	/** When it started running, or when it joined the queue. */
	since: number;
	/** A queued job can always be dropped; a running one only when it can be stopped (an `onCancel`, or a `fn` that takes the signal). */
	cancellable: boolean;
	/** 0–100 when the work says how far it is (tracked work does). */
	pct?: number | null;
}

export interface TrackWorkOptions {
	label: string;
	/** Shown beside the label: a file name, or what the work is doing now. */
	detail?: string | null;
	/** A way to stop it from the work list. Without one its row cannot be stopped there. */
	onCancel?: () => void;
	/**
	 * A step of a bigger piece of work (a transcription inside captions, inside
	 * dictation or a relayed tool): while a row of the same class that began
	 * before it is running, this shows on that row instead of a row of its own.
	 */
	joins?: boolean;
}

/** Tracked work (see `trackWork`): update what its row says, and end it however the work ends. */
export interface TrackedWork {
	readonly id: number;
	update(patch: { label?: string; detail?: string | null; pct?: number | null }): void;
	done(): void;
}

interface Tracked {
	id: number;
	cls: WorkClass;
	label: string;
	detail: string | null;
	pct: number | null;
	since: number;
	onCancel?: () => void;
	joins: boolean;
}

export class WorkGateBusy extends Error {
	readonly busyWith: string | null;
	constructor(busyWith: string | null, message?: string) {
		super(message ?? (busyWith ? `Waiting for ${busyWith} to finish.` : "The browser is busy."));
		this.name = "WorkGateBusy";
		this.busyWith = busyWith;
	}
}

export interface ActiveWork {
	cls: WorkClass;
	label: string;
	priority: LeasePriority;
	startedAt: number;
	id?: number;
	detail?: string;
	jobId?: string;
	onCancel?: () => void;
	/** Aborted when the job is cancelled from the work list. */
	controller?: AbortController;
	/** The job's fn takes the signal, so an abort reaches the work. */
	takesSignal?: boolean;
}

interface Waiter {
	id: number;
	priority: LeasePriority;
	seq: number;
	cls: WorkClass;
	label: string;
	detail?: string;
	jobId?: string;
	onCancel?: () => void;
	controller: AbortController;
	takesSignal: boolean;
	queuedAt: number;
	resolve: () => void;
	reject: (err: Error) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
}

/** A Web Lock request, injectable so the queue is testable without a browser. */
export type LockRequest = <T>(
	name: string,
	options: { mode: "exclusive"; ifAvailable?: boolean; signal?: AbortSignal },
	callback: (lock: unknown | null) => Promise<T>,
) => Promise<T>;

function browserLockRequest(): LockRequest | null {
	if (typeof navigator === "undefined") return null;
	const locks = (navigator as unknown as { locks?: { request: LockRequest } }).locks;
	if (!locks || typeof locks.request !== "function") return null;
	return (name, options, callback) => locks.request(name, options, callback);
}

/**
 * The in-realm scheduler plus the cross-realm lock. One instance per realm; the
 * class exists so tests can build one with a fake lock.
 */
export class WorkGate {
	private active: ActiveWork | null = null;
	private waiters: Waiter[] = [];
	/** Work listed without the slot (see `track`), by id. */
	private tracked = new Map<number, Tracked>();
	private seq = 0;
	private listeners = new Set<(active: ActiveWork | null) => void>();
	private listListeners = new Set<(items: WorkItem[]) => void>();
	/** While above zero, the holder is paused inside `lend` and heavy work runs under its slot. */
	private lending = 0;
	/** Lets go of the cross-realm lock the running job holds (see `giveWay`). */
	private letGo: (() => Promise<void>) | null = null;
	private nextId = 1;
	private readonly lockRequest: LockRequest | null;
	private readonly pressure: () => "ok" | "elevated" | "critical";

	constructor(deps: { lockRequest?: LockRequest | null; pressure?: () => "ok" | "elevated" | "critical" } = {}) {
		this.lockRequest = deps.lockRequest === undefined ? browserLockRequest() : deps.lockRequest;
		this.pressure = deps.pressure ?? (() => "ok");
	}

	current(): ActiveWork | null {
		return this.active;
	}

	isBusy(): boolean {
		return this.active !== null || this.trackedHeavy() !== null;
	}

	/** The oldest tracked heavy work still running, if any. */
	private trackedHeavy(): Tracked | null {
		let first: Tracked | null = null;
		for (const t of this.tracked.values()) {
			if (HEAVY_CLASSES.has(t.cls) && (!first || t.since < first.since)) first = t;
		}
		return first;
	}

	/**
	 * List work that does not take the slot. Heavy work that is reached from
	 * inside a job holding the slot (a transcription inside dictation or a relayed
	 * caption tool) cannot queue for it: the gate is not re-entrant. Listing it
	 * keeps the work list from saying nothing runs while it does, and it counts as
	 * busy, so idle work does not start beside it. Call `done` however it ends.
	 */
	track(cls: WorkClass, opts: TrackWorkOptions): TrackedWork {
		const id = this.nextId++;
		const entry: Tracked = {
			id,
			cls,
			label: opts.label,
			detail: opts.detail ?? null,
			pct: null,
			since: Date.now(),
			onCancel: opts.onCancel,
			joins: opts.joins === true,
		};
		this.tracked.set(id, entry);
		this.notifyList();
		let ended = false;
		return {
			id,
			update: (patch) => {
				if (ended) return;
				if (patch.label !== undefined) entry.label = patch.label;
				if (patch.detail !== undefined) entry.detail = patch.detail;
				if (patch.pct !== undefined) {
					entry.pct = typeof patch.pct === "number" && Number.isFinite(patch.pct) ? Math.max(0, Math.min(100, patch.pct)) : null;
				}
				this.notifyList();
			},
			done: () => {
				if (ended) return;
				ended = true;
				this.tracked.delete(id);
				this.notifyList();
			},
		};
	}

	queued(): number {
		return this.waiters.length;
	}

	subscribe(fn: (active: ActiveWork | null) => void): () => void {
		this.listeners.add(fn);
		return () => {
			this.listeners.delete(fn);
		};
	}

	/** The running job first, then tracked work, then the queue in the order it will run. */
	list(): WorkItem[] {
		const items: WorkItem[] = [];
		if (this.active && this.active.id !== undefined) {
			items.push({
				id: this.active.id,
				cls: this.active.cls,
				label: this.active.label,
				detail: this.active.detail ?? null,
				jobId: this.active.jobId ?? null,
				priority: this.active.priority,
				status: "running",
				since: this.active.startedAt,
				cancellable: typeof this.active.onCancel === "function" || this.active.takesSignal === true,
				pct: null,
			});
		}
		const tracked = [...this.tracked.values()].sort((a, b) => a.since - b.since || a.id - b.id);
		for (const t of tracked) {
			// A step joins the latest row of its class that began before it (a
			// transcription inside captions, inside dictation): one row, which also
			// says what the step is doing.
			let holder: WorkItem | null = null;
			if (t.joins) {
				for (const i of items) {
					if (i.status === "running" && i.cls === t.cls && i.since <= t.since && (!holder || i.since >= holder.since)) holder = i;
				}
			}
			if (holder) {
				if (t.detail && t.detail !== holder.detail) holder.detail = holder.detail ? `${holder.detail} · ${t.detail}` : t.detail;
				if (t.pct !== null && (holder.pct === null || holder.pct === undefined)) holder.pct = t.pct;
				continue;
			}
			items.push({
				id: t.id,
				cls: t.cls,
				label: t.label,
				detail: t.detail,
				jobId: null,
				priority: "interactive",
				status: "running",
				since: t.since,
				cancellable: typeof t.onCancel === "function",
				pct: t.pct,
			});
		}
		const queued = [...this.waiters].sort(
			(a, b) => PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] || a.seq - b.seq,
		);
		for (const w of queued) {
			items.push({
				id: w.id,
				cls: w.cls,
				label: w.label,
				detail: w.detail ?? null,
				jobId: w.jobId ?? null,
				priority: w.priority,
				status: "queued",
				since: w.queuedAt,
				cancellable: true,
			});
		}
		return items;
	}

	/** Fires with the list after any change: a job queued, started, finished or cancelled. */
	subscribeList(fn: (items: WorkItem[]) => void): () => void {
		this.listListeners.add(fn);
		return () => {
			this.listListeners.delete(fn);
		};
	}

	/**
	 * Drop a queued job (its caller gets "Stopped") or stop a running one through
	 * its `onCancel`. False when the id is unknown or the running job gave no way to stop it.
	 */
	cancel(id: number): boolean {
		const waiter = this.waiters.find((w) => w.id === id);
		if (waiter) {
			this.waiters = this.waiters.filter((w) => w !== waiter);
			if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
			waiter.reject(new Error("Stopped"));
			this.notifyList();
			return true;
		}
		if (this.active?.id === id && (typeof this.active.onCancel === "function" || this.active.takesSignal)) {
			this.active.controller?.abort();
			this.active.onCancel?.();
			return true;
		}
		const tracked = this.tracked.get(id);
		if (tracked?.onCancel) {
			tracked.onCancel();
			return true;
		}
		return false;
	}

	/** Resolves when nothing heavy runs in this realm (not a reservation). */
	waitIdle(signal?: AbortSignal): Promise<void> {
		if (!this.active) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const stop = this.subscribe((active) => {
				if (active) return;
				stop();
				signal?.removeEventListener("abort", onAbort);
				resolve();
			});
			const onAbort = () => {
				stop();
				reject(new Error("Stopped"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	async run<T>(cls: WorkClass, opts: RunExclusiveOptions, fn: WorkFn<T>): Promise<T> {
		const priority = opts.priority ?? "interactive";
		if (opts.signal?.aborted) throw new Error("Stopped");
		// The job's own signal: the caller's, plus a cancel from the work list.
		const controller = new AbortController();
		const onCallerAbort = () => controller.abort();
		opts.signal?.addEventListener("abort", onCallerAbort, { once: true });
		const work = () => fn(controller.signal);
		if (!HEAVY_CLASSES.has(cls)) {
			// Light work. A download during a render would fight it for bandwidth
			// and GPU, so `load` waits that one out; Kokoro runs beside anything.
			if (cls === "load") {
				while (this.active?.cls === "render") {
					await this.waitIdle(opts.signal);
				}
			}
			return work();
		}
		// The holder paused for this work and still holds the slot and the lock.
		if (this.lending > 0) return work();
		// Idle work never starts under critical pressure: the point of the
		// runners pausing is to let the tab recover.
		if (priority === "idle" && this.pressure() === "critical") {
			throw new WorkGateBusy("memory pressure", "Paused: this browser is low on memory.");
		}
		const trackedHeavy = this.trackedHeavy();
		if (opts.ifAvailable && (this.active || this.waiters.length > 0 || trackedHeavy)) {
			throw new WorkGateBusy(this.active?.label ?? this.waiters[0]?.label ?? trackedHeavy?.label ?? null);
		}
		await this.takeSlot(cls, priority, opts, controller, fn.length >= 1);
		try {
			this.letGo = await this.takeLock(opts.ifAvailable ? { ifAvailable: true } : { signal: opts.signal });
			return await work();
		} finally {
			opts.signal?.removeEventListener("abort", onCallerAbort);
			const letGo = this.letGo;
			this.letGo = null;
			await letGo?.();
			this.releaseSlot();
		}
	}

	/** Takes the cross-realm lock: resolves once it is held, with what lets go of it again. */
	private takeLock(options: { ifAvailable?: boolean; signal?: AbortSignal }): Promise<() => Promise<void>> {
		const request = this.lockRequest;
		if (!request) return Promise.resolve(async () => {});
		return new Promise((resolve, reject) => {
			let open!: () => void;
			const held = new Promise<void>((r) => {
				open = r;
			});
			const ended: Promise<void> = request(WORK_LOCK, { mode: "exclusive", ...options }, async (lock) => {
				if (options.ifAvailable && !lock) throw new WorkGateBusy("another tab");
				resolve(async () => {
					open();
					await ended.catch(() => {});
				});
				await held;
			});
			ended.catch(reject);
		});
	}

	/**
	 * Between two steps of a long job: heavy work waiting in another page of this browser has its
	 * turn, then the job goes on. The lock serves whoever asked first, so asking for it again puts
	 * this job last. With nobody waiting it is back at once. Throws when the job is cancelled while
	 * it waits.
	 */
	async giveWay(): Promise<void> {
		const letGo = this.letGo;
		if (!letGo || !this.active || this.lending > 0) return;
		this.letGo = null;
		await letGo();
		this.letGo = await this.takeLock({ signal: this.active.controller?.signal });
	}

	/**
	 * The active holder pauses and lets `fn` run heavy work under its slot and
	 * lock. The gate is not re-entrant, so without this a job the holder runs
	 * between its own steps would queue behind the holder forever.
	 */
	async lend<T>(fn: () => Promise<T>): Promise<T> {
		if (!this.active) return fn();
		this.lending += 1;
		try {
			return await fn();
		} finally {
			this.lending -= 1;
		}
	}

	private takeSlot(
		cls: WorkClass,
		priority: LeasePriority,
		opts: RunExclusiveOptions,
		controller: AbortController,
		takesSignal: boolean,
	): Promise<void> {
		const id = this.nextId++;
		if (!this.active && this.waiters.length === 0) {
			this.setActive({
				cls,
				label: opts.label,
				priority,
				startedAt: Date.now(),
				id,
				detail: opts.detail,
				jobId: opts.jobId,
				onCancel: opts.onCancel,
				controller,
				takesSignal,
			});
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			const waiter: Waiter = {
				id,
				priority,
				seq: this.seq++,
				cls,
				label: opts.label,
				detail: opts.detail,
				jobId: opts.jobId,
				onCancel: opts.onCancel,
				controller,
				takesSignal,
				queuedAt: Date.now(),
				resolve,
				reject,
				signal: opts.signal,
			};
			if (opts.signal) {
				waiter.onAbort = () => {
					this.waiters = this.waiters.filter((w) => w !== waiter);
					reject(new Error("Stopped"));
					this.notifyList();
				};
				opts.signal.addEventListener("abort", waiter.onAbort, { once: true });
			}
			this.waiters.push(waiter);
			this.notifyList();
		});
	}

	private releaseSlot(): void {
		this.setActive(null);
		this.pump();
	}

	private pump(): void {
		if (this.active || this.waiters.length === 0) return;
		// Interactive before background before idle; FIFO within a priority.
		let best = this.waiters[0];
		for (const w of this.waiters) {
			if (
				PRIORITY_RANK[w.priority] > PRIORITY_RANK[best.priority] ||
				(PRIORITY_RANK[w.priority] === PRIORITY_RANK[best.priority] && w.seq < best.seq)
			) {
				best = w;
			}
		}
		this.waiters = this.waiters.filter((w) => w !== best);
		if (best.signal && best.onAbort) best.signal.removeEventListener("abort", best.onAbort);
		this.setActive({
			cls: best.cls,
			label: best.label,
			priority: best.priority,
			startedAt: Date.now(),
			id: best.id,
			detail: best.detail,
			jobId: best.jobId,
			onCancel: best.onCancel,
			controller: best.controller,
			takesSignal: best.takesSignal,
		});
		best.resolve();
	}

	private setActive(next: ActiveWork | null): void {
		this.active = next;
		for (const fn of this.listeners) {
			try {
				fn(next);
			} catch {
				/* a listener must not break the gate */
			}
		}
		this.notifyList();
	}

	private notifyList(): void {
		if (this.listListeners.size === 0) return;
		const items = this.list();
		for (const fn of this.listListeners) {
			try {
				fn(items);
			} catch {
				/* a listener must not break the gate */
			}
		}
	}
}

let gate: WorkGate | null = null;

function realmGate(): WorkGate {
	if (!gate) gate = new WorkGate({ pressure: getPressure });
	return gate;
}

/** Run `fn` as the only heavy job in this browser (see the module comment). */
export function runExclusive<T>(cls: WorkClass, opts: RunExclusiveOptions, fn: WorkFn<T>): Promise<T> {
	return realmGate().run(cls, opts, fn);
}

/** Pause the running heavy job for `fn` (see WorkGate.lend). */
export function lendWork<T>(fn: () => Promise<T>): Promise<T> {
	return realmGate().lend(fn);
}

/** Let heavy work of this browser's other pages go first, between two steps of a long job (see WorkGate.giveWay). */
export function giveWay(): Promise<void> {
	return realmGate().giveWay();
}

export function isWorkBusy(): boolean {
	return realmGate().isBusy();
}

export function currentWork(): ActiveWork | null {
	return realmGate().current();
}

export function subscribeWork(fn: (active: ActiveWork | null) => void): () => void {
	return realmGate().subscribe(fn);
}

export function waitWorkIdle(signal?: AbortSignal): Promise<void> {
	return realmGate().waitIdle(signal);
}

/** The heavy jobs in this realm: the running one first, then the queue in run order. */
export function listWork(): WorkItem[] {
	return realmGate().list();
}

export function subscribeWorkList(fn: (items: WorkItem[]) => void): () => void {
	return realmGate().subscribeList(fn);
}

/** Drop a queued job or stop a running one (see WorkGate.cancel). */
export function cancelWork(id: number): boolean {
	return realmGate().cancel(id);
}

/** List heavy work that cannot take the slot (see WorkGate.track). */
export function trackWork(cls: WorkClass, opts: TrackWorkOptions): TrackedWork {
	return realmGate().track(cls, opts);
}

/** `fn` listed as tracked work from start to finish, however it ends. */
export async function withTrackedWork<T>(
	cls: WorkClass,
	opts: TrackWorkOptions,
	fn: (work: TrackedWork) => Promise<T>,
): Promise<T> {
	const work = trackWork(cls, opts);
	try {
		return await fn(work);
	} finally {
		work.done();
	}
}

const STT_TOOLS = new Set(["source_transcribe", "project_transcribe", "editor_captions_from_audio"]);
const LLM_TOOLS = new Set([
	"translate",
	"generate_social_meta",
	"clip_generate_ideas",
	"slide_plan",
	"pipeline_generate_ai_content",
	"pipeline_plan_from_sources",
]);
const DIFFUSION_TOOLS = new Set([
	"editor_generate_image",
	"editor_compose_image",
	"editor_animate_image",
	"editor_generate_portrait",
	"editor_ai_image",
	"editor_ai_scene",
	"editor_interview",
]);
const RENDER_TOOLS = new Set([
	"template_render_video",
	"template_render_gif",
	"template_render_audio",
	"template_render_image",
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	"queue_render_frames",
	"queue_qc_render",
	"editor_export_video",
	"editor_export_audio",
	"editor_render_gif",
	"editor_render_preview",
	"editor_prepare_export_sources",
]);

/**
 * Tools whose handler takes the render slot itself, at the export step, after
 * the narration and caption phases. The relay and the Director must not hold
 * "render" around the whole call: the gate is not re-entrant, so the export
 * inside would queue for a slot that frees only when it finishes, and every
 * storyboard build in the tab sat at "Rendering…" forever.
 */
const SELF_GATED_TOOLS = new Set(["generate_run", "generate_videos_from_clips", "generate_videos_from_csv"]);

/**
 * Tools that make a picture or a clip under some of their `op`s only. The others read the recipe or
 * change it, as light as any edit: by the tool's name alone, asking how a scene was getting on
 * waited for a whole transcription (2026-12-26).
 */
const HEAVY_OPS: Readonly<Record<string, ReadonlySet<string>>> = {
	editor_ai_scene: new Set(["composeStill", "generate", "regenerate"]),
	editor_ai_image: new Set(["generate"]),
};

/**
 * The gate class a relay tool runs under, or null for light tools (editor edits, lists) and
 * self-gated ones. `args` are the call's own: some tools are heavy only under some of their `op`s.
 */
export function toolWorkClass(tool: string, args?: Record<string, unknown> | null): WorkClass | null {
	if (SELF_GATED_TOOLS.has(tool)) return null;
	const op = args?.op;
	if (HEAVY_OPS[tool] && typeof op === "string" && !HEAVY_OPS[tool].has(op)) return null;
	if (STT_TOOLS.has(tool)) return "stt";
	if (LLM_TOOLS.has(tool)) return "llm-generate";
	if (DIFFUSION_TOOLS.has(tool)) return "diffusion";
	if (RENDER_TOOLS.has(tool)) return "render";
	if (tool === "source_index_vision") return "index";
	// The tab's picture model (a VLM under wllama) and the face compare (YuNet +
	// AuraFace) are as heavy as a generation or an index; a guest's Director runs
	// both in the tab (lib/ai-director/guest-tools.ts).
	if (tool === "media_understand" || tool === "source_index_moments") return "llm-generate";
	if (tool === "editor_compare_media") return "index";
	if (tool === "ai_load_model" || tool === "worker_prefetch") return "load";
	return null;
}

export function _resetWorkGateForTests(): void {
	gate = null;
}
