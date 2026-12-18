/**
 * This realm's side of model sharing: it holds the presence lock, claims
 * model locks for what it loads, serves other realms' work on those models
 * through a fair queue, and sends its own work to whichever realm holds a
 * model it does not.
 *
 * Stage 1 delivers envelopes through per-realm BroadcastChannel inboxes (a
 * copy per message, only to the addressed realm). Stage 2 adds a route to
 * the shared worker over its MessagePort (`setRoute`), with transfers.
 *
 * The model manager owns the policy (when to claim, when to unload); this
 * class owns the mechanics. "Who holds model X" is answered here and only
 * here (`locate`), so a later step that adds holders outside this browser
 * (the desktop app, a server) has one place to change.
 */

import type { LeasePriority, ModelFamily } from "../types";
import { FairQueue } from "./fair-queue";
import {
	type HeldLock,
	hold,
	isTabAlive,
	type LockManagerLike,
	type LockSnapshot,
	snapshotLocks,
	whenFree,
} from "./locks";
import {
	type Envelope,
	inboxChannelName,
	isEnvelope,
	REMOTE_RECENT_MS,
	type RequestMessage,
	SharedModelError,
	tabLockName,
} from "./protocol";
import { withRemoteTask } from "./remote-tasks";
import {
	type CallHandlers,
	type CallRequest,
	type Clock,
	isAskerMessage,
	realClock,
	SharedRpcClient,
	SharedRpcServer,
	type TaskContext,
	type TaskHandler,
} from "./rpc";

// ─── Task registry (code, so one per JS realm) ───────────────────────────────

interface TaskEntry {
	handler: TaskHandler;
	/** Jobs on one model that may run at once. Default 1. */
	concurrency: number;
}

const tasks = new Map<string, TaskEntry>();

/**
 * Register the holder side of a family's task. The handler runs the model
 * here for another realm; it must call the client's local function, never
 * the wrapper that routes, and never take the work gate (the asking realm
 * already holds it for the job this task belongs to).
 */
export function registerSharedTask(
	family: ModelFamily,
	task: string,
	handler: TaskHandler,
	opts: { concurrency?: number } = {},
): void {
	tasks.set(`${family}/${task}`, { handler, concurrency: Math.max(1, opts.concurrency ?? 1) });
}

export function sharedTaskRegistered(family: ModelFamily, task: string): boolean {
	return tasks.has(`${family}/${task}`);
}

/** The handler registered for a family's task, or null. */
export function sharedTaskHandler(family: ModelFamily, task: string): TaskHandler | null {
	return tasks.get(`${family}/${task}`)?.handler ?? null;
}

function concurrencyFor(family: string): number {
	let n = 1;
	for (const [k, t] of tasks) if (k.startsWith(`${family}/`)) n = Math.max(n, t.concurrency);
	return n;
}

// ─── Environment ─────────────────────────────────────────────────────────────

export interface ChannelLike {
	postMessage(message: unknown): void;
	onmessage: ((ev: { data: unknown }) => void) | null;
	close(): void;
}

export type ChannelFactory = (name: string) => ChannelLike;

export function browserChannels(): ChannelFactory | null {
	if (typeof BroadcastChannel === "undefined") return null;
	return (name) => new BroadcastChannel(name) as unknown as ChannelLike;
}

/** What the manager lends the host: leases on its own models, and news about holders. */
export interface HostHooks {
	/** Hold a lease on a model this realm holds, for another realm (a queued task, or `@lease.open`). */
	leaseForRemote(
		family: ModelFamily,
		variant: string | null,
		opts: {
			priority: LeasePriority;
			reason: string;
			pin?: boolean;
			onProgress?: (p: unknown) => void;
			signal?: AbortSignal;
			onYield?: () => void;
			/** The build the request names: families that share one build lease the one resident here. */
			key?: string;
		},
	): Promise<{ release(): void; bytes?: { ramBytes: number; vramBytes: number } }>;
	/** A holder this realm used closed, crashed or was discarded. */
	holderGone?(holder: string): void;
	/** A holder asks this realm to let go of a lease (a higher-priority load wants the slot). */
	yieldRequested?(holder: string, remoteLeaseId: string): void;
	/** "Qwen 3.5 4B", for messages. */
	describe?(family: ModelFamily, variant: string | null): string;
	/** Something changed that the status UI shows. */
	changed?(): void;
	/** Control tasks of this realm's own ("@load" in the shared AI worker); null when unknown. */
	control?(task: string): TaskHandler | null;
}

