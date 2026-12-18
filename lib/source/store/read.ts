/**
 * Records-backed reads: the first reader switches of plan D5.
 * Server only. A reader imports lib/source/store/read-flags.ts statically and
 * this module with `await import` once a flag wants it, so with the flags off
 * no store, mark or gate call is made.
 *
 * One file, one request (`readThrough`):
 *   1. recordsCurrent: the address's mark (source_record_marks) says its
 *      records were written (records_at), nothing is due since, the write
 *      left no note that keeps readers on rows (a refusal, a skip, records
 *      made from another address's rows, a split file written from fewer
 *      parts than it has: mark-note.ts), and no row change the reader knows
 *      of is later than records_at. A split file's information-only note
 *      answers from records only where SOURCE_STORE_READ_SPLIT names the
 *      reader (read-flags.ts); elsewhere it reads rows (`rows: split`) and the
 *      split shadow runs;
 *   2. the gate (storeGate, asked for that one address) seals the scope: the
 *      file must be reachable through that address and readable whole (no
 *      part ranges: a reader's answer is a whole file's);
 *   3. the reader turns the records into the rows' answer, or says why it
 *      cannot (a Fallback); the asked address must start the file, the
 *      store's file record must be there and every record of the shape and
 *      rules the reader knows (fileRecordsOf);
 *   4. the mark is read again: a write that began meanwhile sends the request
 *      to rows.
 * Anything else, a store that is held or failed, a gate that refused, an
 * exception, answers from rows for that request and is counted. A records
 * answer is never an empty stand-in for a failed read.
 *
 * Shadow (SOURCE_STORE_READ_SHADOW): the rows answer; after the reply the
 * records are read the same way and compared, by an exact walk that names the
 * fields that differ and by baselines/compare.ts for the score. One line per
 * mismatch, at most LOG_PER_MINUTE a minute per instance, naming the reader
 * and the file's store key: never a user id, a file name or any content. A
 * split file whose note alone kept a switched reader on rows is compared the
 * same way after its reply, and so is one a shadow reads: its counts and
 * lines say `split shadow` instead of `shadow`.
 *
 * Every outcome is counted (storeReadCounts), and an instance logs what it
 * counted at most once every SUMMARY_EVERY_MS (`[source-store] reads in the
 * last N min: cards records 40, cards rows: due 3, …`): how often each reader
 * answered from records, why it did not, and how many shadow reads it paid.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { SourceAddress } from "@/lib/source/identity";
import { compareAnswer } from "./baselines/compare";
import type { Answer } from "./baselines/shapes";
import { type GateOptions, storeGate } from "./gate";
import { markNote } from "./mark-note";
import { type StoreReader, storeReadOn, storeShadowOn, storeSplitOn, storeSplitReader } from "./read-flags";
import { type FileRecord, RECORD_SHAPES, type RecordKind, type SourceRecord } from "./records/types";
import { RECORDS_PASS, type ScopeAddress, type ScopeFile, type SourceStore, type StoreScope } from "./store";
import { turbopufferStore } from "./store/tpuf";
import { isStoreUnavailable } from "./turbopuffer";

type Db = SupabaseClient;
type Env = Record<string, string | undefined>;

/** lib/source/store/write.ts RECORD_MARKS (not imported: the writer is a large module). */
const MARKS = "source_record_marks";
/** Log lines a minute per instance, over every reader. */
export const LOG_PER_MINUTE = 10;
/** Fields named in one shadow line. */
const PATHS_PER_LINE = 6;
/** One line of counts at most this often per instance. */
export const SUMMARY_EVERY_MS = 10 * 60_000;

/** Why a reader answered from rows although records were wanted. */
export class Fallback {
	readonly why: string;
	constructor(why: string) {
		this.why = why;
	}
}

export const isFallback = (v: unknown): v is Fallback => v instanceof Fallback;

/** What a reader's records half gets: the store, the sealed scope, and the asked address within its file. */
export interface RecordsContext {
	store: SourceStore;
	scope: StoreScope;
	file: ScopeFile;
	/** The asked address; its offsetMs is where it starts in the file. */
	address: ScopeAddress;
}

export interface ReadDeps {
	store?: SourceStore;
	gate?: (db: Db, userId: string, opts: GateOptions) => Promise<StoreScope>;
	env?: Env;
	/** Runs the shadow's work once the reply has gone (`after`, src/web/http.ts; inline outside a request). */
	after?: (work: () => Promise<void>) => Promise<void>;
	log?: (line: string) => void;
	now?: () => number;
}

