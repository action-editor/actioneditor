/**
 * The small RPC between a realm that wants a model and the realm that holds
 * it: request ids, queue position, load and task progress, streamed chunks,
 * result, error, cancel, and deadlines so a silent holder is noticed instead
 * of waited on forever.
 *
 * Transport-agnostic: stage 1 sends envelopes to per-realm BroadcastChannel
 * inboxes (copies), stage 2 to a shared worker's MessagePort (transfers).
 *
 * Deadlines are measured from timestamps, never from how often a timer
 * fires, because a hidden tab's timers are throttled (once a second, once a
 * minute after five hidden minutes): a late tick can only make a check late,
 * not call a live holder dead. The holder answers pings from its message
 * handler, which timer throttling does not touch; a frozen holder stops
 * answering, and the asker then asks the Web Locks whether it is alive.
 *
 * Pure: no DOM, tested on Node with fake transports and a fake clock.
 */

import type { LeasePriority, ModelFamily } from "../types";
import { type FairQueue, QueueCancelledError } from "./fair-queue";
import {
	ACK_DEADLINE_MS,
	type AskerMessage,
	type Envelope,
	type HolderMessage,
	holderFrozenMessage,
	PING_INTERVAL_MS,
	type QueueInfo,
	type RequestMessage,
	SHARED_PROTOCOL,
	SILENCE_DEADLINE_MS,
	SharedModelError,
	type SharedErrorCode,
} from "./protocol";

export interface RpcTransport {
	/** Deliver to one realm. `transfer` moves buffers where the transport can (ports); others copy. */
	send(to: string, env: Envelope, transfer?: Transferable[]): void;
}

