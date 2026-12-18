/**
 * Ledger totals shared between realms of one browser partition.
 *
 * The main page, its hidden editor-session iframes and any other tab on the
 * same site share one renderer process budget. Each realm broadcasts what it
 * holds; the manager subtracts the others' bytes from its own budget. A
 * realm that stops broadcasting is forgotten after `STALE_MS`.
 *
 * Only within a partition: Chrome partitions `BroadcastChannel` by top-level
 * site, so a top-level AI window never appears here. Its figures arrive over
 * the postMessage bridge instead (ai-window.ts, Phase 1b).
 *
 * Liveness by lock, not by age, where Web Locks exist (shared-models/): a
 * realm that holds its presence lock is alive however long ago it reported,
 * and one whose lock is gone is dropped at once. Age alone was wrong both
 * ways: a hidden tab's 15 s timer runs once a minute after five hidden
 * minutes, and a frozen tab does not run it at all, so its multi-GB model
 * dropped out of every other tab's budget while it still sat in memory. Each
 * realm also keeps its last report in localStorage, so a tab opened next to
 * a frozen one still counts what the frozen one holds.
 */

import type { PressureLevel } from "./types";

export const REALM_CHANNEL = "ec-browser-ai";
export const REALM_BROADCAST_MS = 15_000;
export const REALM_STALE_MS = 45_000;
/** localStorage key prefix for each realm's last report. */
export const REALM_REPORT_KEY = "ec-ai:v1:report:";

/** One model a realm holds, for the shared budget's list. */
export interface RealmModel {
	family: string;
	variant: string | null;
	ramBytes: number;
	vramBytes: number;
	state: string;
}

export interface RealmReport {
	realmId: string;
	ramBytes: number;
	vramBytes: number;
	pressure: PressureLevel;
	/** Family keys the realm has ready, for the status UI. */
	ready: string[];
	at: number;
	/** The realm holds a presence lock: its liveness is the lock, not the report's age. */
	locks?: boolean;
	/** What it holds, with bytes. */
	models?: RealmModel[];
	/** "worker" for the shared AI worker (stage 2). */
	kind?: "tab" | "worker";
}