export interface HeldModelInfo {
	key: string;
	family: string;
	variant: string | null;
	queued: number;
	running: number;
	/** Other realms with work queued or running. */
	tabs: number;
	lastRemoteAt: number | null;
	proxyLeases: number;
}

interface ProxyLease {
	id: string;
	from: string;
	key: string;
	release(): void;
}

export interface SharedModelsEnv {
	tabId: string;
	locks: LockManagerLike;
	channels: ChannelFactory;
	clock?: Clock;
	kind?: "tab" | "worker";
	/** Shorter deadlines for tests; the protocol's defaults otherwise. */
	deadlines?: { ackMs?: number; pingMs?: number; silenceMs?: number };
}

export class SharedModelsHost {
	readonly tabId: string;
	readonly kind: "tab" | "worker";
	private readonly locks: LockManagerLike;
	private readonly channels: ChannelFactory;
	private readonly clock: Clock;
	private hooks: HostHooks | null = null;
	private presence: HeldLock | null = null;
	private inbox: ChannelLike | null = null;
	private readonly outboxes = new Map<string, ChannelLike>();
	/** Destinations reached some other way than their inbox (the shared worker's port). */
	private readonly routes = new Map<string, (env: Envelope, transfer?: Transferable[]) => void>();
	readonly client: SharedRpcClient;
	readonly server: SharedRpcServer;
	private readonly held = new Map<string, { lock: HeldLock; family: string; variant: string | null }>();
	private readonly queues = new Map<string, FairQueue>();
	private readonly lastRemoteAt = new Map<string, number>();
	private readonly proxyLeases = new Map<string, ProxyLease>();
	private readonly watching = new Map<string, AbortController>();
	private readonly askers = new Map<string, AbortController>();
	private proxySeq = 0;
	private started = false;
	private lastSnapshot: { at: number; snap: LockSnapshot } | null = null;

	constructor(env: SharedModelsEnv) {
		this.tabId = env.tabId;
		this.kind = env.kind ?? "tab";
		this.locks = env.locks;
		this.channels = env.channels;
		this.clock = env.clock ?? realClock;
		const transport = { send: (to: string, e: Envelope, transfer?: Transferable[]) => this.send(to, e, transfer) };
		this.client = new SharedRpcClient({
			self: this.tabId,
			transport,
			clock: this.clock,
			isAlive: (holder) => this.isAlive(holder),
			onYield: (holder, leaseId) => this.hooks?.yieldRequested?.(holder, leaseId),
			describe: (req) => this.hooks?.describe?.(req.family, req.variant) ?? req.family,
			...env.deadlines,
		});
		this.server = new SharedRpcServer({
			self: this.tabId,
			transport,
			hooks: {
				holds: (key) => this.held.has(key),
				handler: (family, task) => tasks.get(`${family}/${task}`)?.handler ?? null,
				control: (task) => this.control(task),
				queue: (key) => this.queue(key),
				// Listed while it runs (remote-tasks.ts): the work list says this tab works for another.
				around: (req, from, fn) =>
					withRemoteTask(
						req,
						{ holder: this.tabId, from, label: this.hooks?.describe?.(req.family, req.variant), cancel: () => this.queues.get(req.key)?.cancel(req.id, "Stopped") },
						() => this.aroundTask(req, from, fn),
					),
				onActivity: (key) => {
					this.lastRemoteAt.set(key, this.clock.now());
					this.hooks?.changed?.();
				},
			},
		});
	}

	setHooks(hooks: HostHooks | null): void {
		this.hooks = hooks;
	}

	/** Take the presence lock and open the inbox. False when that is impossible here. */
	async start(): Promise<boolean> {
		if (this.started) return true;
		const presence = await hold(this.locks, tabLockName(this.tabId), { ifAvailable: true }).catch(() => null);
		if (!presence) return false;
		this.presence = presence;
		try {
			this.inbox = this.channels(inboxChannelName(this.tabId));
		} catch {
			presence.release();
			this.presence = null;
			return false;
		}
		this.inbox.onmessage = (ev) => this.receive(ev.data);
		this.started = true;
		return true;
	}

