/**
 * One work list per browser: every tab of this browser (one origin, one
 * storage partition) shares what it is doing, so each tab's bar in the
 * bottom-right corner lists the work of every tab, marked with the tab it
 * runs in (packages/actioneditor-editor/services/browser-work.ts is the browser half).
 *
 * Local only: tab to tab over a BroadcastChannel. Nothing goes to a server
 * and nothing is stored; a tab's rows live in the other tabs' memory while it
 * is alive and leave with it.
 *
 * A tab publishes only its own rows (its work gate, its clip-keyed renders,
 * and the tasks it runs for other tabs on a model it holds), and what it
 * publishes depends on nothing it receives. So no message is sent in reply to
 * another except where named below (a hello or a ping, each answered once),
 * and a tab never echoes a peer: the report storm realm-sync once had (see
 * emitLocal in model-manager.ts) cannot happen here. With no work in any tab,
 * nothing is sent at all.
 *
 * Messages on WORK_LIST_CHANNEL, each with `v: 1` (another version, or a type
 * this build does not know, is ignored; a later protocol takes a new channel):
 * - state: a tab's whole list, a few rows. Sent when it changes, at once for a
 *   new, finished or stopped row (at most every SHAPE_GAP_MS), at most every
 *   PROGRESS_GAP_MS while only progress moves, and never when nothing changed.
 * - hello: a tab started or woke; every tab with work answers with its state.
 * - ping: a viewer that has not heard from a tab with work for QUIET_MS asks
 *   it to say its state again. It is answered from a message handler, which a
 *   hidden tab's timer throttling does not slow.
 * - bye: the tab is closing (pagehide), or Chrome froze it (the freeze
 *   event): its rows leave at once. A frozen page can still be handed
 *   messages (Chrome 149, shared-models/rpc.ts), so a frozen tab answers a
 *   ping with bye, and says its state again when it resumes.
 * - cancel: a viewer's X on another tab's row. The owning tab runs that
 *   row's own cancel, so a row its owner gave no way to stop is not
 *   stoppable from anywhere.
 *
 * Liveness: a tab that holds its presence lock (shared-models'
 * `ec-ai:v1:tab:<id>`) says so, and a viewer that lists its rows reads the
 * held locks on each check (every CHECK_MS): a tab that closed, crashed or
 * was discarded leaves the list within about that. (A read, not a wait on the
 * lock: a waiter is granted the dead tab's lock for a moment, and a lock
 * query in that moment would take the waiter for the dead tab.) Any tab, with
 * a lock or without, that answers no ping within ANSWER_MS is silent (hung,
 * or frozen without a freeze event): its rows are hidden, it is asked again
 * every QUIET_MS, and forgotten after FORGET_MS. A tab that speaks again is
 * listed again.
 *
 * Pure: no DOM, tested on Node with a fake channel, locks and clock.
 */

import type { ChannelLike } from "./shared-models/host";
import { type LockManagerLike, snapshotLocks } from "./shared-models/locks";
import type { RemoteTask } from "./shared-models/remote-tasks";
import { type Clock, realClock } from "./shared-models/rpc";

export const WORK_LIST_VERSION = 1;
/** Versioned: a tab on another protocol is on another channel and never hears this one. */
export const WORK_LIST_CHANNEL = `ec-browser-ai-work-list:v${WORK_LIST_VERSION}`;

/** A new, finished or stopped row goes out this soon after the last message. */
export const SHAPE_GAP_MS = 250;
/** Progress alone (a percentage, a detail) goes out at most this often. */
export const PROGRESS_GAP_MS = 1_000;
/** A viewer pings a tab with work it has not heard from for this long... */
export const QUIET_MS = 5_000;
/** ...and hides its rows when the ping goes unanswered this long. */
export const ANSWER_MS = 4_000;
/** A tab that said its state this recently does not answer a ping again: the answer is on its way. */
export const ANSWER_GAP_MS = 300;
/** A silent tab is forgotten after this long. */
export const FORGET_MS = 60_000;
/** The viewer's check (pings, lock reads) runs this often while it lists another tab's rows and its page is visible. */
export const CHECK_MS = 1_000;
/** A task run for another tab stays listed this long after it ends, so a stream of short ones is one steady row. */
export const LINGER_MS = 1_500;