/**
 * One reader's read of one file. `records` gives the rows' answer (R is T)
 * when `serves`; a reader whose records cannot give its answer exactly yet
 * (`serves: false`) only ever answers from rows, and its records are compared
 * as in the shadow whichever flag names it.
 */
export interface StoreRead<T, R = T> {
	reader: StoreReader;
	db: Db;
	userId: string;
	file: SourceAddress;
	rows: () => Promise<T>;
	records: (ctx: RecordsContext) => Promise<R | Fallback>;
	serves: boolean;
	/** When the rows behind the answer last changed, where the caller knows it: records older than any of these are not current. */
	changedAt?: () => Promise<ReadonlyArray<string | null | undefined>>;
	/** Both answers in the shape the shadow compares (default: as they are): what the rows' answer holds that the reader's callers do not read is left out here. */
	view?: { rows: (value: T) => unknown; records: (value: R) => unknown };
	/** Both answers in the baselines' shape, for the score on a shadow line. */
	baseline?: { rows: (value: T) => Answer; records: (value: R) => Answer };
}

/** What readThrough uses where a caller passes nothing: a test's or a script's store, gate and log. */
let defaults: ReadDeps = {};

/** Set (or with `{}` clear) the store, gate, log and clock readThrough uses when its caller passes none. Tests and scripts only. */
export function setReadDefaults(deps: ReadDeps): void {
	defaults = { ...deps };
}

// ─── Counts and the log ──────────────────────────────────────────────────────

/** The log and clock a tally writes with (ReadDeps and reach-read.ts's ReachDeps both carry them). */
export type TallyDeps = Pick<ReadDeps, "log" | "now">;

/**
 * One group of readers' counts and log: what each did, as `"<reader>
 * <outcome>"`, with a summary line of the counts since the last one at most
 * every SUMMARY_EVERY_MS (`[source-store] <what> in the last N min: …`), and
 * lines logged at most LOG_PER_MINUTE a minute, the rest counted as `log
 * suppressed`.
 */
export interface ReadTally {
	/** Count `n` (1 when not given; nothing when n is 0) of one outcome of a reader. */
	count(reader: string, outcome: string, deps: TallyDeps, n?: number): void;
	/** One line, sampled. */
	logSampled(line: string, deps: TallyDeps): void;
	/** Every count since the instance started or since reset, by key. */
	counts(): Record<string, number>;
	reset(): void;
}

const byKey = ([a]: [string, number], [b]: [string, number]) => (a < b ? -1 : a > b ? 1 : 0);

/** A tally of its own for a group of readers (`what` names it in the summary line): this module's are "reads", lib/source/store/reach-read.ts's "reach reads". */
export function readTally(what: string): ReadTally {
	const counts = new Map<string, number>();
	/** Counts since the last summary line. */
	const recent = new Map<string, number>();
	const summary = { since: -1 };
	const logWindow = { minute: -1, lines: 0 };
	const bump = (key: string, n: number, deps: TallyDeps): void => {
		counts.set(key, (counts.get(key) ?? 0) + n);
		recent.set(key, (recent.get(key) ?? 0) + n);
		const now = (deps.now ?? Date.now)();
		if (summary.since < 0 || now < summary.since) summary.since = now;
		if (now - summary.since < SUMMARY_EVERY_MS) return;
		const line = [...recent]
			.sort(byKey)
			.map(([k, v]) => `${k} ${v}`)
			.join(", ");
		recent.clear();
		const minutes = Math.round((now - summary.since) / 60_000);
		summary.since = now;
		(deps.log ?? ((l: string) => console.info(l)))(`[source-store] ${what} in the last ${minutes} min: ${line}`);
	};
	return {
		count(reader, outcome, deps, n = 1) {
			if (n > 0) bump(`${reader} ${outcome}`, n, deps);
		},
		logSampled(line, deps) {
			const minute = Math.floor((deps.now ?? Date.now)() / 60_000);
			if (minute !== logWindow.minute) {
				logWindow.minute = minute;
				logWindow.lines = 0;
			}
			if (logWindow.lines >= LOG_PER_MINUTE) {
				bump("log suppressed", 1, deps);
				return;
			}
			logWindow.lines += 1;
			(deps.log ?? ((l: string) => console.warn(l)))(line);
		},
		counts: () => Object.fromEntries([...counts].sort(byKey)),
		reset() {
			counts.clear();
			recent.clear();
			summary.since = -1;
			logWindow.minute = -1;
			logWindow.lines = 0;
		},
	};
}

