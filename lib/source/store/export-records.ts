/**
 * The export of existing rows to records.
 *
 * Every file indexed or transcribed before the dual write was on has rows and
 * no records. The export writes them one file at a time through the records
 * writer itself (lib/source/store/write.ts writeFileRecords: the same read,
 * build, put and stale removal the passes and the sweep run), at a pace the
 * operator sets, and keeps a ledger per file and pass on the file's mark
 * (source_record_marks.exported_at, export_ok, export_ledger): the rows each
 * pass saved next to the records built from them and the records the store
 * holds after the write. A stopped export reads the marks back and goes on
 * from the files it has not balanced.
 *
 * Why direct writes and not marks for the sweep: the sweep writes at most 20
 * files a cron run and takes due marks soonest first, so marking a thousand
 * files would queue them ahead of the passes' own retries for a day, at a
 * pace nobody chose; a direct write runs when and as fast as the operator
 * says, stops when told, and its answer comes back at once for the ledger.
 *
 * The pure parts (selection, ledger, estimate) are tested
 * (test/source-records-export.test.ts); the reads take a database client
 * whose requests have a deadline, and never touch information_schema.
 * Server only (the service role), no Node module.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isEntityVisionProvider } from "@/lib/source/vision/entity-refs";
import { countVectorRows } from "./bundle-files";
import { storeFileKey } from "./look";
import { PERSON_NAMESPACE } from "./people";
import { type FileRecord, RECORD_KINDS, type RecordKind, type RecordRefusal, REFUSALS_KEPT, refusalLine } from "./records";
import { turbopufferStore } from "./store/tpuf";
import type { SourceStore } from "./store/types";
import type { StoreFetch } from "./turbopuffer";
import { previewFileRecords, RECORD_MARKS, type RecordAddress, type RecordsWrite, writeFileRecords } from "./write";

type Env = Record<string, string | undefined>;
type Db = Pick<SupabaseClient, "from" | "rpc">;
type Row = Record<string, unknown>;

const PAGE = 1000;
/** The most rows a listing reads from one table: past it the export refuses to guess. */
export const LIST_MAX_ROWS = 200_000;

const addressKeyOf = (a: RecordAddress) => `${a.provider}\u0000${a.fileId}`;
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);

// ─── Trial numbers (Stage 4 row 4.6, the 20-video trial) ─────────────────────

/** Bytes of records JSON an hour of video makes (the trial: 25.2 MB over 4.31 h). */
export const RECORD_JSON_BYTES_PER_HOUR = 5.85e6;
/** Bytes of JSON a record (the trial: 1,026). */
export const RECORD_JSON_BYTES = 1026;
/** What the store bills of a write: about half the JSON's size. */
export const BILLED_SHARE = 0.5;
/** $ a GB written, $ a GB-month kept (plan Track D, D0). */
export const STORE_WRITE_PER_GB = 2;
export const STORE_KEEP_PER_GB_MONTH = 0.33;
/**
 * Requests one file costs the database, about: the writer's (its mark, the
 * canonical id and aliases, 3 one-row reads, the transcript, 11 tables a page
 * or more each, the mark settled: ~20) and the ledger's (13 counted requests,
 * the bundle's state, the ledger: 15). Each is one index scan on the address.
 */
export const DB_REQUESTS_PER_FILE = 35;
/** When a file's length is not known (a transcript without an index row): the trial's mean length. */
export const ASSUMED_FILE_SECONDS = 776;

// ─── Selection ───────────────────────────────────────────────────────────────

export interface IndexRow {
	provider: string;
	provider_file_id: string;
	user_id?: string | null;
	duration_sec?: number | null;
}

export interface TranscriptRow {
	provider: string;
	provider_file_id: string;
}

export interface ExportMark {
	provider: string;
	provider_file_id: string;
	exported_at: string | null;
	export_ok: boolean | null;
}

export interface ExportFile extends RecordAddress {
	/** Where it was found: an index row (with or without a transcript) or a transcript alone. */
	from: "index" | "transcript" | "named";
	seconds: number | null;
}

