"use client";

/**
 * local-scheduled-work.ts — a guest's Run later.
 *
 * An account's scheduled work is a row on the server that a cron makes at its
 * time (lib/mcp/scheduled-calls.ts). A guest has no server: the work is kept
 * in this browser's IndexedDB and made by an open tab of the editor, so it runs
 * only while one is open (the bar's row says so). One tab at a time runs due
 * work (a Web Lock), and every tab sees the list change (a BroadcastChannel).
 *
 * What a kind of work does is registered by the code that can do it
 * (registerLocalScheduledRunner): the export by the editor's toolbar, an
 * image on the person's GPU machine by local-scheduled-runners.ts. A runner
 * that cannot run yet (the project is not open in this tab) throws
 * LocalScheduledWait, and the work stays waiting with that message.
 */

import { useSyncExternalStore } from "react";

/** `paused` waits like `scheduled`, but no tab runs it until it is resumed. */
export type LocalScheduledStatus = "scheduled" | "paused" | "running" | "done" | "error";

export interface LocalScheduledItem {
	id: string;
	/** Which runner makes it, e.g. "export_video", "gpu_image". */
	kind: string;
	label: string;
	detail: string | null;
	/** When to run, ms since the epoch. */
	at: number;
	args: Record<string, unknown>;
	status: LocalScheduledStatus;
	/** Why it is still waiting (a runner's LocalScheduledWait), or what it made. */
	note: string | null;
	error: string | null;
	createdAt: number;
	updatedAt: number;
}

/** Thrown by a runner that cannot run in this tab yet; the work keeps waiting. */
export class LocalScheduledWait extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LocalScheduledWait";
	}
}

type Runner = (args: Record<string, unknown>) => Promise<string | void>;

/** A finished or failed item stays listed this long, so a failure is seen. */
export const KEEP_FINISHED_MS = 24 * 60 * 60_000;
/** A row "running" this long was cut off (its tab closed or reloaded mid-run). */
export const STUCK_RUNNING_MS = 30 * 60_000;
/** How often an open tab looks for due work. */
const TICK_MS = 20_000;

/** The waiting items due at `now` that this tab can run, oldest first. */
export function dueLocalItems(
	items: readonly LocalScheduledItem[],
	now: number,
	kinds: ReadonlySet<string>,
): LocalScheduledItem[] {
	return items
		.filter((i) => i.status === "scheduled" && i.at <= now && kinds.has(i.kind))
		.sort((a, b) => a.at - b.at);
}

/** What a sweep changes or drops: stuck runs become errors, old finished rows go. */
export function sweepLocalItems(
	items: readonly LocalScheduledItem[],
	now: number,
): { stuck: LocalScheduledItem[]; expired: LocalScheduledItem[] } {
	return {
		stuck: items.filter((i) => i.status === "running" && now - i.updatedAt > STUCK_RUNNING_MS),
		expired: items.filter(
			(i) => (i.status === "done" || i.status === "error") && now - i.updatedAt > KEEP_FINISHED_MS,
		),
	};
}

/** Upcoming first by time, then what ran most recently. */
export function orderLocalItems(items: readonly LocalScheduledItem[]): LocalScheduledItem[] {
	const waiting = items
		.filter((i) => i.status === "scheduled" || i.status === "paused" || i.status === "running")
		.sort((a, b) => a.at - b.at);
	const finished = items
		.filter((i) => i.status === "done" || i.status === "error")
		.sort((a, b) => b.updatedAt - a.updatedAt);
	return [...waiting, ...finished];
}

/** What a machine job's form holds that can wait in this browser's storage. */
export type KeptJobValues = Record<string, string | number | boolean | File | File[]>;

/**
 * The values a machine job is kept with: what the form held, minus anything
 * that cannot wait in this browser's storage (a text, a number, an on/off
 * value, a picture or a list of pictures can). Pure.
 */