export const realmId: string = `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const others = new Map<string, RealmReport>();
let channel: BroadcastChannel | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let reporter: (() => Omit<RealmReport, "realmId" | "at">) | null = null;
const listeners = new Set<() => void>();
/** Realms holding a presence lock, from the last lock query; null where Web Locks are missing. */
let liveRealms: ReadonlySet<string> | null = null;
/** When that query ran: a report newer than the query is not judged by it. */
let liveAt = 0;

/** The lock view a report is judged by. */
export interface LiveView {
	tabs: ReadonlySet<string>;
	/** Epoch ms of the lock query. */
	at: number;
}

/** Whether a report still counts: its realm's lock is held, or (no lock to go by) it is recent. */
export function reportCounts(r: RealmReport, now: number, live: LiveView | null): boolean {
	if (live?.tabs.has(r.realmId)) return true;
	// A realm that reports holding a lock and is missing from a lock query run
	// after its report arrived has closed, crashed or been discarded, whatever
	// the report's age.
	if (live && r.locks && live.at >= r.at) return false;
	return now - r.at <= REALM_STALE_MS;
}

/** Pure: sum of the other realms' live reports. */
export function sumOthers(
	reports: Iterable<RealmReport>,
	now: number,
	live: LiveView | null = null,
): {
	ramBytes: number;
	vramBytes: number;
	worstPressure: PressureLevel;
	count: number;
} {
	let ramBytes = 0;
	let vramBytes = 0;
	let worst: PressureLevel = "ok";
	let count = 0;
	const rank: Record<PressureLevel, number> = {
		ok: 0,
		elevated: 1,
		critical: 2,
	};
	for (const r of reports) {
		if (!reportCounts(r, now, live)) continue;
		count += 1;
		ramBytes += r.ramBytes;
		vramBytes += r.vramBytes;
		if (rank[r.pressure] > rank[worst]) worst = r.pressure;
	}
	return { ramBytes, vramBytes, worstPressure: worst, count };
}

function liveView(): LiveView | null {
	return liveRealms ? { tabs: liveRealms, at: liveAt } : null;
}

export function otherRealms(now = Date.now()) {
	const live = liveView();
	for (const [id, r] of others) {
		if (reportCounts(r, now, live)) continue;
		// Before the first lock query, a report that goes by its lock (a frozen
		// tab's stored one) waits for that query instead of being thrown away.
		if (!live && r.locks) continue;
		dropRealm(id);
	}
	return sumOthers(others.values(), now, live);
}

/** The lock query's answer: which realms are alive. Null turns lock liveness off. */
export function setLiveRealms(live: ReadonlySet<string> | null, at = Date.now()): void {
	liveRealms = live;
	liveAt = at;
	if (!live) return;
	const before = others.size;
	otherRealms();
	if (others.size !== before) emit();
}

/** A realm's presence lock was released: forget it now rather than at the next query. */
export function forgetRealm(id: string): void {
	if (!others.has(id) && !storedReportKeys().includes(REALM_REPORT_KEY + id)) return;
	dropRealm(id);
	emit();
}

function dropRealm(id: string): void {
	others.delete(id);
	try {
		globalThis.localStorage?.removeItem(REALM_REPORT_KEY + id);
	} catch {
		/* storage blocked */
	}
}

function storedReportKeys(): string[] {
	try {
		const ls = globalThis.localStorage;
		if (!ls) return [];
		const keys: string[] = [];
		for (let i = 0; i < ls.length; i++) {
			const k = ls.key(i);
			if (k?.startsWith(REALM_REPORT_KEY)) keys.push(k);
		}
		return keys;
	} catch {
		return [];
	}
}

function isReport(r: unknown): r is RealmReport {
	const x = r as RealmReport | null;
	return !!x && typeof x.realmId === "string" && typeof x.ramBytes === "number" && typeof x.vramBytes === "number";
}

/** Reports other realms left in localStorage (a frozen tab cannot answer a hello). */
function seedFromStorage(): void {
	for (const k of storedReportKeys()) {
		try {
			const r = JSON.parse(globalThis.localStorage.getItem(k) ?? "null") as unknown;
			if (!isReport(r) || r.realmId === realmId) continue;
			if (!others.has(r.realmId)) others.set(r.realmId, r);
		} catch {
			/* a bad entry is skipped */
		}
	}
}

export function otherRealmReports(): RealmReport[] {
	return [...others.values()];
}

/** The other realms that count toward this realm's budget right now, with what each holds. */
export function countedRealmReports(now = Date.now()): RealmReport[] {
	const live = liveView();
	return [...others.values()].filter((r) => reportCounts(r, now, live));
}

function emit(): void {
	for (const fn of listeners) {
		try {
			fn();
		} catch {
			/* ignore */
		}
	}
}

export function subscribeRealms(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

let lastStored = "";
let lastStoredAt = 0;

/** Send this realm's figures now. Called on every ledger change and on the interval. */
export function broadcastRealm(): void {
	if (!channel || !reporter) return;
	try {
		const report: RealmReport = { realmId, at: Date.now(), ...reporter() };
		channel.postMessage(report);
		// The copy a tab opened next to a frozen one reads (see the header):
		// written when the figures change, and on the interval, not on every lease.
		const { at: _at, ...figures } = report;
		const sig = JSON.stringify(figures);
		if (sig !== lastStored || report.at - lastStoredAt >= REALM_BROADCAST_MS) {
			lastStored = sig;
			lastStoredAt = report.at;
			try {
				globalThis.localStorage?.setItem(REALM_REPORT_KEY + realmId, JSON.stringify(report));
			} catch {
				/* storage blocked or full; the broadcast still went */
			}
		}
	} catch {
		/* channel closed */
	}
}

const HELLO = "ec-browser-ai:hello";

/** Start listening and broadcasting. Idempotent; returns a stop function. */
export function startRealmSync(
	getReport: () => Omit<RealmReport, "realmId" | "at">,
): () => void {
	reporter = getReport;
	if (typeof BroadcastChannel === "undefined") return () => {};
	let onPagehide: (() => void) | null = null;
	if (!channel) {
		try {
			channel = new BroadcastChannel(REALM_CHANNEL);
			channel.onmessage = (ev: MessageEvent) => {
				const d = ev.data as { type?: string; realmId?: string } | null;
				// A realm that just started asks for everyone's figures.
				if (d?.type === HELLO && d.realmId !== realmId) {
					broadcastRealm();
					return;
				}
				const r = ev.data as RealmReport | null;
				if (!isReport(r) || r.realmId === realmId) return;
				if (r.ramBytes === 0 && r.vramBytes === 0 && (r as { bye?: boolean }).bye) {
					dropRealm(r.realmId);
				} else {
					others.set(r.realmId, { ...r, at: Date.now() });
				}
				emit();
			};
		} catch {
			channel = null;
			return () => {};
		}
		seedFromStorage();
		timer = setInterval(broadcastRealm, REALM_BROADCAST_MS);
		broadcastRealm();
		try {
			channel.postMessage({ type: HELLO, realmId });
		} catch {
			/* ignore */
		}
		// A closing tab says so; one that crashes is dropped when its lock goes.
		if (typeof addEventListener === "function") {
			onPagehide = () => sayBye();
			addEventListener("pagehide", onPagehide);
		}
	}
	return () => {
		if (timer) clearInterval(timer);
		timer = null;
		if (onPagehide && typeof removeEventListener === "function") removeEventListener("pagehide", onPagehide);
		sayBye();
		try {
			channel?.close();
		} catch {
			/* ignore */
		}
		channel = null;
		reporter = null;
	};
}

/** Tell the others this realm is gone rather than leaving them to wait for its lock or 45 s. */
function sayBye(): void {
	try {
		channel?.postMessage({
			realmId,
			at: Date.now(),
			ramBytes: 0,
			vramBytes: 0,
			pressure: "ok",
			ready: [],
			bye: true,
		});
	} catch {
		/* ignore */
	}
	try {
		globalThis.localStorage?.removeItem(REALM_REPORT_KEY + realmId);
	} catch {
		/* ignore */
	}
}

/** Test hook: forget every other realm and the lock view. */
export function _resetRealmSyncForTests(): void {
	others.clear();
	liveRealms = null;
	liveAt = 0;
}

/** Test hook: a report as if it arrived on the channel. */
export function _receiveReportForTests(r: RealmReport): void {
	others.set(r.realmId, r);
}