export interface Selection {
	files: ExportFile[];
	counts: {
		/** Addresses with an index row. */
		indexed: number;
		/** Addresses with a transcript and no index row. */
		transcriptOnly: number;
		/** Transcript rows whose file id has an index row under another provider: that address's write reads them. */
		covered: number;
		/** Avatar and object reference photos: never records. */
		entities: number;
		/** Exported before and balanced (left out unless --redo). */
		done: number;
		/** Exported before and not balanced (the only ones with --retry). */
		unbalanced: number;
		/** Transcript-only files left out by --user: their rows name no owner. */
		unowned: number;
		/** Picked before the limit. */
		eligible: number;
	};
	/** Known seconds of the picked files, and how many have no known length. */
	seconds: number;
	unknownLength: number;
}

export interface SelectOptions {
	user?: string | null;
	/** Addresses named on the command line: only these, listed or not. */
	files?: readonly RecordAddress[];
	redo?: boolean;
	retry?: boolean;
	limit?: number | null;
}

/**
 * The files an export writes, in a stable order (provider, then file id).
 * Pure. One address a file: an index row and a transcript row of the same
 * address are one file, and a transcript whose file id has an index row
 * under another provider is left to that address (the writer reads a file's
 * transcript by its file id, whatever the provider), so one export makes no
 * second canonical id for it.
 */
export function selectExportFiles(index: readonly IndexRow[], transcripts: readonly TranscriptRow[], marks: readonly ExportMark[], opts: SelectOptions = {}): Selection {
	const counts: Selection["counts"] = { indexed: 0, transcriptOnly: 0, covered: 0, entities: 0, done: 0, unbalanced: 0, unowned: 0, eligible: 0 };
	const byAddress = new Map<string, ExportFile>();
	const indexedIds = new Set<string>();
	const user = opts.user?.trim() || null;
	for (const r of index) {
		const a = { provider: String(r.provider ?? "").trim(), fileId: String(r.provider_file_id ?? "").trim() };
		if (!a.provider || !a.fileId) continue;
		if (isEntityVisionProvider(a.provider)) {
			counts.entities += 1;
			continue;
		}
		indexedIds.add(a.fileId);
		if (user && String(r.user_id ?? "") !== user) continue;
		const seconds = Number(r.duration_sec);
		if (!byAddress.has(addressKeyOf(a))) {
			counts.indexed += 1;
			byAddress.set(addressKeyOf(a), { ...a, from: "index", seconds: Number.isFinite(seconds) && seconds > 0 ? seconds : null });
		}
	}
	for (const r of transcripts) {
		const a = { provider: String(r.provider ?? "").trim(), fileId: String(r.provider_file_id ?? "").trim() };
		if (!a.provider || !a.fileId || byAddress.has(addressKeyOf(a))) continue;
		if (isEntityVisionProvider(a.provider)) {
			counts.entities += 1;
			continue;
		}
		if (indexedIds.has(a.fileId)) {
			counts.covered += 1;
			continue;
		}
		if (user) {
			counts.unowned += 1;
			continue;
		}
		counts.transcriptOnly += 1;
		byAddress.set(addressKeyOf(a), { ...a, from: "transcript", seconds: null });
	}
	// Files named on the command line are written whatever their marks say.
	const named = !!opts.files?.length;
	let candidates = [...byAddress.values()];
	if (named) {
		const seen = new Set<string>();
		candidates = (opts.files ?? [])
			.filter((a) => !seen.has(addressKeyOf(a)) && !!seen.add(addressKeyOf(a)))
			.map((a) => byAddress.get(addressKeyOf(a)) ?? { provider: a.provider, fileId: a.fileId, from: "named" as const, seconds: null });
	}
	const markOf = new Map(marks.map((m) => [addressKeyOf({ provider: m.provider, fileId: m.provider_file_id }), m]));
	const picked: ExportFile[] = [];
	const order = (a: ExportFile, b: ExportFile) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : a.fileId < b.fileId ? -1 : a.fileId > b.fileId ? 1 : 0);
	for (const f of named ? candidates : candidates.sort(order)) {
		const m = markOf.get(addressKeyOf(f));
		const exported = !!m?.exported_at;
		const balanced = exported && m?.export_ok === true;
		if (balanced) counts.done += 1;
		if (exported && !balanced) counts.unbalanced += 1;
		if (!named && (opts.retry ? !(exported && !balanced) : balanced && !opts.redo)) continue;
		picked.push(f);
	}
	counts.eligible = picked.length;
	const files = opts.limit ? picked.slice(0, opts.limit) : picked;
	return {
		files,
		counts,
		seconds: files.reduce((s, f) => s + (f.seconds ?? 0), 0),
		unknownLength: files.filter((f) => f.seconds === null).length,
	};
}

