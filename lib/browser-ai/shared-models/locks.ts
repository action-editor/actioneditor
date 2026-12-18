/**
 * The Web Locks this layer uses, behind a small interface so tests can run
 * several fake realms against one fake lock manager.
 *
 * - A presence lock per realm (`tabLockName`), held for the realm's life.
 * - A model lock per build (`modelLockName`), held by the one realm allowed
 *   to load it, from the start of its load until it unloads.
 *
 * `holderOf` maps a model lock to the realm id through the clientId both
 * locks share. `whenFree` waits on a lock and lets go at once, which turns
 * "the realm closed, crashed or was discarded" into a promise without any
 * heartbeat. Where `navigator.locks` is missing the layer is off and every
 * tab loads its own models, as before.
 */

import { keyFromModelLockName, tabIdFromLockName } from "./protocol";

export interface LockInfoLike {
	name?: string;
	mode?: string;
	clientId?: string;
}

export interface LockManagerLike {
	request(
		name: string,
		options: { mode?: "exclusive" | "shared"; ifAvailable?: boolean; signal?: AbortSignal },
		callback: (lock: { name: string } | null) => unknown,
	): Promise<unknown>;
	query(): Promise<{ held?: LockInfoLike[]; pending?: LockInfoLike[] }>;
}

/** `navigator.locks` (in a window or a worker), or null where the browser has none. */
export function browserLocks(): LockManagerLike | null {
	try {
		const nav = (globalThis as unknown as { navigator?: { locks?: LockManagerLike } }).navigator;
		const locks = nav?.locks;
		if (!locks || typeof locks.request !== "function" || typeof locks.query !== "function") return null;
		return locks;
	} catch {
		return null;
	}
}

export interface HeldLock {
	readonly name: string;
	/** Let go. Idempotent. */
	release(): void;
	/** Settles once the lock is released (by `release`). */
	readonly done: Promise<void>;
}

function abortError(): Error {
	const err = new Error("Stopped");
	err.name = "AbortError";
	return err;
}

/**
 * Take `name` and keep it until `release()`. With `ifAvailable`, resolves to
 * null at once when another realm holds it; otherwise waits (abortable).
 */
export function hold(
	locks: LockManagerLike,
	name: string,
	opts: { ifAvailable?: boolean; signal?: AbortSignal } = {},
): Promise<HeldLock | null> {
	return new Promise<HeldLock | null>((resolve, reject) => {
		let settled = false;
		const requestOpts: { mode: "exclusive"; ifAvailable?: boolean; signal?: AbortSignal } = { mode: "exclusive" };
		if (opts.ifAvailable) requestOpts.ifAvailable = true;
		else if (opts.signal) requestOpts.signal = opts.signal;
		locks
			.request(name, requestOpts, (lock) => {
				if (!lock) {
					settled = true;
					resolve(null);
					return undefined;
				}
				let release!: () => void;
				const done = new Promise<void>((r) => {
					release = r;
				});
				settled = true;
				resolve({ name, release, done });
				// The lock is held until the callback's promise settles.
				return done;
			})
			.catch((err) => {
				if (settled) return;
				settled = true;
				reject(opts.signal?.aborted ? abortError() : err);
			});
	});
}

/**
 * Resolves when `name` is free: its holder let go, closed, crashed or was
 * discarded. The waiting request is dropped when `signal` aborts.
 */
export function whenFree(locks: LockManagerLike, name: string, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(abortError());
			return;
		}
		locks
			.request(name, { mode: "exclusive", signal }, () => {
				resolve();
				return undefined;
			})
			.catch(() => reject(abortError()));
	});
}

export interface LockSnapshot {
	/** Realm ids with a held presence lock. */
	tabs: Set<string>;
	/** Model key → realm id holding its lock (null when the holder has no presence lock we can see). */
	models: Map<string, string | null>;
}

/** One `query()` read into realm and model holders. */
export async function snapshotLocks(locks: LockManagerLike): Promise<LockSnapshot> {
	const state = await locks.query();
	const clientToTab = new Map<string, string>();
	const tabs = new Set<string>();
	for (const l of state.held ?? []) {
		const tab = l.name ? tabIdFromLockName(l.name) : null;
		if (!tab) continue;
		tabs.add(tab);
		if (l.clientId) clientToTab.set(l.clientId, tab);
	}
	const models = new Map<string, string | null>();
	for (const l of state.held ?? []) {
		const key = l.name ? keyFromModelLockName(l.name) : null;
		if (!key) continue;
		models.set(key, l.clientId ? (clientToTab.get(l.clientId) ?? null) : null);
	}
	return { tabs, models };
}

/** The realm holding the model lock for `key`, or null (nobody, or not yet resolvable). */
export async function holderOf(locks: LockManagerLike, key: string): Promise<string | null> {
	const snap = await snapshotLocks(locks);
	return snap.models.get(key) ?? null;
}

export async function isTabAlive(locks: LockManagerLike, tabId: string): Promise<boolean> {
	const snap = await snapshotLocks(locks);
	return snap.tabs.has(tabId);
}
