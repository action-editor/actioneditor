/**
 * lib/source/store/write.ts — a file's records follow its rows.
 *
 * With SOURCE_STORE_WRITE on, a pass that saved a file's rows marks the file
 * due (`source_record_marks`), and once the reply has gone the file's records
 * are built again whole from its current rows by the pure builders
 * (./records), checked, and written to the text namespace. The store writes
 * only rows whose content changed (each row's digest), so a pass is billed for
 * the kinds it changed; a record the rows no longer make is removed by
 * comparing `existingIds` with what was built. An address that holds no rows
 * at all changes nothing: records go only when the file's last address is
 * forgotten (`forgetAddressRecords`, plan F3). Records are keyed by the
 * file's canonical id (lib/source/identity.ts), never by an address.
 *
 * The rows are written first and stay the source of truth. A store or
 * database failure here never fails a save: it is one "[source-store]" line,
 * and the file stays due with its reason until the next pass a person starts
 * on it writes its records again. Nothing retries in the background (owner's
 * decision, 2026-12-15): `sweepRecordMarks` is called by no route or pass, and
 * is kept for a script that rewrites marked files.
 *
 * A split upload (C7: part files joined to part 1's file at their starts)
 * is written whole from every part's rows (./split-records.ts), whichever
 * part's pass asked: one write settles every part's due mark, so the parts
 * never take turns rewriting the file, and a part another write covered is
 * skipped. Each mark's note says what the readers may trust
 * (./mark-note.ts): a split file written from every part, nothing refused, and
 * the mark's own address read at its start is information only; anything
 * more keeps that address's readers on rows. Once the store holds the
 * records, `afterRecordsWritten` runs (an extension point, empty here) and,
 * with SOURCE_CARD_VECTORS on too, the cards whose text changed are queued for
 * meaning vectors (./card-vectors.ts).
 *
 * Callers go through ./records-hooks.ts, which loads this module only while
 * the flag is on. Server only (the service role's database client), though
 * nothing here needs Node: a client chunk that reaches the hooks reaches
 * this as a lazy chunk.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { addressKey, aliasesOf, canonicalOfMany, removeAlias, type SourceAlias } from "@/lib/source/identity";
import { isEntityVisionProvider } from "@/lib/source/vision/entity-refs";
import { fanOutTo } from "./fan-out";
import { holdersFor, holdersOfFile } from "./holder-copy";
import { splitWrittenNote } from "./mark-note";
import { readPeople, readSpeakers } from "./people";
import {
	type AppearanceIn,
	buildFileRecords,
	type CardBuildIn,
	type CardIn,
	type CardSignpostIn,
	checkRecords,
	type ClusterIn,
	type EntityTagIn,
	type FaceIn,
	type FileBuildOptions,
	type FileRows,
	type LinkIn,
	type MomentIn,
	ms,
	type ObjectTagIn,
	RECORD_KINDS,
	type RecordRefusal,
	recordFile,
	recordRefusals,
	refusalLine,
	type SourceRecord,
	type TextRegionIn,
	type TranscriptIn,
	type TurnIn,
	type VisionIndexIn,
	type VoiceIn,
} from "./records";
import { type SplitPart, splitFileRecords } from "./split-records";
import { turbopufferStore } from "./store/tpuf";
import type { SourceStore } from "./store/types";
import type { StoreFetch } from "./turbopuffer";

type Env = Record<string, string | undefined>;
type Db = Pick<SupabaseClient, "from" | "rpc">;
type Row = Record<string, unknown>;
export type RecordAddress = { provider: string; fileId: string };

/** One row per address whose records are due. */
export const RECORD_MARKS = "source_record_marks";
/** Rows read at a time: PostgREST answers 1,000 at most. */
const PAGE = 1000;
/** A table's rows for one file past which the file is not written (a ten-hour file at a still every 2 s is well under). */
export const MAX_TABLE_ROWS = 200_000;
/** Tables read at once for one file. */
const READ_AT_ONCE = 4;
/** Marks written in one request. */
const MARKS_PER_WRITE = 500;
/** The sweep leaves a pass's own write this long before writing the file itself. */
export const MARK_GRACE_MS = 2 * 60_000;
/** Failed writes after which the sweep stops trying a file, until its next pass marks it again. */
export const MARK_MAX_ATTEMPTS = 12;
/** How long the writes a request started after its reply may run before what is left goes to the sweep. */
export const AFTER_REPLY_BUDGET_MS = 120_000;

/** The wait before the sweep tries a file again after its nth failed write: 10 minutes, doubling, at most 6 hours. */
export function retryDelayMs(attempts: number): number {
	return Math.min(6 * 3_600_000, 10 * 60_000 * 2 ** Math.max(0, attempts - 1));
}


export interface RecordWriteOptions {
	/** Where records go: the plan's turbopuffer namespaces unless a caller (a test) names another store. */
	store?: SourceStore;
	env?: Env;
	fetch?: StoreFetch;
	/** The clock the marks are written by. */
	now?: () => number;
}

export interface RecordsWrite {
	address: RecordAddress;
	/** written: the records match the rows. skipped: nothing is written for this address. failed: see `error`; the file stays due. */
	outcome: "written" | "skipped" | "failed";
	canonicalId?: string;
	/** Records built from the rows (refused ones left out). */
	records: number;
	/** Rows the store wrote: the records that changed. */
	written: number;
	/** Records the rows no longer make, removed. */
	removed: number;
	/** Records the shape rules refused, left out of the write. */
	refused: number;
	/** The first refused records (REFUSALS_KEPT): kind, problems by name, record id; never their text. */
	refusals?: RecordRefusal[];
	/** A split file: the parts (addresses at their starts, part 1 included) whose rows went in. */
	parts?: number;
	error?: string;
}

/**
 * How one caller runs a series of writes (the drain after a reply, a sweep).
 * Read only for a split file, whose one write covers every part's mark.
 */
export interface WriteRun {
	/** Skip a part whose mark is no longer due: another write covered it. Set only where the address was marked. */
	onlyIfDue?: boolean;
	/** Canonical ids whose write failed in this run: their other parts wait for the sweep. */
	failed?: Set<string>;
}

/** What a records write wrote, for afterRecordsWritten. */
export interface WrittenFile {
	canonicalId: string;
	/**
	 * The whole-file address whose rows made the records (sourceOf); for a
	 * split file, part 1's (null when no address names part 1).
	 */
	source: RecordAddress | null;
	/** The address whose mark asked for the write. */
	address: RecordAddress;
	/** A split file's later parts whose rows went in, at their starts; empty for a whole file. */
	parts: Array<RecordAddress & { offsetMs: number }>;
}

/** What afterRecordsWritten may use: the writer's own database client and store settings. */
export interface WrittenIo {
	db: Db;
	env?: Env;
	fetch?: StoreFetch;
	now?: () => number;
}