export function keptJobValues(values: Record<string, unknown>): KeptJobValues {
	const isFile = (v: unknown): v is File => typeof File !== "undefined" && v instanceof File;
	const out: KeptJobValues = {};
	for (const [key, value] of Object.entries(values)) {
		if (typeof value === "string" ? value !== "" : typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
			out[key] = value as string | number | boolean;
		} else if (isFile(value)) {
			out[key] = value;
		} else if (Array.isArray(value) && value.length > 0 && value.every(isFile)) {
			out[key] = value;
		}
	}
	return out;
}

/** "2 files in Sources → This computer." */
export function keptFilesNote(count: number): string {
	return `${count} file${count === 1 ? "" : "s"} in Sources → This computer.`;
}

// ---- storage ----------------------------------------------------------------

const DB_NAME = "ae-local-scheduled";
const STORE = "items";
const CHANNEL = "ae-local-scheduled";

function openDb(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const req = indexedDB.open(DB_NAME, 1);
		req.onupgradeneeded = () => {
			if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" });
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error ?? new Error("Could not open this browser's storage."));
	});
}

async function withStore<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
	const db = await openDb();
	try {
		return await new Promise<T | undefined>((resolve, reject) => {
			const tx = db.transaction(STORE, mode);
			const req = fn(tx.objectStore(STORE));
			tx.oncomplete = () => resolve(req ? req.result : undefined);
			tx.onerror = () => reject(tx.error ?? new Error("Could not write this browser's storage."));
			tx.onabort = () => reject(tx.error ?? new Error("Could not write this browser's storage."));
		});
	} finally {
		db.close();
	}
}

async function readAll(): Promise<LocalScheduledItem[]> {
	return ((await withStore<LocalScheduledItem[]>("readonly", (s) => s.getAll())) ?? []) as LocalScheduledItem[];
}

async function readOne(id: string): Promise<LocalScheduledItem | null> {
	return ((await withStore<LocalScheduledItem>("readonly", (s) => s.get(id))) as LocalScheduledItem | undefined) ?? null;
}

async function put(item: LocalScheduledItem): Promise<void> {
	await withStore("readwrite", (s) => s.put(item));
}

async function remove(id: string): Promise<void> {
	await withStore("readwrite", (s) => s.delete(id));
}

// ---- change notification ----------------------------------------------------

const listeners = new Set<() => void>();
let snapshot: LocalScheduledItem[] = [];
let channel: BroadcastChannel | null = null;

async function refresh(): Promise<void> {
	try {
		snapshot = orderLocalItems(await readAll());
	} catch {
		snapshot = [];
	}
	for (const fn of listeners) fn();
}

function changed(): void {
	void refresh();
	try {
		channel?.postMessage("changed");
	} catch {
		/* another tab just reads it on its next tick */
	}
}

function ensureChannel(): void {
	if (channel || typeof BroadcastChannel === "undefined") return;
	channel = new BroadcastChannel(CHANNEL);
	channel.onmessage = () => void refresh();
}

export function subscribeLocalScheduled(fn: () => void): () => void {
	ensureChannel();
	listeners.add(fn);
	if (listeners.size === 1) void refresh();
	return () => listeners.delete(fn);
}

export function useLocalScheduled(): LocalScheduledItem[] {
	return useSyncExternalStore(
		subscribeLocalScheduled,
		() => snapshot,
		() => snapshot,
	);
}

// ---- editing ----------------------------------------------------------------