export interface Clock {
	now(): number;
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

export const realClock: Clock = {
	now: () => Date.now(),
	setInterval: (fn, ms) => setInterval(fn, ms),
	clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
	clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const ASKER_TYPES = new Set(["req", "cancel", "ping"]);

/** Which side of the RPC an envelope is for. */
export function isAskerMessage(msg: Envelope["msg"]): msg is AskerMessage {
	return ASKER_TYPES.has(msg.t);
}

function stopped(): Error {
	return new Error("Stopped");
}

// ─── Asker ───────────────────────────────────────────────────────────────────

export interface CallHandlers {
	onProgress?: (data: unknown) => void;
	onChunk?: (data: unknown) => void;
	/** Place in the holder's queue; `running: true` once the work started. */
	onQueue?: (info: QueueInfo) => void;
	signal?: AbortSignal;
	transfer?: Transferable[];
	/** A cap on the whole call, queue included. None by default: the liveness deadlines catch a dead or frozen holder. */
	timeoutMs?: number;
}

export type CallRequest = Omit<RequestMessage, "t" | "id">;

interface Pending {
	id: string;
	holder: string;
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	h: CallHandlers;
	sentAt: number;
	heardAt: number | null;
	pingAt: number | null;
	checking: boolean;
	timeout: unknown;
	onAbort: (() => void) | null;
}

export interface RpcClientOptions {
	self: string;
	transport: RpcTransport;
	clock?: Clock;
	/** Whether a realm still holds its presence lock. Asked only once a holder went quiet. */
	isAlive: (holder: string) => Promise<boolean>;
	/** Untied messages: a holder asks this realm to let go of a lease. */
	onYield?: (holder: string, leaseId: string) => void;
	/** Human name of what a request is for, for the silent-holder message. */
	describe?: (req: CallRequest) => string;
	ackMs?: number;
	pingMs?: number;
	silenceMs?: number;
}

export class SharedRpcClient {
	private readonly pending = new Map<string, Pending>();
	private readonly requests = new Map<string, CallRequest>();
	private seq = 0;
	private ticker: unknown = null;
	private readonly clock: Clock;
	private readonly ackMs: number;
	private readonly pingMs: number;
	private readonly silenceMs: number;

	constructor(private readonly opts: RpcClientOptions) {
		this.clock = opts.clock ?? realClock;
		this.ackMs = opts.ackMs ?? ACK_DEADLINE_MS;
		this.pingMs = opts.pingMs ?? PING_INTERVAL_MS;
		this.silenceMs = opts.silenceMs ?? SILENCE_DEADLINE_MS;
	}

	/** Send a request to `holder` and settle with its result. */
	call(holder: string, req: CallRequest, h: CallHandlers = {}): Promise<unknown> {
		const id = `${this.opts.self}:${++this.seq}`;
		return new Promise<unknown>((resolve, reject) => {
			if (h.signal?.aborted) {
				reject(stopped());
				return;
			}
			const p: Pending = {
				id,
				holder,
				resolve,
				reject,
				h,
				sentAt: this.clock.now(),
				heardAt: null,
				pingAt: null,
				checking: false,
				timeout: null,
				onAbort: null,
			};
			this.pending.set(id, p);
			this.requests.set(id, req);
			if (h.signal) {
				p.onAbort = () => {
					if (!this.pending.has(id)) return;
					this.send(holder, { t: "cancel", id });
					this.settle(p, stopped());
				};
				h.signal.addEventListener("abort", p.onAbort, { once: true });
			}
			if (h.timeoutMs && h.timeoutMs > 0) {
				p.timeout = this.clock.setTimeout(() => {
					if (!this.pending.has(id)) return;
					this.send(holder, { t: "cancel", id });
					this.settle(p, new SharedModelError("timeout", `No answer within ${Math.round((h.timeoutMs as number) / 1000)} s.`));
				}, h.timeoutMs);
			}
			try {
				this.opts.transport.send(holder, this.envelope(holder, { t: "req", id, ...req }), h.transfer);
			} catch (err) {
				// A payload that cannot be cloned (a function, a DOM node) must fail
				// the call, not leave it waiting for an answer that never comes.
				this.settle(p, err instanceof Error ? err : new Error(String(err)));
				return;
			}
			this.ensureTicker();
		});
	}

	/** An envelope addressed to this realm from a holder. */
	receive(env: Envelope): void {
		if (env.to !== this.opts.self || isAskerMessage(env.msg)) return;
		const m = env.msg as HolderMessage;
		if (m.t === "yield") {
			this.opts.onYield?.(env.from, m.id);
			return;
		}
		const p = this.pending.get(m.id);
		if (!p || p.holder !== env.from) return;
		p.heardAt = this.clock.now();
		switch (m.t) {
			case "ack":
			case "queue":
				this.safe(() => p.h.onQueue?.(m.queue));
				return;
			case "start":
				this.safe(() => p.h.onQueue?.({ ahead: 0, aheadTabs: 0, running: true }));
				return;
			case "progress":
				this.safe(() => p.h.onProgress?.(m.data));
				return;
			case "chunk":
				this.safe(() => p.h.onChunk?.(m.data));
				return;
			case "pong":
				if (m.state === "unknown") {
					// The holder lost the request (it restarted its queue): it will never answer.
					this.settle(p, new SharedModelError("not-holder", "The holder no longer has this request."));
				}
				return;
			case "result":
				this.settle(p, null, m.data);
				return;
			case "error":
				// A holder Chrome froze says so; the message names the model as this realm knows it.
				this.settle(p, new SharedModelError(m.code, m.code === "holder-silent" ? holderFrozenMessage(this.label(p.id)) : m.message));
				return;
		}
	}

	/** The holder's presence lock was released: everything sent to it fails, retryably. */
	holderGone(holder: string, message = "The tab holding this model closed."): void {
		for (const p of [...this.pending.values()]) {
			if (p.holder === holder) this.settle(p, new SharedModelError("holder-gone", message));
		}
	}

	/** Open requests, all or to one holder. */
	pendingCount(holder?: string): number {
		if (!holder) return this.pending.size;
		let n = 0;
		for (const p of this.pending.values()) if (p.holder === holder) n++;
		return n;
	}

	/** Holders this realm is waiting on. */
	holders(): string[] {
		return [...new Set([...this.pending.values()].map((p) => p.holder))];
	}

	close(message = "Closed"): void {
		for (const p of [...this.pending.values()]) {
			this.send(p.holder, { t: "cancel", id: p.id });
			this.settle(p, new SharedModelError("cancelled", message));
		}
		this.stopTicker();
	}

	/** One pass of the deadline checks. Runs on an interval; exposed for tests. */
	tick(): void {
		const now = this.clock.now();
		for (const p of [...this.pending.values()]) {
			if (p.checking) continue;
			if (p.heardAt === null) {
				if (now - p.sentAt > this.ackMs) this.suspect(p);
				continue;
			}
			if (p.pingAt !== null && p.pingAt > p.heardAt) {
				if (now - p.pingAt > this.silenceMs) this.suspect(p);
				continue;
			}
			if (now - p.heardAt >= this.pingMs) {
				p.pingAt = now;
				this.send(p.holder, { t: "ping", id: p.id });
			}
		}
	}

	// ─── Internals ─────────────────────────────────────────────────────────────

	private label(id: string): string {
		const req = this.requests.get(id);
		return req ? (this.opts.describe?.(req) ?? req.family) : "the model";
	}

	private suspect(p: Pending): void {
		p.checking = true;
		const label = this.label(p.id);
		void this.opts
			.isAlive(p.holder)
			.catch(() => true)
			.then((alive) => {
				if (!this.pending.has(p.id)) return;
				if (!alive) {
					this.holderGone(p.holder, `${label}: the tab holding it closed.`);
					return;
				}
				// Alive but silent: frozen or hung. Cancel so a holder that wakes up
				// drops the job rather than running work nobody waits for.
				this.send(p.holder, { t: "cancel", id: p.id });
				this.settle(
					p,
					new SharedModelError(
						"holder-silent",
						`${label} is loaded in another tab of this browser, which stopped answering (Chrome may have frozen it in the background). Switch to that tab or close it, then try again.`,
					),
				);
			});
	}

	private settle(p: Pending, err: Error | null, value?: unknown): void {
		if (!this.pending.delete(p.id)) return;
		this.requests.delete(p.id);
		if (p.timeout !== null) this.clock.clearTimeout(p.timeout);
		if (p.onAbort) p.h.signal?.removeEventListener("abort", p.onAbort);
		if (err) p.reject(err);
		else p.resolve(value);
		if (this.pending.size === 0) this.stopTicker();
	}

	private send(to: string, msg: AskerMessage): void {
		try {
			this.opts.transport.send(to, this.envelope(to, msg));
		} catch {
			/* the channel is gone; the deadlines settle what is open */
		}
	}

	private envelope(to: string, msg: AskerMessage): Envelope {
		return { v: SHARED_PROTOCOL, from: this.opts.self, to, msg };
	}

	private ensureTicker(): void {
		if (this.ticker !== null) return;
		this.ticker = this.clock.setInterval(() => this.tick(), Math.max(250, Math.min(this.pingMs, 1_000)));
	}

	private stopTicker(): void {
		if (this.ticker === null) return;
		this.clock.clearInterval(this.ticker);
		this.ticker = null;
	}

	private safe(fn: () => void): void {
		try {
			fn();
		} catch {
			/* a listener's problem */
		}
	}
}

// ─── Holder ──────────────────────────────────────────────────────────────────

export interface TaskContext {
	/** The realm that asked. */
	from: string;
	id: string;
	signal: AbortSignal;
	priority: LeasePriority;
	reason?: string;
	/** Load or task progress, delivered to the asker's `onProgress`. */
	progress(data: unknown): void;
	/** A piece of streamed output, delivered to the asker's `onChunk`. */
	chunk(data: unknown): void;
	/** Move these buffers with the result instead of copying them (ports only). */
	transfer(list: Transferable[]): void;
}

export type TaskHandler = (payload: unknown, ctx: TaskContext) => Promise<unknown> | unknown;

export interface ServerHooks {
	/** This realm holds the model lock for `key` right now. */
	holds(key: string): boolean;
	/** The handler for a family's task, or null when none is registered here. */
	handler(family: ModelFamily, task: string): TaskHandler | null;
	/** Control tasks (`@lease.open`, `@lease.close`) run at once, outside the queue. */
	control?(task: string): TaskHandler | null;
	/** The queue for one model. */
	queue(key: string): FairQueue;
	/** Wraps a queued task: hold a lease on the model while it runs. */
	around?(req: RequestMessage, from: string, fn: () => Promise<unknown>): Promise<unknown>;
	/** Another realm used `key` (a task finished, failed or was cancelled). */
	onActivity?(key: string, from: string): void;
}

export class SharedRpcServer {
	/** Open requests by id, for pongs and cancels. */
	private readonly open = new Map<string, { key: string; from: string; control: AbortController | null }>();
	private frozen = false;

	constructor(
		private readonly opts: {
			self: string;
			transport: RpcTransport;
			hooks: ServerHooks;
		},
	) {}

	receive(env: Envelope): void {
		if (env.to !== this.opts.self || !isAskerMessage(env.msg)) return;
		const m = env.msg;
		if (m.t === "req") this.onRequest(env.from, m);
		else if (m.t === "cancel") this.cancel(m.id);
		else if (m.t === "ping") {
			if (this.frozen) {
				this.fail(env.from, m.id, "holder-silent", "The tab holding the model is frozen.");
				return;
			}
			const job = this.open.get(m.id);
			let state: "queued" | "running" | "unknown" = "unknown";
			if (job) {
				state = job.control ? "running" : (this.opts.hooks.queue(job.key).state(m.id) ?? "running");
			}
			this.reply(env.from, { t: "pong", id: m.id, state });
		}
	}

	/** A realm went away: drop its queued work and stop what runs for it. */
	dropTab(tabId: string): void {
		for (const [id, job] of [...this.open]) {
			if (job.from !== tabId) continue;
			if (job.control) job.control.abort();
			else this.opts.hooks.queue(job.key).cancel(id, "The asking tab closed.");
		}
	}

	/**
	 * Chrome froze this page (its `freeze` event), or it resumed. A frozen page
	 * can still be handed messages while its workers and timers stand still
	 * (seen in Chrome 149), so it would accept work it cannot do and answer
	 * pings for it for ever. Instead other realms' open requests fail now, and
	 * new ones at once, with "holder-silent"; the askers say which tab to wake.
	 */
	setFrozen(frozen: boolean): void {
		this.frozen = frozen;
		if (!frozen) return;
		for (const [id, job] of [...this.open]) {
			if (job.from === this.opts.self) continue;
			this.fail(job.from, id, "holder-silent", "The tab holding the model is frozen.");
			if (job.control) job.control.abort();
			else this.opts.hooks.queue(job.key).cancel(id, "Frozen");
		}
	}

	/** Ask the realm holding a lease on one of our models to let go. */
	sendYield(to: string, leaseId: string): void {
		this.reply(to, { t: "yield", id: leaseId });
	}

	openCount(): number {
		return this.open.size;
	}

	private cancel(id: string): void {
		const job = this.open.get(id);
		if (!job) return;
		if (job.control) job.control.abort();
		else this.opts.hooks.queue(job.key).cancel(id, "Stopped");
	}

	private context(from: string, req: RequestMessage, signal: AbortSignal, transfer: Transferable[]): TaskContext {
		return {
			from,
			id: req.id,
			signal,
			priority: req.priority,
			reason: req.reason,
			progress: (data) => this.reply(from, { t: "progress", id: req.id, data }),
			chunk: (data) => this.reply(from, { t: "chunk", id: req.id, data }),
			transfer: (list) => {
				transfer.push(...list);
			},
		};
	}

	private onRequest(from: string, req: RequestMessage): void {
		const hooks = this.opts.hooks;
		// Frozen: nothing can run here until the page resumes (closing a lease still can).
		if (this.frozen && from !== this.opts.self && req.task !== "@lease.close") {
			this.fail(from, req.id, "holder-silent", "The tab holding the model is frozen.");
			return;
		}
		if (req.task.startsWith("@")) {
			const control = hooks.control?.(req.task) ?? null;
			if (!control) {
				this.fail(from, req.id, "unknown-task", `Unknown control task ${req.task}.`);
				return;
			}
			const ctl = new AbortController();
			this.open.set(req.id, { key: req.key, from, control: ctl });
			const transfer: Transferable[] = [];
			this.reply(from, { t: "start", id: req.id });
			Promise.resolve()
				.then(() => control(req.payload, this.context(from, req, ctl.signal, transfer)))
				.then(
					(data) => this.reply(from, { t: "result", id: req.id, data: data ?? null }, transfer),
					(err) => this.failWith(from, req.id, err, ctl.signal.aborted),
				)
				.finally(() => this.open.delete(req.id));
			return;
		}
		if (!hooks.holds(req.key)) {
			this.fail(from, req.id, "not-holder", "This tab no longer holds the model.");
			return;
		}
		const handler = hooks.handler(req.family, req.task);
		if (!handler) {
			this.fail(
				from,
				req.id,
				"unknown-task",
				`${req.family} has no task "${req.task}" in the tab holding it (an older version of the editor?). Reload that tab.`,
			);
			return;
		}
		const queue = hooks.queue(req.key);
		this.open.set(req.id, { key: req.key, from, control: null });
		const transfer: Transferable[] = [];
		const done = queue.run(
			{
				id: req.id,
				lane: from,
				onStart: () => this.reply(from, { t: "start", id: req.id }),
				onPosition: (info) => this.reply(from, { t: "queue", id: req.id, queue: info }),
			},
			(signal) => {
				const work = () => Promise.resolve(handler(req.payload, this.context(from, req, signal, transfer)));
				return hooks.around ? hooks.around(req, from, work) : work();
			},
		);
		const info = queue.info(req.id);
		if (info) this.reply(from, { t: "ack", id: req.id, queue: info });
		done
			.then(
				(data) => this.reply(from, { t: "result", id: req.id, data: data ?? null }, transfer),
				// A job that failed because this realm let the model go is the asker's
				// cue to find the new holder, not a failure of the work.
				(err) => this.failWith(from, req.id, err, err instanceof QueueCancelledError, !hooks.holds(req.key)),
			)
			.finally(() => {
				this.open.delete(req.id);
				try {
					hooks.onActivity?.(req.key, from);
				} catch {
					/* ignore */
				}
			});
	}

	private failWith(from: string, id: string, err: unknown, cancelled: boolean, lost = false): void {
		const message = err instanceof Error ? err.message : String(err);
		const code: SharedErrorCode =
			err instanceof SharedModelError
				? err.code
				: lost
					? "not-holder"
					: cancelled || message === "Stopped"
						? "cancelled"
						: "failed";
		this.fail(from, id, code, message);
	}

	private fail(to: string, id: string, code: SharedErrorCode, message: string): void {
		this.reply(to, { t: "error", id, code, message });
	}

	private reply(to: string, msg: HolderMessage, transfer?: Transferable[]): void {
		const env: Envelope = { v: SHARED_PROTOCOL, from: this.opts.self, to, msg };
		try {
			this.opts.transport.send(to, env, transfer?.length ? transfer : undefined);
		} catch (err) {
			// A result that cannot be cloned still has to settle the asker's call.
			if (msg.t === "result") {
				try {
					this.opts.transport.send(to, {
						...env,
						msg: {
							t: "error",
							id: msg.id,
							code: "failed",
							message: `The result could not be sent between tabs: ${err instanceof Error ? err.message : String(err)}`,
						},
					});
				} catch {
					/* the asker's deadlines settle it */
				}
			}
		}
	}
}
