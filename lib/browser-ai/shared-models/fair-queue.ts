/**
 * The holder's queue for one model: fair across realms, first come first
 * served within a realm, one job at a time unless the client can run more.
 *
 * Fair means round robin over realms (lanes): a tab that sends forty
 * captions does not make a tab that sends one wait for all forty. The
 * holder's own calls are a lane too, with one exception that keeps a single
 * tab exactly as it was: while no other realm has work queued or running,
 * the holder's own call starts at once (`bypass`), however many of its own
 * are already running. Once another realm is waiting, the holder's calls
 * queue in their lane like anyone else's.
 *
 * Pure: no DOM, tested on Node.
 */

import type { QueueInfo } from "./protocol";

export class QueueCancelledError extends Error {
	readonly code = "cancelled" as const;
	constructor(message = "Cancelled") {
		super(message);
		this.name = "QueueCancelledError";
	}
}

export interface QueueJob {
	id: string;
	/** Who asked: a realm id. */
	lane: string;
	/** The holder's own call: start at once while no other lane has work. */
	bypass?: boolean;
	signal?: AbortSignal;
	onStart?: () => void;
	/** Called whenever this queued job's place changes. */
	onPosition?: (info: QueueInfo) => void;
}

interface Job extends QueueJob {
	state: "queued" | "running";
	ctl: AbortController;
	begin: () => void;
	fail: (err: Error) => void;
	lastInfo: string;
}

export interface QueueStats {
	running: number;
	queued: number;
	/** Lanes with queued or running work. */
	lanes: string[];
}

export class FairQueue {
	private readonly queued = new Map<string, Job[]>();
	/** Lanes in the order they first asked; round robin walks this list. */
	private readonly order: string[] = [];
	private readonly running = new Map<string, Job>();
	private lastServed: string | null = null;
	private readonly concurrency: number;
	private readonly onChange?: () => void;

	constructor(opts: { concurrency?: number; onChange?: () => void } = {}) {
		this.concurrency = Math.max(1, Math.floor(opts.concurrency ?? 1));
		this.onChange = opts.onChange;
	}