	get active(): boolean {
		return this.started;
	}

	/** The page's `freeze` / `resume` events: a frozen holder turns other tabs' work away, honestly. */
	setFrozen(frozen: boolean): void {
		this.server.setFrozen(frozen);
	}

	stop(): void {
		if (!this.started) return;
		this.started = false;
		this.client.close("This tab stopped sharing models.");
		for (const ctl of this.watching.values()) ctl.abort();
		this.watching.clear();
		for (const ctl of this.askers.values()) ctl.abort();
		this.askers.clear();
		for (const p of this.proxyLeases.values()) p.release();
		this.proxyLeases.clear();
		for (const h of this.held.values()) h.lock.release();
		this.held.clear();
		try {
			this.inbox?.close();
		} catch {
			/* ignore */
		}
		this.inbox = null;
		for (const ch of this.outboxes.values()) {
			try {
				ch.close();
			} catch {
				/* ignore */
			}
		}
		this.outboxes.clear();
		this.presence?.release();
		this.presence = null;
	}

	/** Deliver an envelope that arrived some other way (a port). */
	receive(data: unknown): void {
		if (!isEnvelope(data) || data.to !== this.tabId) return;
		if (isAskerMessage(data.msg)) this.server.receive(data);
		else this.client.receive(data);
	}

	/** Reach `to` through `send` instead of its BroadcastChannel inbox (stage 2: the worker's port). */
	setRoute(to: string, send: ((env: Envelope, transfer?: Transferable[]) => void) | null): void {
		if (send) this.routes.set(to, send);
		else this.routes.delete(to);
	}

	// ─── Holder side ───────────────────────────────────────────────────────────

