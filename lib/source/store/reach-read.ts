/**
 * Records-backed reads over everything a person reaches: the second group of
 * D5's reader switches (search, similar, related, hubs).
 * Server only: a reader imports lib/source/store/read-flags.ts statically and
 * this module with `await import` once a flag wants it, so with the flags off
 * no store, mark or gate call is made.
 *
 * Most files have no records yet, so an answer over a whole reach is merged:
 * the files whose records are current answer from records, every other file
 * from rows, in the same request and one ranking. Never a file left out
 * because its records are missing or old. Per request (`currentFiles`):
 *   1. the gate (storeGate, over the reach set the reader already listed: no
 *      second listing, no file list from a client) seals the scope;
 *   2. one store query lists the file records of the scope's whole files (one
 *      `In` filter of at most 20,000 keys: one of a request's 16 query
 *      slots). A file with no file record has no records, and its marks are
 *      never read;
 *   3. the marks of those files' addresses are read, MARKS_PER_READ to a
 *      request. A file is current when its address has a current mark
 *      (recordsCurrent's rules: records_at set, nothing due, no note of any
 *      kind; SOURCE_STORE_READ_SPLIT is not read here, see markCurrent), and it
 *      is whole on one clock and one address (no part ranges, at offset 0, so
 *      a time on the file is a time on the address: a split upload's parts
 *      and a file reached by two addresses, which rows answer once per
 *      address, read rows);
 *   4. the reader answers the current files from records and the rest from
 *      rows;
 *   5. `changedSince` reads those marks again: a write that began meanwhile
 *      sends its files to rows.
 * A gate that refuses, a store that is held or fails, a listing or a mark
 * read that fails: that request (or those files) answers from rows, and it
 * is counted. The rows' own notes (a source not listed, a matcher that
 * failed) stay in the answer as they are.
 *
 * Unlike the first group (read.ts), no row change time is read beside the
 * mark (`changedAt`): over a whole reach that is one more read per table per
 * 100 files, and every writer of the rows these four read calls
 * recordsAfterPass, which marks the file due (the plan section lists them).
 *
 * Counts and lines as read.ts keeps them, in a table of their own
 * (storeReachCounts): `search records`, `search rows: <why>`,
 * `search files: records` and `search files: rows` (how many files answered
 * each way), `search shadow: same|within floors|below floors|rows only (why)`.
 * A shadow line names the reader, how many files answered from records, and
 * the baselines' metrics: never a user id, a file name or any content.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { ReachableSet } from "@/lib/media/search/reachable";
import { reachableKeyOf } from "@/lib/media/search/types";
import { addressKey, type SourceAddress } from "@/lib/source/identity";
import { compareAnswer, THRESHOLDS } from "./baselines/compare";
import type { Answer } from "./baselines/shapes";
import { type GateDeps, type GateOptions, storeGate } from "./gate";
import { markNote } from "./mark-note";
import { afterReply as runAfterReply, readTally } from "./read";
import type { StoreReader } from "./read-flags";
import { RECORD_SHAPES } from "./records/types";
import { RECORDS_PASS, type ScopeFile, type SourceStore, type StoreScope } from "./store";
import { MAX_ROWS } from "./store/query";
import { turbopufferStore } from "./store/tpuf";
import { isStoreUnavailable } from "./turbopuffer";

type Db = SupabaseClient;
type Env = Record<string, string | undefined>;

/** lib/source/store/write.ts RECORD_MARKS (not imported: the writer is a large module). */
const MARKS = "source_record_marks";
/** Addresses in one read of the marks (an `in` filter, as reachable.ts keeps URLs short). */
export const MARKS_PER_READ = 100;
const MARK_READS_AT_ONCE = 4;

/** The readers of this group. */
export type ReachReader = Extract<StoreReader, "search" | "similar" | "related" | "hubs">;

export interface ReachDeps {
	store?: SourceStore;
	gate?: (db: Db, userId: string, opts: GateOptions, deps: GateDeps) => Promise<StoreScope>;
	env?: Env;
	/** Runs the shadow's work once the reply has gone (`after`, src/web/http.ts; inline outside a request). */
	after?: (work: () => Promise<void>) => Promise<void>;
	log?: (line: string) => void;
	now?: () => number;
}

/** The store, gate, log and clock used where a caller passes none: a test's or a script's. */
let defaults: ReachDeps = {};

/** Set (or with `{}` clear) what reads use when their caller passes nothing. Tests and scripts only. */
export function setReachDefaults(deps: ReachDeps): void {
	defaults = { ...deps };
}

export function reachDeps(given: ReachDeps = {}): ReachDeps {
	return { ...defaults, ...given };
}

export function storeOf(deps: ReachDeps): SourceStore {
	return deps.store ?? turbopufferStore({ env: deps.env });
}