const MAX_ROWS = 40;
const MAX_TEXT = 300;

// ─── Rows ────────────────────────────────────────────────────────────────────

/** One row as the bars draw it (services/local-work.ts LocalWorkItem has this shape). */
export interface WorkRow {
	key: string;
	label: string;
	detail: string | null;
	status: "running" | "queued";
	jobId: string | null;
	pct: number | null;
	cancellable: boolean;
	cancel: () => void;
	since: number;
}

/** A row of this tab: what its bar draws, plus whom it runs for. */
export interface OwnWorkRow extends WorkRow {
	/** Work this tab runs for another tab on a model it holds: that tab's id. */
	forTab?: string | null;
	/** That work's model in words ("image generation"). */
	forLabel?: string | null;
}

/** A row as it crosses between tabs: plain data. */
export interface SharedWorkRow {
	key: string;
	label: string;
	detail: string | null;
	status: "running" | "queued";
	jobId: string | null;
	/** Whole percent. */
	pct: number | null;
	cancellable: boolean;
	since: number;
	forTab?: string | null;
	forLabel?: string | null;
}

/** One row of the browser's list. */
export interface BrowserWorkItem extends WorkRow {
	/** The tab it runs in; `title` is that tab's project name when known. */
	tab: { id: string; self: boolean; title: string | null };
	/** Work the row's tab runs for another tab: the asking tab's id. */
	forTab: string | null;
	/**
	 * False for a row the counts leave out because another row is the same
	 * job: this tab's task for another tab whose own row is listed too.
	 */
	counted: boolean;
}

function wholePct(pct: unknown): number | null {
	return typeof pct === "number" && Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : null;
}

export function toSharedRow(row: OwnWorkRow): SharedWorkRow {
	return {
		key: row.key,
		label: row.label,
		detail: row.detail,
		status: row.status,
		jobId: row.jobId,
		pct: wholePct(row.pct),
		cancellable: row.cancellable,
		since: row.since,
		forTab: row.forTab ?? null,
		forLabel: row.forLabel ?? null,
	};
}

// ─── Messages ────────────────────────────────────────────────────────────────

export type WorkListMessage =
	| { v: 1; t: "state"; from: string; locks: boolean; title: string | null; rows: SharedWorkRow[] }
	| { v: 1; t: "hello"; from: string }
	| { v: 1; t: "ping"; from: string; to: string }
	| { v: 1; t: "bye"; from: string; frozen: boolean }
	| { v: 1; t: "cancel"; from: string; to: string; key: string };