// ─── Estimate ────────────────────────────────────────────────────────────────

export interface ExportEstimate {
	files: number;
	hours: number;
	/** Minutes at the pace (files a minute). */
	minutes: number;
	records: number;
	jsonBytes: number;
	billedBytes: number;
	/** $ to write, and $ a month to keep, the records. */
	writeDollars: number;
	keepDollarsPerMonth: number;
	/** Database requests, and their rate at the pace. */
	dbRequests: number;
	dbRequestsPerSecond: number;
}

/** What an export of these files costs, from the trial's numbers. A file of unknown length counts as ASSUMED_FILE_SECONDS. Pure. */
export function estimateExport(sel: Pick<Selection, "files" | "seconds" | "unknownLength">, pace: number): ExportEstimate {
	const seconds = sel.seconds + sel.unknownLength * ASSUMED_FILE_SECONDS;
	const hours = seconds / 3600;
	const jsonBytes = hours * RECORD_JSON_BYTES_PER_HOUR;
	const billedBytes = jsonBytes * BILLED_SHARE;
	const files = sel.files.length;
	return {
		files,
		hours,
		minutes: pace > 0 ? files / pace : Number.POSITIVE_INFINITY,
		records: Math.round(jsonBytes / RECORD_JSON_BYTES),
		jsonBytes,
		billedBytes,
		writeDollars: (billedBytes / 1e9) * STORE_WRITE_PER_GB,
		keepDollarsPerMonth: (billedBytes / 1e9) * STORE_KEEP_PER_GB_MONTH,
		dbRequests: files * DB_REQUESTS_PER_FILE,
		dbRequestsPerSecond: (pace * DB_REQUESTS_PER_FILE) / 60,
	};
}

// ─── The ledger ──────────────────────────────────────────────────────────────

/** A ledger's passes: the tables each saves (counted per file) and the record kinds made from them. */
export const LEDGER_PASSES = {
	file: { tables: ["source_vision_index", "source_card_builds"], kinds: ["file"] },
	transcript: { tables: ["external_media_transcripts"], kinds: ["segment"] },
	index: {
		tables: ["source_moments", "source_text_regions", "source_object_tags", "source_entity_tags", "source_face_embeddings", "source_appearance_embeddings"],
		kinds: ["frame", "chapter"],
	},
	people: { tables: ["source_speakers", "store:face-people", "store:appearance-people"], kinds: ["person"] },
	cards: { tables: ["source_cards", "source_card_signposts"], kinds: ["card", "signpost"] },
	links: { tables: ["clip_links"], kinds: ["link"] },
	ideas: { tables: [], kinds: ["idea"] },
} as const satisfies Record<string, { tables: readonly string[]; kinds: readonly RecordKind[] }>;

export type LedgerPassName = keyof typeof LEDGER_PASSES;
export const LEDGER_PASS_NAMES = Object.keys(LEDGER_PASSES) as LedgerPassName[];

/** Rows a file holds, by table (and `store:` for the people the store holds). */
export type RowCounts = Partial<Record<string, number>>;

export interface PassLedger {
	/** Rows the pass saved for the file; null where they are not rows of their own (clip ideas live in one JSON column). */
	rows: number | null;
	/** Records of the pass's kinds the writer built from them, and the store holds after the write. */
	built: number;
	held: number;
}

export interface ExportLedger {
	at: string;
	address: RecordAddress;
	canonicalId: string | null;
	outcome: RecordsWrite["outcome"];
	/**
	 * The writer's own numbers: records built, written (changed), removed,
	 * refused; and the first refused records (at most REFUSALS_KEPT) by kind,
	 * record id and problem names, never their text.
	 */
	write: { records: number; written: number; removed: number; refused: number; refusals?: RecordRefusal[]; error?: string };
	passes: Record<LedgerPassName, PassLedger>;
	/** Every record the rows made is in the store and none was refused (or nothing was to be written). */
	ok: boolean;
	problems: string[];
	/** Not failures: what a reader of the ledger may want to look at. */
	notes: string[];
	ms: number;
	/** The file's bundle after the write, when bundles are written (SOURCE_BUNDLE_WRITE). */
	bundle?: { at: string | null; error: string | null };
}