/**
 * The extension point after a records write: writeFileRecords calls it once
 * the store holds `records` (the file's whole set, refused ones left out),
 * whether or not any of them changed, before the marks settle. It does
 * nothing here; a caller that keeps something beside the records (the
 * bundle files, lib/source/store/bundle-files.ts) is called from it. A
 * throw is logged and never fails the write.
 */
export async function afterRecordsWritten(file: WrittenFile, records: readonly SourceRecord[], io?: WrittenIo): Promise<void> {
	// The bundle files (off unless SOURCE_BUNDLE_WRITE): the copy in storage we own.
	const { afterRecordsWritten: writeBundle } = await import("./bundle-files");
	await writeBundle(file, records, io);
}

const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);
const shown = (a: RecordAddress) => `${a.provider} ${a.fileId}`;
const isRow = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const positive = (v: unknown): number | undefined => {
	const n = Number(v);
	return v !== null && v !== "" && Number.isFinite(n) && n > 0 ? n : undefined;
};

function uniqueAddresses(files: readonly RecordAddress[]): RecordAddress[] {
	const out = new Map<string, RecordAddress>();
	for (const f of files) {
		const fileId = typeof f?.fileId === "string" ? f.fileId.trim() : "";
		const provider = typeof f?.provider === "string" ? f.provider.trim() : "";
		if (provider && fileId) out.set(addressKey({ provider, fileId }), { provider, fileId });
	}
	return [...out.values()];
}

/** At most `n` of the calls given to it run at once. */
function limiter(n: number) {
	let active = 0;
	const waiting: Array<() => void> = [];
	return async <T>(run: () => Promise<T>): Promise<T> => {
		if (active >= n) await new Promise<void>((go) => waiting.push(go));
		active += 1;
		try {
			return await run();
		} finally {
			active -= 1;
			waiting.shift()?.();
		}
	};
}

// ─── Reading a file's rows ───────────────────────────────────────────────────

const INDEX_COLUMNS = "status, labels, duration_sec, indexed_at, moments_status, moments_model, speakers_status, speakers_model";
const BUILD_COLUMNS = "transcript_stamp, vision_stamp, cards, labelled_at, built_at";
const TRANSCRIPT_COLUMNS = "provider, transcript_json, clip_analysis_json, clip_analysis_status, clip_analysis_updated_at";
const LINK_COLUMNS =
	"id, a_provider, a_file_id, a_t0_ms, a_t1_ms, a_title, a_text, b_provider, b_file_id, b_t0_ms, b_t1_ms, b_title, b_text, kind, strength, why, origin, owner_id, basis";

/** The tables read page by page for one address: the columns the builders read (never a vector) and a stable order. */
export const FILE_TABLES = {
	turns: { table: "source_speaker_turns", columns: "id, voice, start_sec, end_sec", order: ["start_sec", "id"] },
	moments: {
		table: "source_moments",
		columns: "id, t_sec, t_end_sec, model, kind, caption, setting, action, mood, camera, structured, still_url",
		order: ["t_sec", "id"],
	},
	textRegions: {
		table: "source_text_regions",
		columns: "id, t_sec, t_end_sec, box, score, frame_width, frame_height, text, text_score, source",
		order: ["t_sec", "id"],
	},
	objectTags: { table: "source_object_tags", columns: "id, t_sec, label, score, box", order: ["t_sec", "id"] },
	entityTags: { table: "source_entity_tags", columns: "id, t_sec, kind, label, score, box, source", order: ["t_sec", "id"] },
	faces: { table: "source_face_embeddings", columns: "id, t_sec, box, model, speaker", order: ["t_sec", "id"] },
	appearance: { table: "source_appearance_embeddings", columns: "id, t_sec, box, model", order: ["t_sec", "id"] },
	voices: { table: "source_speakers", columns: "voice, seconds, votes, clips, model", order: ["voice"] },
	cards: { table: "source_cards", columns: "id, kind, t0_ms, t1_ms, speaker, label, text, summary, role, labelled", order: ["t0_ms", "id"] },
	signposts: { table: "source_card_signposts", columns: "card_id, kind, key, label", order: ["card_id", "kind", "key"] },
} as const;

/** Every row of a table matching `where`, a page at a time. */
async function pages(db: Db, table: string, columns: string, where: Record<string, string>, order: readonly string[]): Promise<Row[]> {
	const out: Row[] = [];
	for (let from = 0; ; from += PAGE) {
		if (from >= MAX_TABLE_ROWS) throw new Error(`${table}: more than ${MAX_TABLE_ROWS} rows for one file`);
		let q = db.from(table).select(columns).match(where);
		for (const column of order) q = q.order(column, { ascending: true });
		const { data, error } = await q.range(from, from + PAGE - 1);
		if (error) throw new Error(`${table}: ${error.message}`);
		const rows = (Array.isArray(data) ? data : []) as unknown as Row[];
		out.push(...rows);
		if (rows.length < PAGE) return out;
	}
}

async function one(db: Db, table: string, columns: string, address: RecordAddress): Promise<Row | null> {
	const { data, error } = await db
		.from(table)
		.select(columns)
		.match({ provider: address.provider, provider_file_id: address.fileId })
		.maybeSingle();
	if (error) throw new Error(`${table}: ${error.message}`);
	return isRow(data) ? data : null;
}

const hasWords = (t: Row | null) => !!t && Array.isArray(t.words) && t.words.length > 0;

/**
 * The address's transcript, found as the cards find a file's words
 * (lib/cards/store.ts loadFileWords): its own row first, then another
 * provider's row for the same file id. Its clip ideas are its own row's only.
 */
async function transcriptOf(db: Db, address: RecordAddress): Promise<{ transcript: Row | null; own: Row | null }> {
	const { data, error } = await db.from("external_media_transcripts").select(TRANSCRIPT_COLUMNS).eq("provider_file_id", address.fileId).limit(8);
	if (error) throw new Error(`external_media_transcripts: ${error.message}`);
	const rows = (Array.isArray(data) ? data : []) as unknown as Row[];
	const own = rows.find((r) => r.provider === address.provider) ?? null;
	const ordered = own ? [own, ...rows.filter((r) => r !== own)] : rows;
	const bodies = ordered.map((r) => (isRow(r.transcript_json) ? r.transcript_json : null));
	const transcript = bodies.find(hasWords) ?? (own && isRow(own.transcript_json) ? own.transcript_json : null);
	return { transcript, own };
}

interface FileRowsRead {
	rows: FileRows;
	opts: Omit<FileBuildOptions, "voicesWithVector">;
	/** False when the address holds nothing a record is made from. */
	any: boolean;
	indexed: boolean;
}