const reads = readTally("reads");

/** Count one outcome of one of this module's readers (`records`, `rows: <why>`, `shadow: same`…). */
export function count(reader: StoreReader, outcome: string, deps: TallyDeps): void {
	reads.count(reader, outcome, deps);
}

/** One line of this module's readers, at most LOG_PER_MINUTE a minute per instance; the rest are counted. */
export function logSampled(line: string, deps: TallyDeps): void {
	reads.logSampled(line, deps);
}

/** What each reader did since the instance started (or since resetStoreReadCounts): `"<reader> records"`, `"<reader> rows: <why>"`, `"<reader> shadow: same"`, `"<reader> split shadow: differs"`… */
export function storeReadCounts(): Record<string, number> {
	return reads.counts();
}

export function resetStoreReadCounts(): void {
	reads.reset();
}

// ─── Is a file's records current ─────────────────────────────────────────────

/** `split`: current but for a split file's information-only note, which only a caller that asked (`{ split: true }`) is told is current. */
export type Currentness = { current: true; recordsAt: string; split?: true } | { current: false; why: string };

/**
 * The address's records are current: its mark says they were written
 * (records_at), nothing is due since, the write left no note, and none of
 * `changedAt` (row change times the reader knows of) is later than records_at.
 * A note covers a skip (a split part, no rows, a reference photo), refused
 * records, records made from another address's rows and a split file written
 * from fewer parts than it has: each reads rows ("noted"). So does a split
 * file's information-only note (mark-note.ts), unless the caller asks with
 * `split`: then it is current, and the answer says `split: true`.
 */
export async function recordsCurrent(
	db: Db,
	file: SourceAddress,
	changedAt: ReadonlyArray<string | null | undefined> = [],
	opts: { split?: boolean } = {},
): Promise<Currentness> {
	const { data, error } = await db
		.from(MARKS)
		.select("records_at, due_at, error")
		.eq("provider", file.provider)
		.eq("provider_file_id", file.fileId)
		.maybeSingle();
	if (error) return { current: false, why: "mark unread" };
	const row = (data ?? null) as { records_at?: string | null; due_at?: string | null; error?: string | null } | null;
	if (!row) return { current: false, why: "no mark" };
	if (row.due_at) return { current: false, why: "due" };
	const at = row.records_at ? Date.parse(row.records_at) : Number.NaN;
	if (!Number.isFinite(at)) return { current: false, why: "never written" };
	const note = markNote(row.error);
	if (note === "blocking" || (note === "information" && !opts.split)) return { current: false, why: "noted" };
	for (const c of changedAt) {
		const t = c ? Date.parse(c) : Number.NaN;
		if (Number.isFinite(t) && t > at) return { current: false, why: "rows changed" };
	}
	return { current: true, recordsAt: String(row.records_at), ...(note === "information" ? { split: true as const } : {}) };
}

// ─── Reading a file's records ────────────────────────────────────────────────

/**
 * The file's records of `kinds` (with its file record), in the store's id
 * order, or why they cannot answer: the asked address does not read the
 * whole file from its start (`part`), the store did not read, the file
 * record is missing (never written, or removed since), or a record is of a
 * shape or rules this reader does not know.
 *
 * `part`: the records are the whole file's, on its own clock, and a split
 * upload's are built from part 1's transcript, cards and links and every
 * part's frames, each frame from the latest part that starts at or before
 * it. Through a later part (an address at an offset) the readers would give
 * part 1's words, cards and links before and after the part's own stretch,
 * at times below 0 or past its end, and the next part's frames past the next
 * start; a later part's own transcript is not in them at all. Through a scope
 * that reaches only some parts, a whole-file answer would be cut short. The
 * gate never hands a reader either (readThrough refuses part ranges, and a
 * later part asked alone always has one), so this only keeps a reader from
 * being used that way.
 */