/**
 * One file's ledger, from the rows it holds, the writer's answer, the
 * records the store holds after it by kind, and the file record (whose
 * `counts` are what the writer built). Pure.
 *
 * Rows and records are not one to one (a frame is a still the index, the
 * captions, the faces and the tags share; a segment is words; a card build
 * folds repeats), so a file balances when every record the rows made is in
 * the store (built = held for every kind), none was refused, and the write
 * did not fail. A pass whose rows made no record is noted, not failed.
 */
export function ledgerOf(input: {
	address: RecordAddress;
	rows: RowCounts;
	write: RecordsWrite;
	held: Partial<Record<RecordKind, number>>;
	file: Pick<FileRecord, "counts"> | null;
	at: string;
	ms: number;
}): ExportLedger {
	const { write, held, file, rows } = input;
	const refusals = (write.refusals ?? []).slice(0, REFUSALS_KEPT);
	const problems: string[] = [];
	const notes: string[] = [];
	const built: Partial<Record<RecordKind, number>> = { ...(file?.counts ?? {}) };
	if (file) built.file = 1;
	const passes = {} as Record<LedgerPassName, PassLedger>;
	for (const name of LEDGER_PASS_NAMES) {
		const pass = LEDGER_PASSES[name];
		const tables: readonly string[] = pass.tables;
		const kinds: readonly RecordKind[] = pass.kinds;
		const sum = (of: Partial<Record<string, number>>, keys: readonly string[]) => keys.reduce((s, k) => s + (of[k] ?? 0), 0);
		passes[name] = { rows: tables.length ? sum(rows, tables) : null, built: sum(built, kinds), held: sum(held, kinds) };
	}
	if (write.outcome === "failed") problems.push(`the write failed: ${write.error ?? "no reason given"}`);
	if (write.outcome === "written") {
		if (!file) problems.push("the store holds no file record after the write");
		if (write.refused > 0) {
			problems.push(`${write.refused} record(s) refused by the shape rules${refusals.length ? `: ${refusals.map(refusalLine).join("; ")}` : ""}`);
		}
		for (const kind of RECORD_KINDS) {
			const b = built[kind] ?? 0;
			const h = held[kind] ?? 0;
			if (b !== h) problems.push(`${kind}: ${b} built, ${h} held`);
		}
		const total = RECORD_KINDS.reduce((s, k) => s + (built[k] ?? 0), 0);
		if (file && total !== write.records) problems.push(`the file record counts ${total} records; the writer built ${write.records}`);
		for (const name of LEDGER_PASS_NAMES) {
			const p = passes[name];
			if (p.rows && !p.held && name !== "file") notes.push(`${name}: ${p.rows} row(s) made no record`);
		}
	} else if (write.outcome === "skipped") notes.push("skipped by the writer (a reference photo, a part of a split file, or no address of the file holds rows)");
	return {
		at: input.at,
		address: input.address,
		canonicalId: write.canonicalId ?? null,
		outcome: write.outcome,
		write: {
			records: write.records,
			written: write.written,
			removed: write.removed,
			refused: write.refused,
			...(refusals.length ? { refusals } : {}),
			...(write.error ? { error: write.error } : {}),
		},
		passes,
		ok: problems.length === 0,
		problems,
		notes,
		ms: input.ms,
	};
}

// ─── Reads ───────────────────────────────────────────────────────────────────

/** Every row of a listing, a page at a time by `id` (the table's primary key), at most LIST_MAX_ROWS. */
async function pagedById<T>(db: Db, table: string, columns: string, where: Record<string, string> = {}): Promise<T[]> {
	const out: T[] = [];
	for (let after = ""; ; ) {
		let q = db.from(table).select(columns).match(where);
		if (after) q = q.gt("id", after);
		const { data, error } = await q.order("id", { ascending: true }).limit(PAGE);
		if (error) throw new Error(`${table}: ${error.message}`);
		const rows = (Array.isArray(data) ? data : []) as unknown as Array<T & { id: string }>;
		out.push(...rows);
		if (out.length > LIST_MAX_ROWS) throw new Error(`${table}: more than ${LIST_MAX_ROWS} rows listed`);
		if (rows.length < PAGE) return out;
		after = String(rows[rows.length - 1].id);
	}
}