/**
 * What one read takes: everything (a whole file, or part 1 of a split one),
 * or only what a later part of a split file adds (its index, vision rows,
 * voices and turns). A later part's transcript, cards, links and ideas, if
 * it has any, are in its own seconds and are not read: part 1's are the
 * whole file's (./split-records.ts).
 */
export type FileRowsScope = "all" | "part";

/** Everything the builders read for one address, from Postgres. */
export async function readFileRows(db: Db, address: RecordAddress, scope: FileRowsScope = "all"): Promise<FileRowsRead> {
	const at = limiter(READ_AT_ONCE);
	const where = { provider: address.provider, provider_file_id: address.fileId };
	const paged = (t: { table: string; columns: string; order: readonly string[] }) => at(() => pages(db, t.table, t.columns, where, t.order));
	const T = FILE_TABLES;
	const whole = scope === "all";
	const none = async (): Promise<Row[]> => [];
	const [index, found, build, turns, moments, textRegions, objectTags, entityTags, faces, appearance, voices, cards, signposts, links] = await Promise.all([
		at(() => one(db, "source_vision_index", INDEX_COLUMNS, address)),
		whole ? at(() => transcriptOf(db, address)) : Promise.resolve({ transcript: null, own: null }),
		whole ? at(() => one(db, "source_card_builds", BUILD_COLUMNS, address)) : Promise.resolve(null),
		paged(T.turns),
		paged(T.moments),
		paged(T.textRegions),
		paged(T.objectTags),
		paged(T.entityTags),
		paged(T.faces),
		paged(T.appearance),
		paged(T.voices),
		whole ? paged(T.cards) : none(),
		whole ? paged(T.signposts) : none(),
		// A link record has both ends in this file (records/cards.ts linksFromRows); one to another file is not read.
		whole
			? at(() =>
					pages(
						db,
						"clip_links",
						LINK_COLUMNS,
						{ a_provider: address.provider, a_file_id: address.fileId, b_provider: address.provider, b_file_id: address.fileId },
						["id"],
					),
				)
			: none(),
	]);
	const { transcript, own } = found;
	const ideas = own?.clip_analysis_json;
	const vision = { moments, textRegions, objectTags, entityTags, faces, appearance };
	const any =
		!!index ||
		!!transcript ||
		!!build ||
		(ideas !== null && ideas !== undefined) ||
		[turns, voices, cards, signposts, links, ...Object.values(vision)].some((list) => list.length > 0);
	const durationSec = positive(index?.duration_sec) ?? positive(transcript?.duration_sec);
	const rows: FileRows = {
		facts: {
			index: index as VisionIndexIn | null,
			transcript: transcript as (TranscriptIn & { duration_sec?: number | null }) | null,
			cardBuild: build as CardBuildIn | null,
			ideas: own ? { status: text(own.clip_analysis_status), updated_at: text(own.clip_analysis_updated_at) } : null,
		},
		transcript: transcript as TranscriptIn | null,
		turns: turns as unknown as TurnIn[],
		vision: {
			moments: moments as unknown as MomentIn[],
			textRegions: textRegions as unknown as TextRegionIn[],
			objectTags: objectTags as unknown as ObjectTagIn[],
			entityTags: entityTags as unknown as EntityTagIn[],
			faces: faces as unknown as FaceIn[],
			appearance: appearance as unknown as AppearanceIn[],
		},
		people: { voices: voices as unknown as VoiceIn[] },
		...(build || cards.length
			? {
					cards: {
						cards: cards as unknown as CardIn[],
						signposts: signposts as unknown as CardSignpostIn[],
						build: build as CardBuildIn | null,
					},
				}
			: {}),
		links: links as unknown as LinkIn[],
		ideas,
	};
	return {
		rows,
		opts: {
			address,
			...(durationSec !== undefined ? { durationMs: ms(durationSec) } : {}),
			momentsModel: text(index?.moments_model),
			speakersModel: text(index?.speakers_model),
		},
		any,
		indexed: !!index,
	};
}

/**
 * What the store's address-keyed namespaces hold that person records are
 * made from: the face and look people (lib/source/store/people.ts putPeople)
 * and which voices have a face vector. Sent while the breaker holds reads:
 * they are part of a write.
 */
async function storedPeople(address: RecordAddress, opts: RecordWriteOptions) {
	const io = { env: opts.env, fetch: opts.fetch, failFast: false };
	const [face, look, voices] = await Promise.all([readPeople("face", address, io), readPeople("appearance", address, io), readSpeakers(address, io)]);
	const people: { facePeople: ClusterIn[]; appearancePeople: ClusterIn[] } = { facePeople: face, appearancePeople: look };
	return { ...people, voicesWithVector: new Set(voices.map((v) => v.voice)) };
}

// ─── Marks ───────────────────────────────────────────────────────────────────

/** These addresses' records are due: a pass saved rows the records do not have yet. Throws when the database refuses. */
export async function markRecordsDue(db: Db, files: readonly RecordAddress[], opts: { now?: () => number } = {}): Promise<void> {
	const addresses = uniqueAddresses(files);
	const at = (opts.now ?? Date.now)();
	const iso = new Date(at).toISOString();
	const next = new Date(at + MARK_GRACE_MS).toISOString();
	for (let i = 0; i < addresses.length; i += MARKS_PER_WRITE) {
		const rows = addresses.slice(i, i + MARKS_PER_WRITE).map((a) => ({
			provider: a.provider,
			provider_file_id: a.fileId,
			due_at: iso,
			next_try_at: next,
			attempts: 0,
			updated_at: iso,
		}));
		const { error } = await db.from(RECORD_MARKS).upsert(rows, { onConflict: "provider,provider_file_id" });
		if (error) throw new Error(`${RECORD_MARKS}: ${error.message}`);
	}
}

async function readMark(db: Db, address: RecordAddress): Promise<{ due: string | null; attempts: number }> {
	const { data, error } = await db
		.from(RECORD_MARKS)
		.select("due_at, attempts")
		.eq("provider", address.provider)
		.eq("provider_file_id", address.fileId)
		.maybeSingle();
	if (error) throw new Error(`${RECORD_MARKS}: ${error.message}`);
	const row = (data ?? null) as Row | null;
	return { due: text(row?.due_at), attempts: Number(row?.attempts) || 0 };
}

/**
 * Change the mark only if it is still due from `due` (the value the write
 * started from), so a pass that saved during the write leaves the file due.
 * With no mark at all, one is made with `patch`.
 */