/** The store did not answer (held, failed, or a records half said it cannot): this request reads rows. */
export class RowsInstead extends Error {
	readonly why: string;
	constructor(why: string) {
		super(`the records do not answer: ${why}`);
		this.name = "RowsInstead";
		this.why = why;
	}
}

/** Why a request answered from rows, as counted: the gate, the store, or what a records half said. */
export function whyRows(e: unknown): string {
	if (e instanceof RowsInstead) return e.why;
	if (e instanceof Error && e.name === "StoreGateError") return "gate";
	return isStoreUnavailable(e) ? "store" : "error";
}

// ─── Counts and the log ──────────────────────────────────────────────────────

/** This group's own counts, summary line ("reach reads") and log window, kept as lib/source/store/read.ts keeps its readers'. */
const reach = readTally("reach reads");

/** Count one outcome of a reader (`records`, `rows: due`, `files: records` by n…). */
export function reachCount(reader: ReachReader, outcome: string, deps: ReachDeps, n = 1): void {
	reach.count(reader, outcome, deps, n);
}

/**
 * How many files a request's split sent to rows, and why, beside
 * `files: records` and `files: rows`: `<reader> files not current: <why>` (a
 * part, an offset, two addresses, another file record shape, past the
 * listing, or the mark: none, due, never written, noted). A file with no
 * records at all is in `files: rows` alone.
 */
export function countNotCurrent(reader: ReachReader, current: Pick<CurrentFiles, "notCurrent">, deps: ReachDeps): void {
	for (const [why, n] of Object.entries(current.notCurrent)) reachCount(reader, `files not current: ${why}`, deps, n);
}

/** What each reader of this group did since the instance started (or since resetStoreReachCounts). */
export function storeReachCounts(): Record<string, number> {
	return reach.counts();
}

export function resetStoreReachCounts(): void {
	reach.reset();
}

/** One line, at most LOG_PER_MINUTE a minute per instance for this group; the rest are counted. */
export function reachLog(line: string, deps: ReachDeps): void {
	reach.logSampled(line, deps);
}

/** Run `work` once the reply has gone (lib/source/store/read.ts afterReply), or now outside a request. Never throws: a failure is dropped. */
export async function afterReply(work: () => Promise<void>, deps: ReachDeps): Promise<void> {
	await runAfterReply(() => work().catch(() => undefined), deps).catch(() => undefined);
}

// ─── Is a file's records current ─────────────────────────────────────────────

interface MarkRow {
	records_at?: string | null;
	due_at?: string | null;
	error?: string | null;
}

/**
 * read.ts recordsCurrent's rules over a mark already read (no row change
 * times): the same answer for the same mark as recordsCurrent asked without
 * `split`. Every note reads rows here, a split file's information-only one
 * too (mark-note.ts), whatever SOURCE_STORE_READ_SPLIT says: this group
 * merges one answer over a whole reach, a split file reaches this test only
 * when part 1 is reached without its other parts (reaching a later part sends
 * the file to rows as an offset), and its records answer for every part, so
 * it would need a cut and a compare of its own in each of the four readers.
 */
export function markCurrent(row: MarkRow | null | undefined): { current: true; recordsAt: string } | { current: false; why: string } {
	if (!row) return { current: false, why: "no mark" };
	if (row.due_at) return { current: false, why: "due" };
	const at = row.records_at ? Date.parse(row.records_at) : Number.NaN;
	if (!Number.isFinite(at)) return { current: false, why: "never written" };
	if (markNote(row.error) !== "none") return { current: false, why: "noted" };
	return { current: true, recordsAt: String(row.records_at) };
}

async function pooled<T, R>(items: readonly T[], size: number, task: (item: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	const lanes = Array.from({ length: Math.max(1, Math.min(size, items.length)) }, async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await task(items[i]);
		}
	});
	await Promise.all(lanes);
	return out;
}

/**
 * The marks of these addresses, by addressKey; null for an address whose read
 * failed (it is not current). An address with no row is absent.
 */
export async function readMarks(db: Db, addresses: readonly SourceAddress[]): Promise<{ rows: Map<string, MarkRow>; unread: Set<string>; reads: number }> {
	const unique = new Map<string, SourceAddress>();
	for (const a of addresses) unique.set(addressKey(a), a);
	const all = [...unique.values()];
	const batches: SourceAddress[][] = [];
	for (let i = 0; i < all.length; i += MARKS_PER_READ) batches.push(all.slice(i, i + MARKS_PER_READ));
	const rows = new Map<string, MarkRow>();
	const unread = new Set<string>();
	await pooled(batches, MARK_READS_AT_ONCE, async (batch) => {
		const { data, error } = await db
			.from(MARKS)
			.select("provider, provider_file_id, records_at, due_at, error")
			.in("provider", [...new Set(batch.map((a) => a.provider))])
			.in(
				"provider_file_id",
				batch.map((a) => a.fileId),
			);
		if (error) {
			for (const a of batch) unread.add(addressKey(a));
			return;
		}
		const wanted = new Set(batch.map((a) => addressKey(a)));
		for (const r of (Array.isArray(data) ? data : []) as Array<MarkRow & { provider?: string; provider_file_id?: string }>) {
			const key = addressKey({ provider: String(r.provider ?? ""), fileId: String(r.provider_file_id ?? "") });
			if (wanted.has(key)) rows.set(key, r);
		}
	});
	return { rows, unread, reads: batches.length };
}