function newId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID()
		: `ls_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** Keep work to run at `at` in this browser. */
export async function addLocalScheduled(opts: {
	kind: string;
	label: string;
	detail?: string | null;
	at: Date;
	args: Record<string, unknown>;
}): Promise<LocalScheduledItem> {
	const now = Date.now();
	const item: LocalScheduledItem = {
		id: newId(),
		kind: opts.kind,
		label: opts.label,
		detail: opts.detail ?? null,
		at: opts.at.getTime(),
		args: opts.args,
		status: "scheduled",
		note: null,
		error: null,
		createdAt: now,
		updatedAt: now,
	};
	await put(item);
	changed();
	return item;
}

async function waiting(id: string): Promise<LocalScheduledItem> {
	const item = await readOne(id);
	if (!item) throw new Error("It is no longer scheduled.");
	if (item.status !== "scheduled" && item.status !== "paused") {
		throw new Error("It has already started, so it can no longer be changed.");
	}
	return item;
}

/** Hold a waiting item: it keeps its time and settings, and no tab runs it until it is resumed. */
export async function pauseLocal(id: string): Promise<void> {
	const item = await waiting(id);
	await put({ ...item, status: "paused", note: null, updatedAt: Date.now() });
	changed();
}

/**
 * Let a paused item run at its time again. One whose time passed while it was
 * paused needs a new time (rescheduleLocal) or Run now: resuming never starts
 * work the person did not just ask for.
 */
export async function resumeLocal(id: string, now = Date.now()): Promise<void> {
	const item = await waiting(id);
	if (item.status !== "paused") return;
	if (item.at <= now) throw new LocalScheduledTimePassed();
	await put({ ...item, status: "scheduled", updatedAt: Date.now() });
	changed();
}

/** resumeLocal on an item whose time has passed. */
export class LocalScheduledTimePassed extends Error {
	constructor() {
		super("Its time passed while it was paused. Pick a new time, or run it now.");
		this.name = "LocalScheduledTimePassed";
	}
}

/** One setting of a waiting item that a form can change: a text, number or on/off value. */
export interface LocalScheduledField {
	/** Where it sits in args, e.g. ["prompt"] or ["settings", "fps"]. */
	path: string[];
	label: string;
	value: string | number | boolean;
}

/** Keys that name what the work is about, not how it is done. */
const FIXED_ARG = /(^id$|Id$|Ids$|Name$|Url$|^url$)/;

/**
 * The settings of a waiting item a person may change before it runs: the
 * text, number and on/off values in its args, one level into an object (an
 * export's `settings`). What it works on (ids, names, addresses) stays put.
 */
export function localEditableFields(args: Record<string, unknown>): LocalScheduledField[] {
	const out: LocalScheduledField[] = [];
	const scalar = (v: unknown): v is string | number | boolean =>
		typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
	for (const [key, value] of Object.entries(args)) {
		if (FIXED_ARG.test(key)) continue;
		if (scalar(value)) {
			out.push({ path: [key], label: key, value });
		} else if (value && typeof value === "object" && !Array.isArray(value)) {
			for (const [inner, v] of Object.entries(value as Record<string, unknown>)) {
				if (FIXED_ARG.test(inner) || !scalar(v)) continue;
				out.push({ path: [key, inner], label: inner, value: v });
			}
		}
	}
	return out;
}

/** `args` with the values at `changes` replaced; a value keeps the type it had. */
export function applyLocalFieldChanges(
	args: Record<string, unknown>,
	changes: ReadonlyArray<{ path: string[]; value: string | number | boolean }>,
): Record<string, unknown> {
	const next: Record<string, unknown> = { ...args };
	for (const { path, value } of changes) {
		if (path.length === 1) {
			if (typeof next[path[0]] === typeof value) next[path[0]] = value;
		} else if (path.length === 2) {
			const inner = next[path[0]];
			if (!inner || typeof inner !== "object" || Array.isArray(inner)) continue;
			const obj = { ...(inner as Record<string, unknown>) };
			if (typeof obj[path[1]] === typeof value) obj[path[1]] = value;
			next[path[0]] = obj;
		}
	}
	return next;
}

/** Change a waiting item's settings. A row described by its prompt follows the new prompt. */
export async function updateLocalArgs(
	id: string,
	changes: ReadonlyArray<{ path: string[]; value: string | number | boolean }>,
): Promise<void> {
	const item = await waiting(id);
	const args = applyLocalFieldChanges(item.args, changes);
	const oldPrompt = typeof item.args.prompt === "string" ? item.args.prompt : null;
	const newPrompt = typeof args.prompt === "string" ? args.prompt : null;
	const detail =
		oldPrompt !== null && newPrompt !== null && oldPrompt !== newPrompt ? newPrompt.slice(0, 80) : item.detail;
	await put({ ...item, args, detail, note: null, updatedAt: Date.now() });
	changed();
}

export async function rescheduleLocal(id: string, at: Date): Promise<void> {
	const item = await waiting(id);
	await put({ ...item, at: at.getTime(), note: null, updatedAt: Date.now() });
	changed();
}

/** Cancel a waiting item, or clear a finished one from the list. */
export async function removeLocalScheduled(id: string): Promise<void> {
	const item = await readOne(id);
	if (item?.status === "running") throw new Error("It is running; stop it from the list above.");
	await remove(id);
	changed();
}

/** Make it due now; the next tick of a tab that can run it does. */
export async function runLocalScheduledNow(id: string): Promise<void> {
	const item = await waiting(id);
	await put({ ...item, status: "scheduled", at: Date.now(), note: null, updatedAt: Date.now() });
	changed();
	void tick();
}

// ---- running ------------------------------------------------------------------

const runners = new Map<string, Runner>();

/** This tab can make `kind`. Returns the unregister. */
export function registerLocalScheduledRunner(kind: string, run: Runner): () => void {
	runners.set(kind, run);
	void tick();
	return () => {
		if (runners.get(kind) === run) runners.delete(kind);
	};
}

let ticking = false;

async function runDue(): Promise<void> {
	const now = Date.now();
	const items = await readAll();
	const { stuck, expired } = sweepLocalItems(items, now);
	for (const i of stuck) {
		await put({ ...i, status: "error", error: "The tab running it closed before it finished.", updatedAt: now });
	}
	for (const i of expired) await remove(i.id);
	if (stuck.length || expired.length) changed();
	for (const due of dueLocalItems(items, now, new Set(runners.keys()))) {
		const run = runners.get(due.kind);
		const fresh = await readOne(due.id);
		if (!run || !fresh || fresh.status !== "scheduled") continue;
		await put({ ...fresh, status: "running", note: null, updatedAt: Date.now() });
		changed();
		try {
			const note = await run(fresh.args);
			await put({ ...fresh, status: "done", note: note || null, updatedAt: Date.now() });
		} catch (e) {
			if (e instanceof LocalScheduledWait) {
				await put({ ...fresh, status: "scheduled", note: e.message, updatedAt: Date.now() });
			} else {
				await put({
					...fresh,
					status: "error",
					error: e instanceof Error ? e.message : "It failed.",
					updatedAt: Date.now(),
				});
			}
		}
		changed();
	}
}

/** One look for due work, in one tab at a time. */
async function tick(): Promise<void> {
	if (ticking || typeof indexedDB === "undefined") return;
	ticking = true;
	try {
		const locks = (navigator as Navigator & { locks?: LockManager }).locks;
		if (locks?.request) {
			await locks.request("ae-local-scheduled-run", { ifAvailable: true }, async (lock) => {
				if (lock) await runDue();
			});
		} else {
			await runDue();
		}
	} catch (e) {
		console.warn("[local-scheduled] tick failed", e);
	} finally {
		ticking = false;
	}
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Look for due work while this tab is open. Returns the stop. */
export function startLocalScheduledTicker(): () => void {
	if (typeof window === "undefined") return () => {};
	ensureChannel();
	if (!timer) {
		timer = setInterval(() => void tick(), TICK_MS);
		void tick();
	}
	const onVisible = () => {
		if (document.visibilityState === "visible") void tick();
	};
	document.addEventListener("visibilitychange", onVisible);
	return () => {
		document.removeEventListener("visibilitychange", onVisible);
		if (timer) clearInterval(timer);
		timer = null;
	};
}