async function settleMark(db: Db, address: RecordAddress, due: string | null, patch: Row): Promise<void> {
	let q = db.from(RECORD_MARKS).update(patch).eq("provider", address.provider).eq("provider_file_id", address.fileId);
	q = due === null ? q.is("due_at", null) : q.eq("due_at", due);
	const { data, error } = await q.select("provider");
	if (error) throw new Error(`${RECORD_MARKS}: ${error.message}`);
	if ((Array.isArray(data) && data.length > 0) || due !== null) return;
	const { error: insertError } = await db
		.from(RECORD_MARKS)
		.upsert({ provider: address.provider, provider_file_id: address.fileId, ...patch }, { onConflict: "provider,provider_file_id", ignoreDuplicates: true });
	if (insertError) throw new Error(`${RECORD_MARKS}: ${insertError.message}`);
}

async function deleteMarks(db: Db, files: readonly RecordAddress[]): Promise<void> {
	for (const a of uniqueAddresses(files)) {
		const { error } = await db.from(RECORD_MARKS).delete().eq("provider", a.provider).eq("provider_file_id", a.fileId);
		if (error) throw new Error(`${RECORD_MARKS}: ${error.message}`);
	}
}

/** File ids named in one read of marks. */
const MARK_IDS_PER_READ = 100;

/** These addresses' marks that are due, with the due value and attempts each write settles them from. */
async function dueMarksOf(db: Db, files: readonly RecordAddress[]): Promise<Array<{ address: RecordAddress; due: string; attempts: number }>> {
	const wanted = new Map(uniqueAddresses(files).map((a) => [addressKey(a), a]));
	const ids = [...new Set([...wanted.values()].map((a) => a.fileId))];
	const out: Array<{ address: RecordAddress; due: string; attempts: number }> = [];
	for (let i = 0; i < ids.length; i += MARK_IDS_PER_READ) {
		const { data, error } = await db
			.from(RECORD_MARKS)
			.select("provider, provider_file_id, due_at, attempts")
			.in("provider_file_id", ids.slice(i, i + MARK_IDS_PER_READ))
			.not("due_at", "is", null);
		if (error) throw new Error(`${RECORD_MARKS}: ${error.message}`);
		for (const row of (data ?? []) as Row[]) {
			const address = wanted.get(addressKey({ provider: String(row.provider), fileId: String(row.provider_file_id) }));
			const due = text(row.due_at);
			if (address && due) out.push({ address, due, attempts: Number(row.attempts) || 0 });
		}
	}
	return out;
}

// ─── Writing one file ────────────────────────────────────────────────────────

/** Whether an address holds rows its file's records are made from: an index, a transcript or a card build of its own. */
async function holdsRows(db: Db, address: RecordAddress): Promise<boolean> {
	for (const table of ["source_vision_index", "external_media_transcripts", "source_card_builds"]) {
		const { data, error } = await db.from(table).select("provider").match({ provider: address.provider, provider_file_id: address.fileId }).limit(1);
		if (error) throw new Error(`${table}: ${error.message}`);
		if (Array.isArray(data) && data.length) return true;
	}
	return false;
}

/**
 * The address whose rows make a whole file's records. A file has one
 * address unless identity joined others to it (SOURCE_IDENTITY_WRITE: both
 * ends of a move for a moment, a copy or an import of the same bytes), and
 * their rows are not merged: the records are made from the oldest whole-file
 * address that holds rows, whichever address's pass asked, so two addresses
 * never take turns rewriting them and a move's old end, whose rows went to
 * the new one, is passed over. The asking address when none holds rows (its
 * read is then empty, and an empty read keeps the records: see syncRecords).
 * A split file's parts are read together instead (splitSources).
 */
async function sourceOf(db: Db, aliases: readonly SourceAlias[], address: RecordAddress): Promise<RecordAddress> {
	const whole = aliases.filter((a) => a.offsetMs === 0);
	if (whole.length <= 1) return address;
	for (const a of whole) if (await holdsRows(db, a)) return { provider: a.provider, fileId: a.fileId };
	return address;
}

/** One start of a split file and the address read there. */
interface SplitSource {
	address: RecordAddress;
	offsetMs: number;
	/** Its place among the file's starts, from 0 (part 1). */
	ordinal: number;
	/** The account the address belongs to, when identity knows it. */
	userId: string | null;
}

/**
 * A split file's addresses to read, one per start: the start's only address,
 * or, where two name one start (a part and a copy of it), the oldest that
 * holds rows, as sourceOf picks among whole addresses. Places count from part
 * 1's start, 0, whether or not an address names it.
 */
async function splitSources(db: Db, aliases: readonly SourceAlias[]): Promise<SplitSource[]> {
	const starts = [...new Set([0, ...aliases.map((a) => a.offsetMs)])].sort((a, b) => a - b);
	const out: SplitSource[] = [];
	for (const [ordinal, offsetMs] of starts.entries()) {
		const group = aliases.filter((a) => a.offsetMs === offsetMs);
		if (!group.length) continue;
		let pick = group[0];
		if (group.length > 1) {
			for (const a of group) {
				if (await holdsRows(db, a)) {
					pick = a;
					break;
				}
			}
		}
		out.push({ address: { provider: pick.provider, fileId: pick.fileId }, offsetMs, ordinal, userId: pick.userId });
	}
	return out;
}

interface Built {
	records: SourceRecord[];
	refused: number;
	/** The first refused records, by kind, problem names and record id. */
	refusals: RecordRefusal[];
	note: string | null;
	/** No address read holds any row at all. */
	empty: boolean;
}

/** A mark's note is cut to this many characters. */
const NOTE_MAX = 500;

/** The note a write keeps on its mark for the records it refused: how many, then the first few by kind, record id and problem names. */
export function refusalNote(refused: number, refusals: readonly RecordRefusal[]): string {
	return `${refused} record(s) refused by the shape rules: ${refusals.map(refusalLine).join("; ")}`.slice(0, NOTE_MAX);
}

/** The records the shape rules let through, and a note naming the first refused by kind, record id and rule (never their text). */
function refusingBad(records: SourceRecord[], from: RecordAddress): Built {
	const check = checkRecords(records);
	if (check.ok) return { records, refused: 0, refusals: [], note: null, empty: false };
	const bad = new Set(check.problems.map((p) => p.id));
	const refusals = recordRefusals(check);
	const note = refusalNote(bad.size, refusals);
	console.warn(`[source-store] records of ${shown(from)}: ${note}`);
	return { records: records.filter((r) => !bad.has(r.id)), refused: bad.size, refusals, note, empty: false };
}

/** The records an address's current rows make under `canonicalId`, refused ones left out. `empty`: the address holds no rows at all. */
async function buildAddressRecords(db: Db, source: RecordAddress, canonicalId: string, opts: RecordWriteOptions): Promise<Built> {
	const read = await readFileRows(db, source);
	if (!read.any) return { records: [], refused: 0, refusals: [], note: null, empty: true };
	const people = read.indexed ? await storedPeople(source, opts) : null;
	const rows: FileRows = people
		? { ...read.rows, people: { ...read.rows.people, facePeople: people.facePeople, appearancePeople: people.appearancePeople } }
		: read.rows;
	const file = await recordFile(canonicalId);
	const records = buildFileRecords(file, rows, { ...read.opts, ...(people ? { voicesWithVector: people.voicesWithVector } : {}) });
	return refusingBad(records, source);
}