/** The index rows (small columns only), one user's or everyone's. */
export function listIndexRows(db: Db, opts: { user?: string | null } = {}): Promise<IndexRow[]> {
	return pagedById<IndexRow>(db, "source_vision_index", "id, provider, provider_file_id, user_id, duration_sec", opts.user ? { user_id: opts.user } : {});
}

/** The finished transcripts' addresses (never their words). */
export function listTranscriptRows(db: Db): Promise<TranscriptRow[]> {
	return pagedById<TranscriptRow>(db, "external_media_transcripts", "id, provider, provider_file_id", { transcript_status: "done" });
}

/** The marks an export has written its ledger to. */
export async function listExportMarks(db: Db): Promise<ExportMark[]> {
	const out: ExportMark[] = [];
	for (let from = 0; ; from += PAGE) {
		const { data, error } = await db
			.from(RECORD_MARKS)
			.select("provider, provider_file_id, exported_at, export_ok")
			.not("exported_at", "is", null)
			.order("provider", { ascending: true })
			.order("provider_file_id", { ascending: true })
			.range(from, from + PAGE - 1);
		if (error) throw new Error(`${RECORD_MARKS}: ${error.message}`);
		const rows = (Array.isArray(data) ? data : []) as unknown as ExportMark[];
		out.push(...rows);
		if (out.length > LIST_MAX_ROWS) throw new Error(`${RECORD_MARKS}: more than ${LIST_MAX_ROWS} rows listed`);
		if (rows.length < PAGE) return out;
	}
}

async function headCount(db: Db, table: string, match: Record<string, string>): Promise<number> {
	const { count, error } = await db.from(table).select("*", { count: "exact", head: true }).match(match);
	if (error) throw new Error(`${table}: ${error.message}`);
	return count ?? 0;
}

/** How many rows each pass saved for an address: one counted request a table (an index scan on the address), and the store's people. */
export async function countFileRows(db: Db, address: RecordAddress, io: { env?: Env; fetch?: StoreFetch } = {}): Promise<RowCounts> {
	const where = { provider: address.provider, provider_file_id: address.fileId };
	const tables = [...new Set(LEDGER_PASS_NAMES.flatMap((n) => LEDGER_PASSES[n].tables as readonly string[]))].filter((t) => !t.startsWith("store:"));
	const out: RowCounts = {};
	for (const table of tables) {
		if (table === "external_media_transcripts") out[table] = await headCount(db, table, { provider_file_id: address.fileId });
		else if (table === "clip_links")
			out[table] = await headCount(db, table, { a_provider: address.provider, a_file_id: address.fileId, b_provider: address.provider, b_file_id: address.fileId });
		else out[table] = await headCount(db, table, where);
	}
	const key = await storeFileKey(address.provider, address.fileId);
	out["store:face-people"] = await countVectorRows(PERSON_NAMESPACE.face, key, io);
	out["store:appearance-people"] = await countVectorRows(PERSON_NAMESPACE.appearance, key, io);
	return out;
}

/** The records the store holds of a file, by kind, and its file record. */
export async function heldRecords(store: SourceStore, canonicalId: string): Promise<{ held: Partial<Record<RecordKind, number>>; file: FileRecord | null }> {
	const held: Partial<Record<RecordKind, number>> = {};
	for (const kind of RECORD_KINDS) {
		const n = (await store.existingIds(canonicalId, kind)).size;
		if (n) held[kind] = n;
	}
	const read = await store.fileRecords(canonicalId, { kinds: ["file"], internal: true });
	const file = (read.items.find((r) => r.kind === "file") as FileRecord | undefined) ?? null;
	return { held, file };
}

// ─── One file ────────────────────────────────────────────────────────────────

export interface ExportFileOptions {
	env?: Env;
	fetch?: StoreFetch;
	store?: SourceStore;
	now?: () => number;
	/** Read the bundle's state back from the mark (bundles are written by the writer's hook when SOURCE_BUNDLE_WRITE is on). */
	bundles?: boolean;
}