export async function fileRecordsOf(
	ctx: RecordsContext,
	kinds: readonly RecordKind[],
	opts: { t0?: number; t1?: number; rules?: Partial<Record<RecordKind, string>> } = {},
): Promise<{ file: FileRecord; records: SourceRecord[] } | Fallback> {
	if (ctx.file.ranges || ctx.address.offsetMs !== 0) return new Fallback("part");
	const read = await ctx.store.fileRecords(ctx.file.key, {
		scope: ctx.scope,
		kinds: ["file", ...kinds.filter((k) => k !== "file")],
		...(opts.t0 !== undefined ? { t0: opts.t0 } : {}),
		...(opts.t1 !== undefined ? { t1: opts.t1 } : {}),
	});
	if (read.notSearched?.includes(RECORDS_PASS)) return new Fallback("store");
	if ((read.dropped ?? 0) > 0) return new Fallback("unreached");
	let file: FileRecord | null = null;
	const records: SourceRecord[] = [];
	for (const r of read.items) {
		if (r.shape !== RECORD_SHAPES[r.kind]) return new Fallback("shape");
		const rules = opts.rules?.[r.kind];
		if (rules !== undefined && r.rules !== rules) return new Fallback("rules");
		if (r.kind === "file") file = r;
		else records.push(r);
	}
	if (!file) return new Fallback("no file record");
	return { file, records };
}

// ─── One read ────────────────────────────────────────────────────────────────

/** `split`: the file's mark carries a split file's information-only note (mark-note.ts), known once the mark was read. */
type Outcome<T> = { value: T; key: string; split: boolean } | { why: string; key?: string; loud?: boolean; split?: boolean };

/** Why a switched reader read rows for a split file whose note alone kept it there (SOURCE_STORE_READ_SPLIT off for the reader). */
const SPLIT_HELD = "split";

/** The records' answer, or why the rows answer. `split`: a split file's information-only note lets the records answer. */
async function recordsAnswer<T, R>(plan: StoreRead<T, R>, deps: ReadDeps, opts: { split: boolean }): Promise<Outcome<R>> {
	let key: string | undefined;
	let split = false;
	try {
		const changed = plan.changedAt ? await plan.changedAt() : [];
		// A reader a split file's records cannot answer (details) reads the note as any other: rows, "noted".
		const splitReader = storeSplitReader(plan.reader);
		const first = await recordsCurrent(plan.db, plan.file, changed, { split: splitReader });
		if (!first.current) return { why: first.why };
		split = first.split === true;
		if (split && !opts.split) return { why: SPLIT_HELD, split };
		const scope = await (deps.gate ?? storeGate)(plan.db, plan.userId, { requested: [plan.file] }).catch(() => null);
		if (!scope) return { why: "gate", split };
		let file: ScopeFile | undefined;
		let address: ScopeAddress | undefined;
		for (const f of scope.files.values()) {
			address = f.addresses.find((a) => a.provider === plan.file.provider && a.fileId === plan.file.fileId);
			if (address) {
				file = f;
				break;
			}
		}
		if (!file || !address) return { why: "unreached", split };
		key = file.key;
		if (file.ranges) return { why: "part", key, split };
		const store = deps.store ?? turbopufferStore({ env: deps.env });
		const value = await plan.records({ store, scope, file, address });
		if (isFallback(value)) return { why: value.why, key, loud: value.why === "store", split };
		const again = await recordsCurrent(plan.db, plan.file, [], { split: splitReader });
		if (!again.current || again.recordsAt !== first.recordsAt) return { why: "written meanwhile", key, split };
		return { value, key, split };
	} catch (e) {
		return { why: isStoreUnavailable(e) ? "store" : "error", key, loud: true, split };
	}
}

/**
 * Run `work` once the reply has gone (`after` from src/web/http.ts, or `deps.after`), or
 * now outside a request (a script, a job, a test). A failure of `work` run
 * now, or of `deps.after`, reaches the caller.
 */
export async function afterReply(work: () => Promise<void>, deps: Pick<ReadDeps, "after">): Promise<void> {
	if (deps.after) return deps.after(work);
	let scheduled = false;
	try {
		const { after } = await import("@/src/web/http");
		after(work);
		scheduled = true;
	} catch {
		// Outside a request scope (a script, a job, a test): run it now.
	}
	if (!scheduled) await work();
}

/**
 * The reader's answer: from the file's records when the reader is switched
 * on and they are current, from rows otherwise; with the shadow on, from rows
 * and compared with the records after the reply. A split file kept on rows
 * by its information-only note alone (`rows: split`) is compared after the
 * reply too, as `split shadow`.
 */