/**
 * A split file's records from every start's rows (./split-records.ts), one
 * address read at a time: part 1 whole, each later part's vision rows, voices,
 * turns and people. Parts that hold nothing are left out, and with them their
 * stretch: the part before answers its overlap again.
 */
async function buildSplitRecords(db: Db, sources: readonly SplitSource[], canonicalId: string, opts: RecordWriteOptions): Promise<Built & { parts: number }> {
	const parts: SplitPart[] = [];
	for (const src of sources) {
		const read = await readFileRows(db, src.address, src.offsetMs === 0 ? "all" : "part");
		if (!read.any) continue;
		const people = read.indexed ? await storedPeople(src.address, opts) : null;
		const rows: FileRows = people
			? { ...read.rows, people: { ...read.rows.people, facePeople: people.facePeople, appearancePeople: people.appearancePeople } }
			: read.rows;
		const own = read.opts.durationMs;
		parts.push({
			offsetMs: src.offsetMs,
			ordinal: src.ordinal,
			rows,
			opts: {
				...read.opts,
				// Where the part's own footage ends on the whole file (part 1: the file's running time).
				...(own !== undefined ? { durationMs: own + src.offsetMs } : {}),
				...(people ? { voicesWithVector: people.voicesWithVector } : {}),
			},
		});
	}
	if (!parts.length) return { records: [], refused: 0, refusals: [], note: null, empty: true, parts: 0 };
	const file = await recordFile(canonicalId);
	const head = sources.find((s) => s.offsetMs === 0)?.address ?? sources[0].address;
	return { ...refusingBad(splitFileRecords(file, parts), head), parts: parts.length };
}

/**
 * Make the store hold exactly `built` under `canonicalId`: the changed
 * records written, the ones the rows no longer make removed. An empty build
 * (no address holds any row) changes nothing (null): the records go when the
 * file's last address is forgotten (forgetAddressRecords), never because one
 * read found nothing, and a joined file's records stay while another address
 * names the same bytes (F3). Throws when the store refuses.
 *
 * Stale reads. existingIds reads strongly (tpuf.ts), so every record a write
 * that returned before it put is listed, and one this write made is never
 * removed. What a read cannot settle is two writers of one file at once: an
 * older writer's build that lands after a newer one puts the older records
 * back and removes what only the newer made, and its mark settles only if no
 * pass marked the file since, so the newer pass's mark keeps the file due
 * until the next write puts it right; if both writes started from one mark,
 * the next pass does. A removal by filter (deleteFileRecords) finds its ids
 * on a snapshot and misses a record written while it ran (turbopuffer's
 * guarantees, Read Committed): while an address names the file, its next
 * write removes it; once none does, scripts/source-store-orphans.ts finds it.
 */
async function syncRecords(
	store: SourceStore,
	built: Built,
	canonicalId: string,
): Promise<{ records: number; written: number; removed: number; refused: number; refusals: RecordRefusal[]; note: string | null } | null> {
	if (built.empty) return null;
	const written = built.records.length ? (await store.putRecords(built.records)).written : 0;
	const made = new Set(built.records.map((r) => r.id));
	// One kind at a time: a namespace runs 16 queries at once, shared by every writer.
	const stale: string[] = [];
	for (const kind of RECORD_KINDS) for (const id of await store.existingIds(canonicalId, kind)) if (!made.has(id)) stale.push(id);
	if (stale.length) await store.deleteRecords(canonicalId, stale);
	return { records: built.records.length, written, removed: stale.length, refused: built.refused, refusals: built.refusals, note: built.note };
}

/** `syncRecords`' answer when no account holds the file: nothing was written, and nothing is wrong. */
const NOT_HELD = "no account holds the file in the store; its records are written when someone indexes it or makes it searchable";

/**
 * `syncRecords` once for every account that holds the file (./holder-copy.ts):
 * the person this write is done for holds it from now on. Each holder's
 * namespaces end up with exactly the built records. Answers the counts of the
 * first holder (the rows are the same for all), with every holder's writes
 * and removals added up; null as `syncRecords` does, or when nobody holds it.
 */
async function syncForHolders(
	db: Db,
	store: SourceStore,
	built: Built,
	canonicalId: string,
	opts: RecordWriteOptions,
): Promise<{ records: number; written: number; removed: number; refused: number; refusals: RecordRefusal[]; note: string | null } | null> {
	if (built.empty) return null;
	const keys = await holdersFor(db, canonicalId, { env: opts.env, fetch: opts.fetch });
	if (!keys.length) return { records: 0, written: 0, removed: 0, refused: built.refused, refusals: built.refusals, note: NOT_HELD };
	let out = null as Awaited<ReturnType<typeof syncRecords>>;
	await fanOutTo(keys, async () => {
		const done = await syncRecords(store, built, canonicalId);
		if (!done) return;
		out = out ? { ...out, written: out.written + done.written, removed: out.removed + done.removed } : done;
	});
	return out;
}

/**
 * After the store holds the records: the extension point, the marks settled,
 * then (SOURCE_CARD_VECTORS) the card meaning vectors, kept on the mark of the
 * address whose rows made the records. Throws only as `settle` does.
 */
async function afterWrite(
	db: Db,
	wrote: { file: WrittenFile; records: readonly SourceRecord[]; owner: string | null },
	opts: RecordWriteOptions,
	settle: () => Promise<void>,
): Promise<void> {
	const { file, records } = wrote;
	try {
		await afterRecordsWritten(file, records, { db, env: opts.env, fetch: opts.fetch, now: opts.now });
	} catch (e) {
		console.warn(`[source-store] records of ${shown(file.address)}: after the write: ${reason(e)}`);
	}
	await settle();
	// Card meaning vectors are not queued here: a person's own machine makes them from a button (./card-vectors-own.ts).
}

/**
 * Build one file's records from its current rows and make the store hold
 * exactly those under the file's canonical id: the changed ones written, the
 * ones the rows no longer make removed. A split file is built from all its
 * parts' rows whichever part asked, and the write settles every part's mark
 * that was due when it began. Never throws; a failure is logged once and the
 * marks keep the file due with its reason.
 */