// ─── Which files of a reach answer from records ──────────────────────────────

export interface CurrentFiles {
	scope: StoreScope;
	/** The files answered from records: whole, on one clock, every address current. */
	files: ScopeFile[];
	/** reachableKeyOf of every address of those files: the rows half leaves them out. */
	addresses: Set<string>;
	/** records_at by addressKey, for changedSince. */
	marks: Map<string, string>;
	/** Files of the scope with a file record in the store. */
	listed: number;
	/** Why the other listed files read rows, counted. */
	notCurrent: Record<string, number>;
	/** Requests this took beyond the reach listing: identity (the gate), store, marks. */
	cost: { store: number; marks: number };
}

/**
 * Which files of `reach` answer from records in this request. With no reach,
 * the gate lists it (recentReachableKeys, the one a reader that started from
 * scopeFiles already holds for 30 s) and `requested` narrows it to the files
 * the reader asks about; one that is not reachable is dropped, never read.
 * Throws (and the request reads rows) when the gate refuses or the store does
 * not list.
 */
export async function currentFiles(
	db: Db,
	userId: string,
	reach: ReachableSet | null,
	opts: { pipelineId?: string; requested?: readonly SourceAddress[] },
	deps: ReachDeps,
): Promise<CurrentFiles> {
	const scope = await (deps.gate ?? storeGate)(
		db,
		userId,
		{ pipelineId: opts.pipelineId, ...(opts.requested ? { requested: opts.requested } : {}) },
		reach ? { reach: async () => reach } : {},
	);
	const notCurrent: Record<string, number> = {};
	const not = (why: string, n = 1) => {
		notCurrent[why] = (notCurrent[why] ?? 0) + n;
	};
	const whole: ScopeFile[] = [];
	for (const f of scope.files.values()) {
		if (f.ranges) not("part");
		else if (f.addresses.some((a) => a.offsetMs !== 0)) not("offset");
		// Rows answer each address of a file apart (each has rows of its own); the records once, under one of them.
		else if (f.addresses.length > 1) not("aliases");
		else whole.push(f);
	}
	const empty = { scope, files: [], addresses: new Set<string>(), marks: new Map<string, string>(), listed: 0, notCurrent, cost: { store: 0, marks: 0 } };
	if (!whole.length) return empty;
	const store = storeOf(deps);
	// One page of a listing: the store answers `more` only below its row ceiling.
	const listing = await store.search(scope, { kinds: ["file"], files: whole.map((f) => f.key), limit: MAX_ROWS - 1 });
	if (listing.notSearched?.includes(RECORDS_PASS)) throw new RowsInstead("store");
	const withRecords = new Set<string>();
	for (const hit of listing.items) {
		const r = hit.record;
		if (r.kind !== "file") continue;
		if (r.shape !== RECORD_SHAPES.file) not("shape");
		else withRecords.add(r.file);
	}
	// Files past the listing's ceiling read rows this time.
	if (listing.more) not("listing cap");
	const listed = whole.filter((f) => withRecords.has(f.key));
	if (!listed.length) return { ...empty, cost: { store: 1, marks: 0 } };
	const marks = await readMarks(
		db,
		listed.flatMap((f) => f.addresses),
	);
	const out: ScopeFile[] = [];
	const addresses = new Set<string>();
	const at = new Map<string, string>();
	for (const f of listed) {
		let why: string | null = null;
		const times: Array<[string, string]> = [];
		for (const a of f.addresses) {
			const key = addressKey(a);
			if (marks.unread.has(key)) {
				why = "mark unread";
				break;
			}
			const state = markCurrent(marks.rows.get(key));
			if (!state.current) {
				why = state.why;
				break;
			}
			times.push([key, state.recordsAt]);
		}
		if (why) {
			not(why);
			continue;
		}
		out.push(f);
		for (const [key, recordsAt] of times) at.set(key, recordsAt);
		for (const a of f.addresses) addresses.add(reachableKeyOf(a.provider, a.fileId));
	}
	return { scope, files: out, addresses, marks: at, listed: listed.length, notCurrent, cost: { store: 1, marks: marks.reads } };
}

/**
 * Every file of a sealed scope that is whole on one address at offset 0,
 * taken as current with no mark read: for a reader over records alone (the
 * baselines' records reader, over a bundle built from the same rows). Never
 * for a request: a request learns what is current from the marks.
 */