/**
 * Export one address: count its rows, write its records through the records
 * writer, read back what the store holds, and keep the ledger on its mark.
 * Throws only when the ledger itself cannot be kept; a failed write is a
 * ledger that does not balance.
 */
export async function exportFile(db: Db, address: RecordAddress, opts: ExportFileOptions = {}): Promise<ExportLedger> {
	const now = opts.now ?? Date.now;
	const started = now();
	const io = { env: opts.env, fetch: opts.fetch };
	let rows: RowCounts = {};
	let countError: string | null = null;
	try {
		rows = await countFileRows(db, address, io);
	} catch (e) {
		countError = reason(e);
	}
	const store = opts.store ?? turbopufferStore(io);
	const write = await writeFileRecords(db, address, { env: opts.env, fetch: opts.fetch, store, now });
	let held: Partial<Record<RecordKind, number>> = {};
	let file: FileRecord | null = null;
	let readError: string | null = null;
	if (write.outcome === "written" && write.canonicalId) {
		try {
			({ held, file } = await heldRecords(store, write.canonicalId));
		} catch (e) {
			readError = reason(e);
		}
	}
	const ledger = ledgerOf({ address, rows, write, held, file, at: new Date(now()).toISOString(), ms: now() - started });
	if (countError) ledger.notes.push(`rows not counted: ${countError}`);
	if (readError) {
		ledger.problems.push(`the store's records were not read back: ${readError}`);
		ledger.ok = false;
	}
	if (opts.bundles) {
		const { data } = await db.from(RECORD_MARKS).select("bundle_at, bundle_error").eq("provider", address.provider).eq("provider_file_id", address.fileId).maybeSingle();
		const m = (data ?? null) as Row | null;
		ledger.bundle = { at: typeof m?.bundle_at === "string" ? m.bundle_at : null, error: typeof m?.bundle_error === "string" ? m.bundle_error : null };
	}
	const { error } = await db
		.from(RECORD_MARKS)
		.upsert(
			{ provider: address.provider, provider_file_id: address.fileId, exported_at: ledger.at, export_ok: ledger.ok, export_ledger: ledger },
			{ onConflict: "provider,provider_file_id" },
		);
	if (error) throw new Error(`${RECORD_MARKS}: the ledger of ${address.provider} ${address.fileId} was not kept: ${error.message}`);
	return ledger;
}

/**
 * What a dry run prints for one file (scripts/export-source-records.ts
 * --dry-run): its rows counted, then the records a write would build now
 * (previewFileRecords) and the first refused ones by kind, record id and
 * problem names, never their text. Writes nothing: the counts, the identity
 * read, the rows and the store's people are reads, and no write, removal,
 * bundle, mark or ledger follows. A failed read is a line, not a throw.
 */
export async function dryRunFile(db: Db, file: ExportFile, io: { env?: Env; fetch?: StoreFetch } = {}): Promise<string[]> {
	const address: RecordAddress = { provider: file.provider, fileId: file.fileId };
	const head = `${file.provider} ${file.fileId} (${file.from}${file.seconds ? `, ${Math.round(file.seconds)} s` : ""})`;
	const out: string[] = [];
	try {
		const rows = await countFileRows(db, address, io);
		const shown = Object.entries(rows)
			.filter(([, n]) => n)
			.map(([t, n]) => `${t.replace(/^source_/, "")} ${n}`)
			.join(", ");
		out.push(`  ${head}: ${shown || "no rows"}`);
	} catch (e) {
		out.push(`  ${head}: rows not counted: ${reason(e)}`);
	}
	try {
		const p = await previewFileRecords(db, address, io);
		if (p.outcome === "skipped") {
			out.push(`    records: none built (${p.note ?? "skipped"})`);
		} else {
			const split = p.parts ? `; a split file, from ${p.parts} part(s)` : "";
			const unnamed = p.canonicalId ? "" : "; no address names the file yet (a write would name it)";
			out.push(`    records: ${p.records + p.refused} built, ${p.refused} refused by the shape rules${split}${unnamed}`);
			for (const r of p.refusals) out.push(`      refused ${refusalLine(r)}`);
			if (p.refused > p.refusals.length) out.push(`      and ${p.refused - p.refusals.length} more refused`);
		}
	} catch (e) {
		out.push(`    records not built: ${reason(e)}`);
	}
	return out;
}