export async function writeFileRecords(db: Db, address: RecordAddress, opts: RecordWriteOptions = {}, run: WriteRun = {}): Promise<RecordsWrite> {
	const clock = opts.now ?? Date.now;
	const store = opts.store ?? turbopufferStore({ env: opts.env, fetch: opts.fetch });
	const out: RecordsWrite = { address, outcome: "written", records: 0, written: 0, removed: 0, refused: 0 };
	let due: string | null = null;
	let attempts = 0;
	/** A split file's other marks this write covers: due when it began. */
	let others: Array<{ address: RecordAddress; due: string; attempts: number }> = [];
	let canonicalId: string | null = null;
	try {
		({ due, attempts } = await readMark(db, address));
		let note: string | null = null;
		/** The note each mark settled here keeps: `note`, or a split file's, which names whose rows were read at the mark's start when they were not its own. */
		let noteOf = (_mark: RecordAddress): string | null => note;
		let wrote: { file: WrittenFile; records: SourceRecord[]; owner: string | null } | null = null;
		const skip = (why: string) => {
			out.outcome = "skipped";
			note = `skipped: ${why}`;
		};
		if (isEntityVisionProvider(address.provider)) {
			// A reference photo (avatar, object) is matched against, never searched as a file.
			skip("an avatar or object reference photo has no records");
		} else {
			const ref = (await canonicalOfMany(db, [address], { create: true })).get(addressKey(address));
			if (!ref) throw new Error("no canonical id came back for the address");
			canonicalId = ref.canonicalId;
			out.canonicalId = ref.canonicalId;
			const aliases = await aliasesOf(db, ref.canonicalId);
			if (!aliases.some((a) => a.offsetMs > 0)) {
				const source = await sourceOf(db, aliases, address);
				const built = await buildAddressRecords(db, source, ref.canonicalId, opts);
				const done = await syncForHolders(db, store, built, ref.canonicalId, opts);
				if (!done) {
					skip("no address of the file holds rows; whatever records it has are kept until its last address is forgotten");
				} else {
					Object.assign(out, { records: done.records, written: done.written, removed: done.removed, refused: done.refused, ...(done.refusals.length ? { refusals: done.refusals } : {}) });
					const from = addressKey(source) !== addressKey(address) ? `made from the rows of ${shown(source)}, the file's first address with rows` : null;
					note = [from, done.note].filter(Boolean).join("; ") || null;
					const owner = aliases.find((a) => addressKey(a) === addressKey(source))?.userId ?? null;
					wrote = { file: { canonicalId: ref.canonicalId, source, address, parts: [] }, records: built.records, owner };
				}
			} else {
				// A split file (C7): one write from every part's rows covers every part's mark.
				if (run.onlyIfDue && due === null) {
					// Another write of the file covered this part's mark since it was queued.
					return { ...out, outcome: "skipped" };
				}
				if (run.failed?.has(ref.canonicalId)) {
					// The file's write failed earlier in this run; the marks keep it due for the sweep.
					return { ...out, outcome: "skipped" };
				}
				const sources = await splitSources(db, aliases);
				// The other parts' marks, read before the rows: a pass that saves after this read leaves its part due.
				others = await dueMarksOf(
					db,
					aliases.filter((a) => addressKey(a) !== addressKey(address)),
				);
				const built = await buildSplitRecords(db, sources, ref.canonicalId, opts);
				const done = await syncForHolders(db, store, built, ref.canonicalId, opts);
				if (!done) {
					skip("no part of the split file holds rows; whatever records it has are kept until its last address is forgotten");
				} else {
					Object.assign(out, {
						records: done.records,
						written: done.written,
						removed: done.removed,
						refused: done.refused,
						...(done.refusals.length ? { refusals: done.refusals } : {}),
						parts: built.parts,
					});
					const written = splitWrittenNote(built.parts, sources.length);
					// Two addresses at one start (a part and a copy of it, a move's two ends): the one not read says whose rows were.
					const readAt = new Map(sources.map((src) => [src.offsetMs, src.address] as const));
					const startOf = new Map(aliases.map((a) => [addressKey(a), a.offsetMs] as const));
					noteOf = (mark) => {
						const read = readAt.get(startOf.get(addressKey(mark)) ?? Number.NaN);
						const from = read && addressKey(read) !== addressKey(mark) ? `made from the rows of ${shown(read)}, the address read at its start` : null;
						return [written, from, done.note].filter(Boolean).join("; ");
					};
					const head = sources.find((src) => src.offsetMs === 0) ?? null;
					const parts = sources.filter((src) => src.offsetMs > 0).map((src) => ({ ...src.address, offsetMs: src.offsetMs }));
					wrote = { file: { canonicalId: ref.canonicalId, source: head?.address ?? null, address, parts }, records: built.records, owner: head?.userId ?? null };
				}
			}
		}
		const iso = new Date(clock()).toISOString();
		const settle = async () => {
			await settleMark(db, address, due, { due_at: null, next_try_at: null, records_at: due ?? iso, error: noteOf(address), attempts: 0, updated_at: iso });
			for (const other of others) {
				await settleMark(db, other.address, other.due, { due_at: null, next_try_at: null, records_at: other.due, error: noteOf(other.address), attempts: 0, updated_at: iso });
			}
		};
		if (wrote) await afterWrite(db, wrote, opts, settle);
		else await settle();
		return out;
	} catch (e) {
		const why = reason(e);
		const tries = attempts + 1;
		console.warn(`[source-store] records of ${shown(address)} not written (try ${tries}); the file stays due for the sweep: ${why}`);
		if (canonicalId) run.failed?.add(canonicalId);
		const now = clock();
		const iso = new Date(now).toISOString();
		const failing = [{ address, due, attempts }, ...others];
		for (const mark of failing) {
			await settleMark(db, mark.address, mark.due, {
				due_at: mark.due ?? iso,
				error: why,
				attempts: mark.attempts + 1,
				next_try_at: new Date(now + retryDelayMs(mark.attempts + 1)).toISOString(),
				updated_at: iso,
			}).catch((err) => {
				console.warn(`[source-store] records of ${shown(mark.address)}: the mark was not kept either: ${reason(err)}`);
			});
		}
		return { ...out, outcome: "failed", error: why };
	}
}

/** What previewFileRecords found: the records a write of the address would build now. Nothing was written. */
export interface RecordsPreview {
	address: RecordAddress;
	/** built: the records were built and checked. skipped: a write would write nothing for this address (`note` says why). */
	outcome: "built" | "skipped";
	/** The file's canonical id; null when no address names it yet (the records were built under a stand-in id, so their ids' file key differs from a write's; their checks do not). */
	canonicalId: string | null;
	/** Records the shape rules let through. */
	records: number;
	refused: number;
	/** The first refused records (REFUSALS_KEPT), by kind, problem names and record id; never their text. */
	refusals: RecordRefusal[];
	/** A split file: the parts whose rows went in. */
	parts?: number;
	note?: string;
}

/** The id a preview builds under when no address names the file yet. */
const PREVIEW_CANONICAL = "00000000-0000-4000-8000-000000000000";