export function everyFileCurrent(scope: StoreScope): CurrentFiles {
	const files = [...scope.files.values()].filter((f) => !f.ranges && f.addresses.length === 1 && f.addresses[0].offsetMs === 0);
	const addresses = new Set(files.map((f) => reachableKeyOf(f.addresses[0].provider, f.addresses[0].fileId)));
	return { scope, files, addresses, marks: new Map(), listed: files.length, notCurrent: {}, cost: { store: 0, marks: 0 } };
}

/** The files among `current` whose marks moved since they were read (a write began, or finished anew): those read rows. */
export async function changedSince(db: Db, current: CurrentFiles): Promise<{ files: Set<string>; reads: number }> {
	if (!current.files.length) return { files: new Set(), reads: 0 };
	const marks = await readMarks(
		db,
		current.files.flatMap((f) => f.addresses),
	);
	const changed = new Set<string>();
	for (const f of current.files) {
		for (const a of f.addresses) {
			const key = addressKey(a);
			const state = marks.unread.has(key) ? null : markCurrent(marks.rows.get(key));
			if (!state?.current || state.recordsAt !== current.marks.get(key)) {
				changed.add(f.key);
				break;
			}
		}
	}
	return { files: changed, reads: marks.reads };
}

/** The current files without `drop` (file keys), as a new CurrentFiles. */
export function withoutFiles(current: CurrentFiles, drop: ReadonlySet<string>): CurrentFiles {
	if (!drop.size) return current;
	const files = current.files.filter((f) => !drop.has(f.key));
	const addresses = new Set<string>();
	for (const f of files) for (const a of f.addresses) addresses.add(reachableKeyOf(a.provider, a.fileId));
	return { ...current, files, addresses };
}

/** The reach without these addresses (reachableKeyOf): what the rows half reads. */
export function narrowReach(reach: ReachableSet, drop: ReadonlySet<string>): ReachableSet {
	if (!drop.size) return reach;
	const keys = new Map([...reach.keys].filter(([k]) => !drop.has(k)));
	const providers: string[] = [];
	const fileIds: string[] = [];
	for (let i = 0; i < reach.providers.length; i++) {
		if (drop.has(reachableKeyOf(reach.providers[i], reach.fileIds[i]))) continue;
		providers.push(reach.providers[i]);
		fileIds.push(reach.fileIds[i]);
	}
	return { ...reach, keys, providers, fileIds };
}

/** Only these addresses of the reach (reachableKeyOf). */
export function onlyReach(reach: ReachableSet, keep: ReadonlySet<string>): ReachableSet {
	const drop = new Set([...reach.keys.keys()].filter((k) => !keep.has(k)));
	for (let i = 0; i < reach.providers.length; i++) {
		const k = reachableKeyOf(reach.providers[i], reach.fileIds[i]);
		if (!keep.has(k)) drop.add(k);
	}
	return narrowReach(reach, drop);
}

// ─── The shadow's score ──────────────────────────────────────────────────────

/** Each metric's value when two answers agree in full. */
const PERFECT: Record<string, number> = { fileRecall: 1, momentRecall: 1, top1: 1, rankShift: 0, strengthRecall: 1, keyRecall: 1, counts: 1 };

export type ShadowVerdict = "same" | "within floors" | "below floors";

/** The baselines' metrics of the records answer against the rows', and where they stand against the reader's floors (compare.ts THRESHOLDS). */
export function shadowVerdict(reader: ReachReader, rows: Answer, records: Answer): { verdict: ShadowVerdict; metrics: Record<string, number> } {
	const { metrics } = compareAnswer(rows, records);
	const same = Object.entries(metrics).every(([k, v]) => (k in PERFECT ? v === PERFECT[k] : true));
	if (same) return { verdict: "same", metrics };
	const floors = THRESHOLDS[reader].min;
	const within = Object.entries(floors).every(([k, min]) => (metrics[k] ?? 0) >= min);
	return { verdict: within ? "within floors" : "below floors", metrics };
}

/**
 * Count a shadow read and, when the answers differ, log one line: the reader,
 * how many files answered from records, and the metrics. No key, no name.
 */
export function shadowReport(reader: ReachReader, rows: Answer, records: Answer, meta: { current: number; files: number }, deps: ReachDeps): ShadowVerdict {
	const { verdict, metrics } = shadowVerdict(reader, rows, records);
	reachCount(reader, `shadow: ${verdict}`, deps);
	if (verdict !== "same") {
		const score = Object.entries(metrics)
			.map(([k, v]) => `${k} ${v}`)
			.join(", ");
		reachLog(`[source-store] shadow ${reader}: ${meta.current} of ${meta.files} files from records; ${score} (${verdict})`, deps);
	}
	return verdict;
}