export async function readThrough<T, R = T>(plan: StoreRead<T, R>, given: ReadDeps = {}): Promise<T> {
	const deps = { ...defaults, ...given };
	const env = deps.env ?? process.env;
	const on = storeReadOn(plan.reader, env);
	if (on && plan.serves) {
		const got = await recordsAnswer(plan, deps, { split: storeSplitOn(plan.reader, env) });
		if ("value" in got) {
			count(plan.reader, "records", deps);
			return got.value as unknown as T;
		}
		count(plan.reader, `rows: ${got.why}`, deps);
		if (got.loud && got.key) logSampled(`[source-store] read ${plan.reader} ${got.key}: answered from rows (${got.why})`, deps);
		if (got.why !== SPLIT_HELD) return plan.rows();
		// Nothing of the store or the gate was asked yet: the split shadow reads the records once the reply has gone.
		const value = await plan.rows();
		await afterReply(() => shadow(plan, value, deps), deps).catch(() => count(plan.reader, "split shadow: not run", deps));
		return value;
	}
	const value = await plan.rows();
	if (on) count(plan.reader, "rows: the records do not answer this reader yet", deps);
	if (on || storeShadowOn(plan.reader, env)) {
		await afterReply(() => shadow(plan, value, deps), deps).catch(() => count(plan.reader, "shadow: not run", deps));
	}
	return value;
}

/** The records read as a request reads them, a split file's included, and compared with the rows' answer; counted and logged as `split shadow` for a split file. */
async function shadow<T, R>(plan: StoreRead<T, R>, rows: T, deps: ReadDeps): Promise<void> {
	const got = await recordsAnswer(plan, deps, { split: true });
	const which = got.split ? "split shadow" : "shadow";
	if (!("value" in got)) {
		count(plan.reader, `${which}: rows only (${got.why})`, deps);
		if (got.loud && got.key) logSampled(`[source-store] ${which} ${plan.reader} ${got.key}: records not read (${got.why})`, deps);
		return;
	}
	const paths = plan.view ? differingPaths(plan.view.rows(rows), plan.view.records(got.value), PATHS_PER_LINE) : differingPaths(rows, got.value, PATHS_PER_LINE);
	if (!paths.length) {
		count(plan.reader, `${which}: same`, deps);
		return;
	}
	count(plan.reader, `${which}: differs`, deps);
	let score = "";
	if (plan.baseline) {
		try {
			const metrics = compareAnswer(plan.baseline.rows(rows), plan.baseline.records(got.value)).metrics;
			score = Object.entries(metrics)
				.map(([k, v]) => `${k} ${v}`)
				.join(", ");
		} catch {
			score = "";
		}
	}
	logSampled(`[source-store] ${which} ${plan.reader} ${got.key}: the records differ from the rows at ${paths.join(", ")}${score ? ` (${score})` : ""}`, deps);
}

// ─── Where two answers differ ────────────────────────────────────────────────

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * The paths at which two answers differ (`cards[3].label`, `words.length`,
 * `links[0].why`), at most `max`: field names and positions only, never a
 * value, so a line can be logged. A field present on one side only counts.
 */
export function differingPaths(a: unknown, b: unknown, max = PATHS_PER_LINE, path = ""): string[] {
	const out: string[] = [];
	const walk = (x: unknown, y: unknown, at: string): void => {
		if (out.length >= max || Object.is(x, y)) return;
		if (Array.isArray(x) && Array.isArray(y)) {
			if (x.length !== y.length) out.push(`${at || "answer"}.length`);
			for (let i = 0; i < Math.min(x.length, y.length) && out.length < max; i++) walk(x[i], y[i], `${at}[${i}]`);
			return;
		}
		if (isPlain(x) && isPlain(y)) {
			// A field set to undefined is a field left out, as JSON has it.
			const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => x[k] !== undefined || y[k] !== undefined).sort();
			for (const k of keys) {
				if (out.length >= max) return;
				if (x[k] === undefined || y[k] === undefined) out.push(at ? `${at}.${k}` : k);
				else walk(x[k], y[k], at ? `${at}.${k}` : k);
			}
			return;
		}
		out.push(at || "answer");
	};
	walk(a, b, path);
	return out;
}