/**
 * What writeFileRecords would build for an address now, and nothing written:
 * the same identity read (canonicalOfMany with create false, so an address
 * nobody named stays unnamed), the same source address or split parts, the
 * same rows, builders and shape rules. No store write or removal, no bundle,
 * no mark, no meaning vectors. The store is only read, for the people a
 * vision index left there, as a write reads them. Throws when a read fails.
 */
export async function previewFileRecords(db: Db, address: RecordAddress, opts: Pick<RecordWriteOptions, "env" | "fetch"> = {}): Promise<RecordsPreview> {
	const out: RecordsPreview = { address, outcome: "built", canonicalId: null, records: 0, refused: 0, refusals: [] };
	if (isEntityVisionProvider(address.provider)) return { ...out, outcome: "skipped", note: "an avatar or object reference photo has no records" };
	const ref = (await canonicalOfMany(db, [address], { create: false })).get(addressKey(address));
	const canonicalId = ref?.canonicalId ?? PREVIEW_CANONICAL;
	const aliases = ref ? await aliasesOf(db, ref.canonicalId) : [];
	const split = aliases.some((a) => a.offsetMs > 0);
	const built: Built & { parts?: number } = split
		? await buildSplitRecords(db, await splitSources(db, aliases), canonicalId, opts)
		: await buildAddressRecords(db, await sourceOf(db, aliases, address), canonicalId, opts);
	const named = { ...out, canonicalId: ref?.canonicalId ?? null };
	if (built.empty) return { ...named, outcome: "skipped", note: split ? "no part of the split file holds rows" : "no address of the file holds rows" };
	return {
		...named,
		records: built.records.length,
		refused: built.refused,
		refusals: built.refusals,
		...(built.parts !== undefined ? { parts: built.parts } : {}),
	};
}

// ─── After a pass ────────────────────────────────────────────────────────────

interface Queued {
	db: Db;
	address: RecordAddress;
	opts: RecordWriteOptions;
	/** The pass marked the address due: a split part another write covered can be skipped. */
	marked: boolean;
}

/** Files waiting for their write in this process, by address: a file named twice before its write starts is written once. */
const queue = new Map<string, Queued>();
let draining: Promise<void> | null = null;

/** Write the queued files one at a time, until none is left or the budget is spent (the rest stay due for the sweep). */
async function drain(): Promise<void> {
	const started = Date.now();
	const failed = new Set<string>();
	for (;;) {
		const next = queue.entries().next();
		if (next.done) {
			// Reset with the empty check, in one turn: a file queued after it starts a new drain.
			draining = null;
			return;
		}
		if (Date.now() - started > AFTER_REPLY_BUDGET_MS) {
			console.warn(`[source-store] ${queue.size} file(s) left to the sweep: the writes after this reply ran out of time`);
			queue.clear();
			draining = null;
			return;
		}
		const [key, item] = next.value;
		queue.delete(key);
		try {
			await writeFileRecords(item.db, item.address, item.opts, { onlyIfDue: item.marked, failed });
		} catch (e) {
			console.warn(`[source-store] records of ${shown(item.address)}: ${reason(e)}`);
		}
	}
}

function enqueue(db: Db, addresses: readonly RecordAddress[], opts: RecordWriteOptions, marked: boolean): Promise<void> {
	for (const address of addresses) {
		const key = addressKey(address);
		queue.set(key, { db, address, opts, marked: marked && (queue.get(key)?.marked ?? true) });
	}
	if (!draining) draining = drain();
	return draining;
}

/**
 * Run `work` once the reply has gone (`after` in src/web/http.ts, which keeps the
 * function alive for it up to the route's maxDuration). Outside a request (a
 * script, a test) it runs now and is awaited. A promise left running without
 * either would be dropped when the function is frozen.
 */
async function afterReply(work: () => Promise<void>): Promise<void> {
	let scheduled = false;
	try {
		const { after } = await import("@/src/web/http");
		after(work);
		scheduled = true;
	} catch {
		// `after` was called outside a request scope.
	}
	if (!scheduled) await work();
}

/**
 * A pass saved these files' rows: mark them due (awaited, so a write that is
 * lost is found by the sweep), then write their records once the reply has
 * gone. Never throws.
 */
export async function afterPass(db: Db, files: readonly RecordAddress[], pass: string, opts: RecordWriteOptions = {}): Promise<void> {
	// A reference photo (avatar, object) has no records.
	const addresses = uniqueAddresses(files).filter((a) => !isEntityVisionProvider(a.provider));
	if (!addresses.length) return;
	let marked = true;
	try {
		await markRecordsDue(db, addresses, opts);
	} catch (e) {
		marked = false;
		console.warn(`[source-store] ${pass}: ${addresses.length} file(s) not marked for their records (${reason(e)}); written now without a mark`);
	}
	await afterReply(() => enqueue(db, addresses, opts, marked));
}

// ─── The sweep ───────────────────────────────────────────────────────────────

export interface SweepResult {
	/** Files written or tried. */
	files: number;
	written: number;
	skipped: number;
	failed: number;
	/** Due files read this run and left for the next (the budget ran out). */
	left: number;
	errors: string[];
}

/**
 * Write the files whose records are due and whose time has come: a pass's
 * write that was lost or failed, oldest first, until `maxFiles` or the budget.
 * Idempotent (each write makes the store hold what the rows make, and an
 * unchanged record costs no bytes) and resumable (a file leaves the list only
 * when its write finished), so it also carries an export of files written
 * before the flag: mark them due and this writes them, a few each run.
 */
export async function sweepRecordMarks(
	db: Db,
	opts: RecordWriteOptions & { budgetMs: number; maxFiles: number },
): Promise<SweepResult> {
	const clock = opts.now ?? Date.now;
	const started = clock();
	const out: SweepResult = { files: 0, written: 0, skipped: 0, failed: 0, left: 0, errors: [] };
	const { data, error } = await db
		.from(RECORD_MARKS)
		.select("provider, provider_file_id")
		.not("due_at", "is", null)
		.lte("next_try_at", new Date(started).toISOString())
		.lt("attempts", MARK_MAX_ATTEMPTS)
		.order("next_try_at", { ascending: true })
		.limit(Math.max(1, Math.floor(opts.maxFiles)));
	if (error) return { ...out, errors: [`${RECORD_MARKS}: ${error.message}`] };
	const due = (Array.isArray(data) ? data : []) as unknown as Row[];
	// Each mark the sweep reads was due: a split part another write in this run covered is skipped.
	const run: WriteRun = { onlyIfDue: true, failed: new Set() };
	for (const row of due) {
		if (clock() - started >= opts.budgetMs) break;
		const address = { provider: String(row.provider), fileId: String(row.provider_file_id) };
		const result = await writeFileRecords(db, address, opts, run);
		out.files += 1;
		if (result.outcome === "written") out.written += 1;
		else if (result.outcome === "skipped") out.skipped += 1;
		else {
			out.failed += 1;
			if (out.errors.length < 5) out.errors.push(`${shown(address)}: ${result.error ?? "failed"}`);
		}
	}
	out.left = due.length - out.files;
	return out;
}