	/** Run `fn` when this job's turn comes. Rejects with QueueCancelledError if cancelled while queued. */
	run<T>(job: QueueJob, fn: (signal: AbortSignal) => Promise<T> | T): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const ctl = new AbortController();
			const j: Job = {
				...job,
				state: "queued",
				ctl,
				lastInfo: "",
				fail: (err) => reject(err),
				begin: () => {
					j.state = "running";
					this.running.set(j.id, j);
					this.lastServed = j.lane;
					try {
						j.onStart?.();
					} catch {
						/* a listener's problem, not the job's */
					}
					// The queue's books close before the caller hears the result, so a
					// caller that looks at the queue right after sees it as it is.
					const finish = () => {
						this.running.delete(j.id);
						this.prune();
						this.pump();
					};
					Promise.resolve()
						.then(() => fn(ctl.signal))
						.then(
							(value) => {
								finish();
								resolve(value);
							},
							(err) => {
								finish();
								reject(err);
							},
						);
				},
			};
			if (job.signal?.aborted) {
				reject(new QueueCancelledError("Stopped"));
				return;
			}
			job.signal?.addEventListener("abort", () => this.cancel(j.id, "Stopped"), { once: true });
			if (job.bypass && !this.busyForOthers(job.lane)) {
				j.begin();
				this.changed();
				return;
			}
			let lane = this.queued.get(job.lane);
			if (!lane) {
				lane = [];
				this.queued.set(job.lane, lane);
			}
			if (!this.order.includes(job.lane)) this.order.push(job.lane);
			lane.push(j);
			this.pump();
		});
	}

	/** Cancel a job: a queued one leaves the queue and rejects, a running one has its signal aborted. */
	cancel(id: string, message = "Cancelled"): boolean {
		const running = this.running.get(id);
		if (running) {
			running.ctl.abort();
			return true;
		}
		for (const [lane, jobs] of this.queued) {
			const idx = jobs.findIndex((j) => j.id === id);
			if (idx === -1) continue;
			const [job] = jobs.splice(idx, 1);
			if (jobs.length === 0) this.queued.delete(lane);
			job.fail(new QueueCancelledError(message));
			this.prune();
			this.notifyPositions();
			this.changed();
			return true;
		}
		return false;
	}

	/** A realm went away: drop everything it asked for. */
	cancelLane(lane: string, message = "Cancelled"): number {
		let n = 0;
		for (const j of [...(this.queued.get(lane) ?? [])]) if (this.cancel(j.id, message)) n++;
		for (const j of [...this.running.values()]) if (j.lane === lane && this.cancel(j.id, message)) n++;
		return n;
	}

	/** Where a job stands, or null when the queue does not know it. */
	info(id: string): QueueInfo | null {
		if (this.running.has(id)) return { ahead: 0, aheadTabs: 0, running: true };
		const order = this.serviceOrder();
		const idx = order.findIndex((j) => j.id === id);
		if (idx === -1) return null;
		const lane = order[idx].lane;
		const tabs = new Set<string>();
		for (const r of this.running.values()) if (r.lane !== lane) tabs.add(r.lane);
		for (const j of order.slice(0, idx)) if (j.lane !== lane) tabs.add(j.lane);
		return { ahead: this.running.size + idx, aheadTabs: tabs.size, running: false };
	}

	state(id: string): "queued" | "running" | null {
		if (this.running.has(id)) return "running";
		for (const jobs of this.queued.values()) if (jobs.some((j) => j.id === id)) return "queued";
		return null;
	}

	stats(): QueueStats {
		let queued = 0;
		const lanes = new Set<string>();
		for (const [lane, jobs] of this.queued) {
			queued += jobs.length;
			if (jobs.length) lanes.add(lane);
		}
		for (const j of this.running.values()) lanes.add(j.lane);
		return { running: this.running.size, queued, lanes: [...lanes] };
	}

	/** Work from any lane other than `lane`, queued or running. */
	busyForOthers(lane: string): boolean {
		for (const j of this.running.values()) if (j.lane !== lane) return true;
		for (const [l, jobs] of this.queued) if (l !== lane && jobs.length > 0) return true;
		return false;
	}

	get idle(): boolean {
		return this.running.size === 0 && this.queued.size === 0;
	}

	// ─── Internals ─────────────────────────────────────────────────────────────

	/** The queued jobs in the order they would start, round robin from the lane served last. */
	private serviceOrder(): Job[] {
		const copies = new Map<string, Job[]>();
		for (const [lane, jobs] of this.queued) if (jobs.length) copies.set(lane, [...jobs]);
		const out: Job[] = [];
		let last = this.lastServed;
		for (;;) {
			const lane = this.nextLane(last, (l) => (copies.get(l)?.length ?? 0) > 0);
			if (lane === null) break;
			const jobs = copies.get(lane) as Job[];
			out.push(jobs.shift() as Job);
			last = lane;
		}
		return out;
	}

	/** The first lane after `after` in arrival order that `has` work. */
	private nextLane(after: string | null, has: (lane: string) => boolean): string | null {
		const n = this.order.length;
		if (n === 0) return null;
		const start = after === null ? -1 : this.order.indexOf(after);
		for (let k = 1; k <= n; k++) {
			const lane = this.order[(start + k + n) % n];
			if (has(lane)) return lane;
		}
		return null;
	}

	private pump(): void {
		while (this.running.size < this.concurrency) {
			const lane = this.nextLane(this.lastServed, (l) => (this.queued.get(l)?.length ?? 0) > 0);
			if (lane === null) break;
			const jobs = this.queued.get(lane) as Job[];
			const job = jobs.shift() as Job;
			if (jobs.length === 0) this.queued.delete(lane);
			job.begin();
		}
		this.notifyPositions();
		this.changed();
	}

	/** Forget lanes with nothing queued or running, so `order` does not grow without bound. */
	private prune(): void {
		for (let i = this.order.length - 1; i >= 0; i--) {
			const lane = this.order[i];
			if (this.queued.has(lane)) continue;
			let running = false;
			for (const j of this.running.values()) if (j.lane === lane) running = true;
			if (running || lane === this.lastServed) continue;
			this.order.splice(i, 1);
		}
	}

	private notifyPositions(): void {
		for (const jobs of this.queued.values()) {
			for (const j of jobs) {
				if (!j.onPosition) continue;
				const info = this.info(j.id);
				if (!info) continue;
				const sig = `${info.ahead}/${info.aheadTabs}`;
				if (sig === j.lastInfo) continue;
				j.lastInfo = sig;
				try {
					j.onPosition(info);
				} catch {
					/* ignore */
				}
			}
		}
	}

	private changed(): void {
		try {
			this.onChange?.();
		} catch {
			/* ignore */
		}
	}
}