	/**
	 * Become the one realm that loads `key`. Null when another realm holds it.
	 * With `waitMs`, waits that long for the holder to let go first.
	 */
	async claim(
		key: string,
		family: string,
		variant: string | null,
		opts: { waitMs?: number; signal?: AbortSignal } = {},
	): Promise<HeldLock | null> {
		const mine = this.held.get(key);
		if (mine) return mine.lock;
		let lock: HeldLock | null;
		if (opts.waitMs && opts.waitMs > 0) {
			const ctl = new AbortController();
			const timer = this.clock.setTimeout(() => ctl.abort(), opts.waitMs);
			const onAbort = () => ctl.abort();
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				lock = await hold(this.locks, modelLock(key), { signal: ctl.signal }).catch(() => null);
			} finally {
				this.clock.clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
			}
		} else {
			lock = await hold(this.locks, modelLock(key), { ifAvailable: true }).catch(() => null);
		}
		if (!lock) return null;
		this.held.set(key, { lock, family, variant });
		this.lastSnapshot = null;
		this.hooks?.changed?.();
		return lock;
	}

	/** Stop holding `key`: queued remote work fails (retryably) and the lock goes to whoever waits. */
	release(key: string): void {
		const h = this.held.get(key);
		if (!h) return;
		this.held.delete(key);
		const q = this.queues.get(key);
		if (q) {
			for (const lane of q.stats().lanes) if (lane !== this.tabId) q.cancelLane(lane, "This tab unloaded the model.");
		}
		this.queues.delete(key);
		for (const p of [...this.proxyLeases.values()]) {
			if (p.key === key) {
				p.release();
				this.proxyLeases.delete(p.id);
			}
		}
		h.lock.release();
		this.lastSnapshot = null;
		this.hooks?.changed?.();
	}

	holds(key: string): boolean {
		return this.held.has(key);
	}

	/**
	 * Run one of this realm's own calls on a model it holds. Starts at once
	 * while no other realm is waiting (nothing changes for a single tab);
	 * queues in this realm's lane once another realm has work.
	 */
	runLocal<T>(key: string, fn: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (!this.held.has(key)) return fn(signal ?? new AbortController().signal);
		return this.queue(key).run(
			{ id: `${this.tabId}:local:${++this.proxySeq}`, lane: this.tabId, bypass: true, signal },
			fn,
		);
	}

	/** True while another realm has work on `key` queued or running, or used it within REMOTE_RECENT_MS. */
	busyForOthers(key: string, now = this.clock.now()): boolean {
		const q = this.queues.get(key);
		if (q?.busyForOthers(this.tabId)) return true;
		for (const p of this.proxyLeases.values()) if (p.key === key) return true;
		const last = this.lastRemoteAt.get(key);
		return last !== undefined && now - last < REMOTE_RECENT_MS;
	}

	/** Epoch ms until which `key` is kept for other realms (0 when it is not). */
	keptForOthersUntil(key: string): number {
		const last = this.lastRemoteAt.get(key);
		return last === undefined ? 0 : last + REMOTE_RECENT_MS;
	}

	heldModels(): HeldModelInfo[] {
		const out: HeldModelInfo[] = [];
		for (const [key, h] of this.held) {
			const q = this.queues.get(key);
			const stats = q?.stats() ?? { running: 0, queued: 0, lanes: [] };
			let proxy = 0;
			for (const p of this.proxyLeases.values()) if (p.key === key) proxy++;
			out.push({
				key,
				family: h.family,
				variant: h.variant,
				queued: stats.queued,
				running: stats.running,
				tabs: stats.lanes.filter((l) => l !== this.tabId).length,
				lastRemoteAt: this.lastRemoteAt.get(key) ?? null,
				proxyLeases: proxy,
			});
		}
		return out;
	}

	private queue(key: string): FairQueue {
		let q = this.queues.get(key);
		if (!q) {
			const family = key.split("|")[0] ?? "";
			q = new FairQueue({ concurrency: concurrencyFor(family), onChange: () => this.hooks?.changed?.() });
			this.queues.set(key, q);
		}
		return q;
	}

	/** A queued task holds a lease on the model while it runs, so nothing evicts it mid-task. */
	private async aroundTask(req: RequestMessage, from: string, fn: () => Promise<unknown>): Promise<unknown> {
		this.watchAsker(from);
		// Released while the job waited: the asker finds the new holder.
		if (!this.held.has(req.key)) throw new SharedModelError("not-holder", "This tab unloaded the model.");
		if (!this.hooks) return fn();
		const lease = await this.hooks.leaseForRemote(req.family, req.variant, {
			priority: req.priority,
			reason: `another tab: ${req.reason ?? req.task}`,
			key: req.key,
		});
		try {
			return await fn();
		} finally {
			lease.release();
			this.lastRemoteAt.set(req.key, this.clock.now());
		}
	}

	private control(task: string): TaskHandler | null {
		if (task === "@lease.open") return (payload, ctx) => this.openProxyLease(payload, ctx);
		if (task === "@lease.close") {
			return (payload) => {
				const id = (payload as { leaseId?: string } | null)?.leaseId;
				const p = id ? this.proxyLeases.get(id) : undefined;
				if (p) {
					this.proxyLeases.delete(p.id);
					p.release();
					this.lastRemoteAt.set(p.key, this.clock.now());
					this.hooks?.changed?.();
				}
				return true;
			};
		}
		return this.hooks?.control?.(task) ?? null;
	}

	/**
	 * Another realm's lease, held here: the model stays resident (and loads,
	 * with progress sent back) while that realm holds its lease, exactly as a
	 * lease of this realm's own would keep it.
	 */
	private async openProxyLease(payload: unknown, ctx: TaskContext): Promise<unknown> {
		const p = payload as {
			key: string;
			family: ModelFamily;
			variant: string | null;
			priority: LeasePriority;
			pin?: boolean;
			reason?: string;
		};
		if (!this.held.has(p.key)) throw new SharedModelError("not-holder", "This tab no longer holds the model.");
		if (!this.hooks) throw new SharedModelError("not-holder", "This tab is not ready to share models.");
		this.watchAsker(ctx.from);
		const id = `${this.tabId}:lease:${++this.proxySeq}`;
		const lease = await this.hooks.leaseForRemote(p.family, p.variant, {
			priority: p.priority,
			pin: p.pin,
			reason: `another tab: ${p.reason ?? "lease"}`,
			onProgress: (prog) => ctx.progress(prog),
			signal: ctx.signal,
			onYield: () => this.server.sendYield(ctx.from, id),
			key: p.key,
		});
		if (!this.held.has(p.key)) {
			lease.release();
			throw new SharedModelError("not-holder", "This tab unloaded the model.");
		}
		this.proxyLeases.set(id, { id, from: ctx.from, key: p.key, release: () => lease.release() });
		this.lastRemoteAt.set(p.key, this.clock.now());
		this.hooks.changed?.();
		return { leaseId: id, bytes: lease.bytes ?? null };
	}

	/** When a realm that asked goes away, drop its queued work and its leases. */
	private watchAsker(from: string): void {
		if (from === this.tabId || this.askers.has(from)) return;
		const ctl = new AbortController();
		this.askers.set(from, ctl);
		void whenFree(this.locks, tabLockName(from), ctl.signal)
			.then(() => {
				this.askers.delete(from);
				this.server.dropTab(from);
				for (const p of [...this.proxyLeases.values()]) {
					if (p.from !== from) continue;
					this.proxyLeases.delete(p.id);
					p.release();
				}
				this.hooks?.changed?.();
			})
			.catch(() => {
				this.askers.delete(from);
			});
	}

	// ─── Asker side ────────────────────────────────────────────────────────────

	/**
	 * Who holds `key` right now, by one lock query. `held` without a `holder`
	 * means a realm whose presence lock this query did not show (a moment's
	 * race at its start); the caller waits a little and asks again.
	 */
	async whoHolds(key: string): Promise<{ held: boolean; holder: string | null }> {
		if (this.held.has(key)) return { held: false, holder: null };
		const snap = await this.snapshot(true);
		if (!snap.models.has(key)) return { held: false, holder: null };
		const holder = snap.models.get(key) ?? null;
		if (holder === this.tabId) return { held: false, holder: null };
		return { held: true, holder };
	}

	/** The realm holding `key` right now, or null. Never this realm. */
	async locate(key: string): Promise<string | null> {
		return (await this.whoHolds(key)).holder;
	}

	call(holder: string, req: CallRequest, h: CallHandlers = {}): Promise<unknown> {
		this.watch(holder);
		return this.client.call(holder, req, h);
	}

	/**
	 * Notice the moment `holder` closes: its presence lock frees, every call
	 * to it fails with a retryable error, and the manager re-routes. The
	 * waiting request is also what tells Chrome's freezing policy that other
	 * work depends on that tab.
	 */
	watch(holder: string): void {
		if (holder === this.tabId || this.watching.has(holder)) return;
		const ctl = new AbortController();
		this.watching.set(holder, ctl);
		void whenFree(this.locks, tabLockName(holder), ctl.signal)
			.then(() => {
				this.watching.delete(holder);
				this.lastSnapshot = null;
				this.client.holderGone(holder);
				this.closeOutbox(holder);
				this.hooks?.holderGone?.(holder);
			})
			.catch(() => {
				this.watching.delete(holder);
			});
	}

	/** Stop watching a holder this realm no longer uses. */
	unwatch(holder: string): void {
		this.watching.get(holder)?.abort();
		this.watching.delete(holder);
	}

	async isAlive(tabId: string): Promise<boolean> {
		try {
			return await isTabAlive(this.locks, tabId);
		} catch {
			return true;
		}
	}

	/** Realms alive right now, by their presence locks. */
	async liveTabs(): Promise<Set<string>> {
		return (await this.snapshot(true)).tabs;
	}

	private async snapshot(fresh: boolean): Promise<LockSnapshot> {
		const now = this.clock.now();
		if (!fresh && this.lastSnapshot && now - this.lastSnapshot.at < 1_000) return this.lastSnapshot.snap;
		const snap = await snapshotLocks(this.locks);
		this.lastSnapshot = { at: now, snap };
		return snap;
	}

	// ─── Transport ─────────────────────────────────────────────────────────────

	private send(to: string, env: Envelope, transfer?: Transferable[]): void {
		const route = this.routes.get(to);
		if (route) {
			route(env, transfer);
			return;
		}
		let ch = this.outboxes.get(to);
		if (!ch) {
			ch = this.channels(inboxChannelName(to));
			this.outboxes.set(to, ch);
		}
		// BroadcastChannel cannot transfer: buffers are copied, Blobs are shared by reference.
		ch.postMessage(env);
	}

	private closeOutbox(to: string): void {
		const ch = this.outboxes.get(to);
		if (!ch) return;
		this.outboxes.delete(to);
		try {
			ch.close();
		} catch {
			/* ignore */
		}
	}
}

function modelLock(key: string): string {
	return `ec-ai:v1:model:${key}`;
}