function text(value: unknown, max = MAX_TEXT): string | null {
	if (typeof value !== "string" || value === "") return null;
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function parseRow(value: unknown): SharedWorkRow | null {
	if (!value || typeof value !== "object") return null;
	const r = value as Record<string, unknown>;
	const key = text(r.key, 200);
	const label = text(r.label);
	if (!key || !label) return null;
	return {
		key,
		label,
		detail: text(r.detail),
		status: r.status === "queued" ? "queued" : "running",
		jobId: text(r.jobId, 200),
		pct: wholePct(r.pct),
		cancellable: r.cancellable === true,
		since: typeof r.since === "number" && Number.isFinite(r.since) ? r.since : 0,
		forTab: text(r.forTab, 200),
		forLabel: text(r.forLabel, 200),
	};
}

/** A message from another tab, checked and trimmed; null for anything this build does not know. */
export function parseWorkListMessage(data: unknown): WorkListMessage | null {
	if (!data || typeof data !== "object") return null;
	const m = data as Record<string, unknown>;
	if (m.v !== WORK_LIST_VERSION || typeof m.from !== "string" || m.from === "") return null;
	const from = m.from;
	switch (m.t) {
		case "state": {
			if (!Array.isArray(m.rows)) return null;
			const rows = m.rows
				.slice(0, MAX_ROWS)
				.map(parseRow)
				.filter((r): r is SharedWorkRow => r !== null);
			return { v: 1, t: "state", from, locks: m.locks === true, title: text(m.title, 120), rows };
		}
		case "hello":
			return { v: 1, t: "hello", from };
		case "ping":
			return typeof m.to === "string" ? { v: 1, t: "ping", from, to: m.to } : null;
		case "bye":
			return { v: 1, t: "bye", from, frozen: m.frozen === true };
		case "cancel":
			return typeof m.to === "string" && typeof m.key === "string" ? { v: 1, t: "cancel", from, to: m.to, key: m.key } : null;
		default:
			return null;
	}
}

/** What a row looks like to a viewer, without progress: a change here is sent sooner. */
function shapeOf(rows: SharedWorkRow[]): string {
	return JSON.stringify(rows.map((r) => [r.key, r.status, r.label, r.cancellable, r.jobId, r.forTab ?? null]));
}

// ─── One tab's side ──────────────────────────────────────────────────────────

export interface WorkShareEnv {
	/** This tab's id: realm-sync's realmId, the shared-models presence lock's name. */
	tabId: string;
	/** Opened on WORK_LIST_CHANNEL. Closed by stop(). */
	channel: ChannelLike;
	/** This tab's rows, as it publishes them. */
	rows: () => SharedWorkRow[];
	/** Run the cancel of this tab's row `key`; false when there is none or it cannot be stopped. */
	cancelOwn: (key: string) => boolean;
	/** This tab's name for the others (its project), when known. */
	title?: () => string | null;
	/** True while this tab holds its presence lock. */
	holdsPresence?: () => boolean;
	/** Web Locks, to read which tabs are alive; null judges other tabs by pings only. */
	locks?: LockManagerLike | null;
	/** Whether the page is visible: a hidden tab's list is not seen, so it checks nobody. */
	visible?: () => boolean;
	clock?: Clock;
}

interface Peer {
	id: string;
	title: string | null;
	rows: SharedWorkRow[];
	/** It holds its presence lock: the lock says whether it is alive. */
	locks: boolean;
	heardAt: number;
	pingAt: number | null;
	/** Did not answer a ping: its rows are hidden until it speaks again. */
	silent: boolean;
	/** Chrome froze it: its rows are hidden until it resumes. */
	frozen: boolean;
	sig: string;
}

/** Another tab whose rows count now. */
export interface PeerView {
	id: string;
	title: string | null;
	rows: SharedWorkRow[];
}

export interface WorkShareStats {
	sent: Record<string, number>;
	received: Record<string, number>;
}

interface OwnState {
	rows: SharedWorkRow[];
	title: string | null;
	locks: boolean;
	sig: string;
}

/** What a viewer shows of a peer, as a string to compare: "" when it shows nothing. */
function shownSig(p: Peer | undefined): string {
	return p && !p.silent && !p.frozen && p.rows.length > 0 ? p.sig : "";
}

export class WorkShare {
	private readonly env: WorkShareEnv;
	private readonly clock: Clock;
	private readonly peers = new Map<string, Peer>();
	private readonly listeners = new Set<() => void>();
	private started = false;
	/** Between Chrome's freeze and resume events. */
	private frozen = false;
	/** After pagehide: nothing more goes out until pageshow. */
	private closing = false;
	private viewing = false;
	private lastSentAt = Number.NEGATIVE_INFINITY;
	/** What the other tabs last heard of this one (or, with no rows, that there is nothing to hear). */
	private lastSig = "";
	private lastShape = "";
	private trailing: unknown = null;
	private trailingAt = 0;
	private ticker: unknown = null;
	private readingLocks = false;
	private readonly stats: WorkShareStats = { sent: {}, received: {} };

	constructor(env: WorkShareEnv) {
		this.env = env;
		this.clock = env.clock ?? realClock;
	}

	/** Listen, ask the other tabs for their lists, and say this one if it has work. */
	start(): void {
		if (this.started) return;
		this.started = true;
		this.env.channel.onmessage = (ev) => this.receive(ev.data);
		this.post({ v: 1, t: "hello", from: this.env.tabId });
		this.sayIfWorking();
	}

	stop(): void {
		if (!this.started) return;
		this.post({ v: 1, t: "bye", from: this.env.tabId, frozen: false });
		this.started = false;
		this.cancelTrailing();
		this.stopTicker();
		this.peers.clear();
		this.env.channel.onmessage = null;
		try {
			this.env.channel.close();
		} catch {
			/* already closed */
		}
		this.changed();
	}

	subscribe(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => {
			this.listeners.delete(fn);
		};
	}

	/** This tab's rows changed: say so, no more often than the gaps allow, and not at all when nothing a viewer sees changed. */
	localChanged(): void {
		if (!this.started || this.frozen || this.closing) return;
		const own = this.own();
		if (own.sig === this.lastSig) {
			this.cancelTrailing();
			return;
		}
		const now = this.clock.now();
		const gap = shapeOf(own.rows) !== this.lastShape ? SHAPE_GAP_MS : PROGRESS_GAP_MS;
		const wait = this.lastSentAt + gap - now;
		if (wait <= 0) {
			this.sendOwn(own);
			return;
		}
		// Once, at the end of the gap, with the list as it is then.
		if (this.trailing !== null && this.trailingAt <= now + wait) return;
		this.cancelTrailing();
		this.trailingAt = now + wait;
		this.trailing = this.clock.setTimeout(() => {
			this.trailing = null;
			this.localChanged();
		}, wait);
	}

	/** Chrome's freeze and resume events. */
	setFrozen(frozen: boolean): void {
		if (!this.started || this.frozen === frozen) return;
		this.frozen = frozen;
		if (frozen) {
			this.cancelTrailing();
			this.stopTicker();
			this.post({ v: 1, t: "bye", from: this.env.tabId, frozen: true });
			return;
		}
		this.rejoin();
	}

	/** pagehide: the tab is closing, or going into the back/forward cache. */
	pageHidden(): void {
		if (!this.started || this.closing) return;
		this.closing = true;
		this.cancelTrailing();
		this.stopTicker();
		this.post({ v: 1, t: "bye", from: this.env.tabId, frozen: false });
	}

	/** pageshow from the back/forward cache: back in the list. */
	pageShown(): void {
		if (!this.started || !this.closing) return;
		this.closing = false;
		this.rejoin();
	}

	/** A bar shows the list: keep the other tabs' rows honest (pings, lock reads). */
	setViewing(on: boolean): void {
		this.viewing = on;
		if (on) this.ensureTicker();
		else this.stopTicker();
	}

	/** Tabs whose rows count now, in the order this tab first heard them. */
	livePeers(): PeerView[] {
		const out: PeerView[] = [];
		for (const p of this.peers.values()) {
			if (shownSig(p) === "") continue;
			out.push({ id: p.id, title: p.title, rows: p.rows });
		}
		return out;
	}

	/** Another tab's project name, when it said one. */
	titleOf(tabId: string): string | null {
		return this.peers.get(tabId)?.title ?? null;
	}

	/** Ask the tab that owns row `key` to stop it. */
	cancel(tabId: string, key: string): void {
		if (!this.started || this.frozen || this.closing || tabId === this.env.tabId) return;
		this.post({ v: 1, t: "cancel", from: this.env.tabId, to: tabId, key });
	}

	getStats(): WorkShareStats {
		return { sent: { ...this.stats.sent }, received: { ...this.stats.received } };
	}

	/** One pass of the viewer's checks: on its interval, and at once when the page becomes visible. */
	check(): void {
		if (!this.started || !this.viewing || this.frozen || this.closing) return;
		if (this.env.visible && !this.env.visible()) {
			// Nobody sees this list now; the visibility change checks again.
			this.stopTicker();
			return;
		}
		const now = this.clock.now();
		let changed = false;
		let watching = false;
		let byLock = false;
		for (const p of [...this.peers.values()]) {
			if (p.rows.length === 0 || p.frozen) {
				// Nothing of it is listed. An idle tab says nothing, so this only frees memory.
				if (now - p.heardAt >= FORGET_MS) this.peers.delete(p.id);
				continue;
			}
			if (p.silent && now - p.heardAt >= FORGET_MS) {
				this.peers.delete(p.id);
				continue;
			}
			watching = true;
			if (p.locks && !p.silent) byLock = true;
			if (p.pingAt === null) {
				if (now - p.heardAt >= QUIET_MS) this.ping(p, now);
				continue;
			}
			const waited = now - p.pingAt;
			if (waited >= ANSWER_MS && !p.silent) {
				p.silent = true;
				changed = true;
			}
			// A silent tab is asked again until it answers or is forgotten.
			if (waited >= QUIET_MS) this.ping(p, now);
		}
		if (byLock && this.env.locks && !this.readingLocks) {
			this.readingLocks = true;
			void this.readLocks(now).finally(() => {
				this.readingLocks = false;
			});
		}
		if (watching) this.ensureTicker();
		else this.stopTicker();
		if (changed) this.changed();
	}

	/** A message from the channel. Answered only as its type says. */
	receive(data: unknown): void {
		if (!this.started) return;
		const m = parseWorkListMessage(data);
		if (!m || m.from === this.env.tabId) return;
		this.stats.received[m.t] = (this.stats.received[m.t] ?? 0) + 1;
		switch (m.t) {
			case "state":
				this.onState(m);
				return;
			case "hello":
				// A tab that just started, or woke, has none of this list; an idle tab has nothing to add.
				if (!this.frozen && !this.closing && this.env.rows().length > 0) this.sendOwn(this.own());
				return;
			case "ping":
				if (m.to !== this.env.tabId) return;
				if (this.frozen) {
					this.post({ v: 1, t: "bye", from: this.env.tabId, frozen: true });
					return;
				}
				if (this.closing || this.clock.now() - this.lastSentAt < ANSWER_GAP_MS) return;
				this.sendOwn(this.own());
				return;
			case "bye":
				this.onBye(m.from, m.frozen);
				return;
			case "cancel":
				if (m.to === this.env.tabId && !this.frozen && !this.closing) this.env.cancelOwn(m.key);
				return;
		}
	}

	// ─── Internals ─────────────────────────────────────────────────────────────

	private own(): OwnState {
		const rows = this.env.rows().slice(0, MAX_ROWS);
		const title = this.env.title?.() ?? null;
		const locks = this.env.holdsPresence?.() === true;
		// A name or lock change alone is news only while there are rows to go with it.
		const sig = JSON.stringify([rows, rows.length > 0 ? title : null, rows.length > 0 ? locks : false]);
		return { rows, title, locks, sig };
	}

	/**
	 * Say this tab's list to tabs that have none of it (after start, or after
	 * a bye): only when it has rows. With none, there is nothing for them to show.
	 */
	private sayIfWorking(): void {
		if (!this.started || this.frozen || this.closing) return;
		const own = this.own();
		if (own.rows.length > 0) {
			this.sendOwn(own);
			return;
		}
		this.cancelTrailing();
		this.lastSig = own.sig;
		this.lastShape = shapeOf(own.rows);
	}

	/** Back from a freeze or the back/forward cache: what this tab knew of the others may be stale, and they dropped its rows. */
	private rejoin(): void {
		const hadRows = this.livePeers().length > 0;
		this.peers.clear();
		if (hadRows) this.changed();
		this.post({ v: 1, t: "hello", from: this.env.tabId });
		this.sayIfWorking();
	}

	private sendOwn(own: OwnState): void {
		this.cancelTrailing();
		this.lastSig = own.sig;
		this.lastShape = shapeOf(own.rows);
		this.lastSentAt = this.clock.now();
		this.post({ v: 1, t: "state", from: this.env.tabId, locks: own.locks, title: own.title, rows: own.rows });
	}

	private ping(p: Peer, now: number): void {
		p.pingAt = now;
		this.post({ v: 1, t: "ping", from: this.env.tabId, to: p.id });
	}

	private onState(m: Extract<WorkListMessage, { t: "state" }>): void {
		const now = this.clock.now();
		let p = this.peers.get(m.from);
		const before = shownSig(p);
		if (!p) {
			p = { id: m.from, title: null, rows: [], locks: false, heardAt: now, pingAt: null, silent: false, frozen: false, sig: "" };
			this.peers.set(m.from, p);
		}
		p.title = m.title;
		p.rows = m.rows;
		p.locks = m.locks;
		p.heardAt = now;
		p.pingAt = null;
		p.silent = false;
		p.frozen = false;
		p.sig = JSON.stringify([m.title, m.rows]);
		if (m.rows.length > 0) this.ensureTicker();
		if (shownSig(p) !== before) this.changed();
	}

	private onBye(from: string, frozen: boolean): void {
		const p = this.peers.get(from);
		if (!p) return;
		const before = shownSig(p);
		if (frozen) {
			// Its rows leave now; it says its list again when it resumes.
			p.frozen = true;
			p.rows = [];
			p.sig = "";
			p.heardAt = this.clock.now();
		} else {
			this.peers.delete(from);
		}
		if (before !== "") this.changed();
	}

	/** Drop tabs that hold no presence lock any more: closed, crashed or discarded. */
	private async readLocks(at: number): Promise<void> {
		const locks = this.env.locks;
		if (!locks) return;
		let live: Set<string>;
		try {
			live = (await snapshotLocks(locks)).tabs;
		} catch {
			return;
		}
		if (!this.started) return;
		let changed = false;
		for (const p of [...this.peers.values()]) {
			// Only a read begun after its last word can judge it: it took its lock before it spoke.
			if (!p.locks || p.heardAt > at || live.has(p.id)) continue;
			if (shownSig(p) !== "") changed = true;
			this.peers.delete(p.id);
		}
		if (changed) this.changed();
	}

	private post(msg: WorkListMessage): void {
		try {
			this.env.channel.postMessage(msg);
			this.stats.sent[msg.t] = (this.stats.sent[msg.t] ?? 0) + 1;
		} catch {
			/* the channel is closed */
		}
	}

	private changed(): void {
		for (const fn of this.listeners) {
			try {
				fn();
			} catch {
				/* a listener's problem */
			}
		}
	}

	private cancelTrailing(): void {
		if (this.trailing === null) return;
		this.clock.clearTimeout(this.trailing);
		this.trailing = null;
	}

	private ensureTicker(): void {
		if (this.ticker !== null || !this.viewing || !this.started || this.frozen || this.closing) return;
		if (this.env.visible && !this.env.visible()) return;
		this.ticker = this.clock.setInterval(() => this.check(), CHECK_MS);
	}

	private stopTicker(): void {
		if (this.ticker === null) return;
		this.clock.clearInterval(this.ticker);
		this.ticker = null;
	}
}

// ─── Tasks run for other tabs ────────────────────────────────────────────────

interface TaskGroup {
	from: string;
	label: string;
	reason: string | null;
	since: number;
	tasks: RemoteTask[];
	/** When its last task ended; the row lingers LINGER_MS after. */
	endedAt: number | null;
}

/**
 * The rows for the tasks this tab runs on its models for other tabs: one per
 * asking tab and model, listed while its tasks run and LINGER_MS after, so a
 * vision index that sends a frame at a time is one steady row rather than a
 * row that comes and goes (and a message each time) per frame.
 */
export class RemoteTaskRows {
	private readonly groups = new Map<string, TaskGroup>();
	private timer: unknown = null;
	private readonly clock: Clock;
	private readonly lingerMs: number;

	constructor(
		private readonly opts: {
			list: () => RemoteTask[];
			/** This tab's id: tasks another holder in this JS realm runs are not its own (tests). */
			holder?: () => string | null;
			clock?: Clock;
			lingerMs?: number;
			/** The rows changed (a group came or went, or its words changed). */
			onChange: () => void;
		},
	) {
		this.clock = opts.clock ?? realClock;
		this.lingerMs = opts.lingerMs ?? LINGER_MS;
	}

	/** The task registry changed. */
	update(): void {
		const before = this.sig();
		const now = this.clock.now();
		const holder = this.opts.holder?.() ?? null;
		const live = new Map<string, RemoteTask[]>();
		for (const t of this.opts.list()) {
			// Another holder's (a second host in this JS realm, in tests), or this tab's own call.
			if ((holder && t.holder !== holder) || t.from === t.holder) continue;
			const k = `${t.from}|${t.family}`;
			const list = live.get(k);
			if (list) list.push(t);
			else live.set(k, [t]);
		}
		for (const [k, tasks] of live) {
			const last = tasks[tasks.length - 1];
			const g = this.groups.get(k);
			if (g) {
				g.tasks = tasks;
				g.endedAt = null;
				g.label = last.label;
				g.reason = last.reason ?? g.reason;
			} else {
				this.groups.set(k, {
					from: last.from,
					label: last.label,
					reason: last.reason,
					since: Math.min(...tasks.map((t) => t.since)),
					tasks,
					endedAt: null,
				});
			}
		}
		for (const [k, g] of this.groups) {
			if (live.has(k) || g.endedAt !== null) continue;
			g.tasks = [];
			g.endedAt = now;
		}
		this.expire(now);
		if (this.sig() !== before) this.opts.onChange();
	}

	rows(): OwnWorkRow[] {
		const out: OwnWorkRow[] = [];
		for (const [k, g] of this.groups) {
			out.push({
				key: `for:${k}`,
				label: `Running ${g.label} for another tab`,
				detail: g.reason,
				status: "running",
				jobId: null,
				pct: null,
				// Steady while it lingers, so the row does not flicker between a stream's tasks.
				cancellable: true,
				cancel: () => {
					for (const t of g.tasks) t.cancel();
				},
				since: g.since,
				forTab: g.from,
				forLabel: g.label,
			});
		}
		return out;
	}

	dispose(): void {
		if (this.timer !== null) this.clock.clearTimeout(this.timer);
		this.timer = null;
		this.groups.clear();
	}

	private sig(): string {
		return JSON.stringify([...this.groups].map(([k, g]) => [k, g.label, g.reason, g.since]));
	}

	/** Drop groups whose linger is over; true when one went. Sets the timer for the next. */
	private expire(now: number): boolean {
		let dropped = false;
		let next = Number.POSITIVE_INFINITY;
		for (const [k, g] of this.groups) {
			if (g.endedAt === null) continue;
			const until = g.endedAt + this.lingerMs;
			if (until <= now) {
				this.groups.delete(k);
				dropped = true;
			} else next = Math.min(next, until);
		}
		if (this.timer !== null) this.clock.clearTimeout(this.timer);
		this.timer = null;
		if (next !== Number.POSITIVE_INFINITY) {
			this.timer = this.clock.setTimeout(() => {
				this.timer = null;
				if (this.expire(this.clock.now())) this.opts.onChange();
			}, next - now);
		}
		return dropped;
	}
}

// ─── The list a bar shows ────────────────────────────────────────────────────

/** The earliest start among a tab's running rows of its own (not work it runs for another tab). */
function earliestOwnStart(rows: Array<{ status: string; since: number; forTab?: string | null }>): number | null {
	let first: number | null = null;
	for (const r of rows) {
		if (r.status !== "running" || r.forTab) continue;
		if (first === null || r.since < first) first = r.since;
	}
	return first;
}

function withAsker(detail: string | null, asker: string | null): string | null {
	if (!asker) return detail;
	return detail ? `${detail} · from ${asker}` : `from ${asker}`;
}

/**
 * This tab's rows, then each other tab's in the order first heard, as one list.
 *
 * - A job id is listed once: a relayed job another tab also names is the same job.
 * - Work a tab runs for another tab is the asking tab's job, and that tab's
 *   row stands for it wherever that tab lists running work of its own that
 *   began no later than the task: a third tab shows only the asking tab's row,
 *   and the asking tab only its own. Where the asking tab lists none (light
 *   work no list shows, a tab on an older build, a hidden editor session),
 *   the working tab's row is shown instead, "for this tab" in the tab that
 *   asked. The working tab always lists its row ("Running … for another tab"),
 *   uncounted when the asking tab's row is listed too, so the counts are of jobs.
 * - A row from another tab stops through that tab (`cancel` sends it there).
 */
export function mergeBrowserWork(input: {
	self: string;
	own: OwnWorkRow[];
	peers: PeerView[];
	titleOf?: (tabId: string) => string | null;
	cancel?: (tabId: string, key: string) => void;
}): BrowserWorkItem[] {
	const { self, own, peers } = input;
	const titleOf = (id: string) => input.titleOf?.(id) ?? null;
	const starts = new Map<string, number | null>([[self, earliestOwnStart(own)]]);
	for (const p of peers) starts.set(p.id, earliestOwnStart(p.rows));
	/** The asking tab lists running work of its own that began no later than this task. */
	const askerListsIt = (forTab: string, since: number) => {
		const start = starts.get(forTab) ?? null;
		return start !== null && start <= since;
	};
	const out: BrowserWorkItem[] = [];
	const jobIds = new Set<string>();
	const seen = (jobId: string | null) => {
		if (!jobId) return false;
		if (jobIds.has(jobId)) return true;
		jobIds.add(jobId);
		return false;
	};
	for (const r of own) {
		if (seen(r.jobId)) continue;
		const forTab = r.forTab ?? null;
		out.push({
			key: r.key,
			label: r.label,
			detail: forTab ? withAsker(r.detail, titleOf(forTab)) : r.detail,
			status: r.status,
			jobId: r.jobId,
			pct: r.pct,
			cancellable: r.cancellable,
			cancel: r.cancel,
			since: r.since,
			tab: { id: self, self: true, title: null },
			forTab,
			counted: !(forTab && askerListsIt(forTab, r.since)),
		});
	}
	for (const p of peers) {
		for (const r of p.rows) {
			const forTab = r.forTab ?? null;
			let label = r.label;
			let detail = r.detail;
			if (forTab) {
				if (askerListsIt(forTab, r.since)) continue;
				if (forTab === self) label = `Running ${r.forLabel ?? "work"} for this tab`;
				else detail = withAsker(detail, titleOf(forTab));
			}
			if (seen(r.jobId)) continue;
			const tabId = p.id;
			const key = r.key;
			const cancellable = r.cancellable;
			out.push({
				key: `tab:${tabId}:${key}`,
				label,
				detail,
				status: r.status,
				jobId: r.jobId,
				pct: r.pct,
				cancellable,
				cancel: () => {
					if (cancellable) input.cancel?.(tabId, key);
				},
				since: r.since,
				tab: { id: tabId, self: false, title: p.title },
				forTab,
				counted: true,
			});
		}
	}
	return out;
}

/** The rows the counts in a bar's subtitle take: one per job. */
export function countedWork<T extends { counted?: boolean }>(items: T[]): T[] {
	return items.filter((i) => i.counted !== false);
}