// ─── Deletes and moves ───────────────────────────────────────────────────────

/**
 * The file's identity row goes once no address names it (plan F3), after its
 * records. One an address names again in the meantime is kept (23503), and
 * that address makes the file's records again.
 */
async function dropFile(db: Db, canonicalId: string, opts: RecordWriteOptions): Promise<void> {
	const { error } = await db.from("source_files").delete().eq("canonical_id", canonicalId);
	if (!error) return;
	if (error.code === "23503") {
		await afterPass(db, await aliasesOf(db, canonicalId), "an address joined during a delete", opts);
		return;
	}
	console.warn(`[source-store] the identity row of ${canonicalId} was left after its records went: ${error.message}`);
}

/**
 * These addresses hold nothing now (deleted where they lived, or moved away
 * to an address of another file), and each stops naming its file. Where it
 * was the last address, the file's records go first, while the address still
 * names the file so a failure can be tried again (F3), then the address, then
 * the identity row. Where others are left the records stay; if they were made
 * from this one's rows, they are made again from the next address that holds
 * rows, and kept as they are when none does. A split file is written again
 * from its other parts, so what only this address gave goes. Their marks go.
 * Throws when the store or the database refuses, so a delete's rows stay for
 * a later run.
 */
export async function forgetAddressRecords(db: Db, files: readonly RecordAddress[], opts: RecordWriteOptions = {}): Promise<void> {
	const addresses = uniqueAddresses(files);
	if (!addresses.length) return;
	const refs = await canonicalOfMany(db, addresses, { create: false });
	const store = opts.store ?? turbopufferStore({ env: opts.env, fetch: opts.fetch });
	for (const address of addresses) {
		const ref = refs.get(addressKey(address));
		if (!ref) continue;
		const aliases = await aliasesOf(db, ref.canonicalId);
		const others = aliases.filter((a) => addressKey(a) !== addressKey(address));
		if (!others.length) {
			// Every account that holds the file loses its copy; the holds go with the file's identity row (dropFile).
			await fanOutTo(await holdersOfFile(db, ref.canonicalId), () => store.deleteFileRecords(ref.canonicalId));
			// The file's bundle goes with its records. Only while bundle writing is on: with it off no
			// bundle is being written and a delete would only add a storage listing to every forget.
			// Turning the flag off after bundles were written leaves them for the orphan check.
			const bundles = await import("./bundle-files");
			if (bundles.sourceBundleWriteOn(opts.env ?? process.env)) await bundles.deleteFileBundle(ref.canonicalId, { env: opts.env });
			const gone = await removeAlias(db, address);
			// An address joined between the two: it makes the file's records again.
			if (gone && gone.aliasesLeft > 0) await afterPass(db, await aliasesOf(db, ref.canonicalId), "an address joined during a delete", opts);
			else await dropFile(db, ref.canonicalId, opts);
			continue;
		}
		if (aliases.some((a) => a.offsetMs > 0)) {
			// A split file is made from every part's rows: written again without this address, what only it gave goes.
			await removeAlias(db, address);
			const next = [...others].sort((a, b) => a.offsetMs - b.offsetMs)[0];
			await afterPass(db, [next], "a part of the file went", opts);
			continue;
		}
		const source = await sourceOf(db, aliases, address);
		await removeAlias(db, address);
		if (addressKey(source) === addressKey(address)) {
			await afterPass(
				db,
				others.filter((a) => a.offsetMs === 0),
				"the file's first address went",
				opts,
			);
		}
	}
	await deleteMarks(db, addresses);
}

/**
 * A file id deleted where it lives (lib/source/store/forget.ts forgetFile):
 * its addresses under the providers the caller deleted it from, or, when it
 * names none, every provider whose address of it has a mark (records were
 * written or are due). Throws, as forgetAddressRecords does.
 */
export async function forgetFileIdRecords(
	db: Db,
	file: { fileId: string; providers?: readonly string[] },
	opts: RecordWriteOptions = {},
): Promise<void> {
	if (!file.fileId) return;
	const providers = file.providers ? [...file.providers] : await markedProviders(db, file.fileId);
	await forgetAddressRecords(
		db,
		providers.map((provider) => ({ provider, fileId: file.fileId })),
		opts,
	);
}

/** The providers whose address of this file id has a mark. */
async function markedProviders(db: Db, fileId: string): Promise<string[]> {
	const { data, error } = await db.from(RECORD_MARKS).select("provider").eq("provider_file_id", fileId);
	if (error) throw new Error(`${RECORD_MARKS}: ${error.message}`);
	return [...new Set(((data ?? []) as Row[]).map((r) => String(r.provider)))];
}

/** The providers that hold rows records are made from (an index or a transcript) under this file id. */
async function providersWithRows(db: Db, fileId: string): Promise<string[]> {
	const found = new Set<string>();
	for (const table of ["source_vision_index", "external_media_transcripts"]) {
		const { data, error } = await db.from(table).select("provider").eq("provider_file_id", fileId);
		if (error) throw new Error(`${table}: ${error.message}`);
		for (const row of (data ?? []) as Row[]) found.add(String(row.provider));
	}
	return [...found];
}

/**
 * A move rewrote a file id (lib/source/store/rekey.ts): its rows are under
 * `newId` now, under the same provider. The old address holds nothing: where
 * it still names a file the new address does not (identity did not join
 * them), it goes as a delete would. The new address is due under every
 * provider that had records or now holds rows, and is written after the
 * reply. Throws, as forgetAddressRecords does.
 */
export async function moveFileIdRecords(db: Db, oldId: string, newId: string, opts: RecordWriteOptions = {}): Promise<void> {
	if (!oldId || !newId || oldId === newId) return;
	const providers = new Set([...(await markedProviders(db, oldId)), ...(await providersWithRows(db, newId))]);
	if (!providers.size) return;
	const moves = [...providers].map((provider) => ({ from: { provider, fileId: oldId }, to: { provider, fileId: newId } }));
	const refs = await canonicalOfMany(
		db,
		moves.flatMap((m) => [m.from, m.to]),
		{ create: false },
	);
	const gone = moves.filter((m) => {
		const was = refs.get(addressKey(m.from));
		return !!was && was.canonicalId !== refs.get(addressKey(m.to))?.canonicalId;
	});
	await forgetAddressRecords(
		db,
		gone.map((m) => m.from),
		opts,
	);
	await deleteMarks(
		db,
		moves.map((m) => m.from),
	);
	await afterPass(
		db,
		moves.map((m) => m.to),
		"move",
		opts,
	);
}
