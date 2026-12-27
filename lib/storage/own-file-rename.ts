/**
 * Give a file of a person's own storage its new name, in what that person saved.
 *
 * A file in a person's own bucket or Dropbox folder has no id but its path, and
 * two people can each have an `intro.mp4`. lib/storage/ref-rewrite.ts changes a
 * value for every account, and wherever a longer text ends in it: right for an
 * id or an address that one file alone has, wrong for a path. So a move there
 * gives that one the file's addresses, and this one renames the path: in the
 * mover's own rows, on the pipelines where the file is theirs, and only where a
 * value is the path.
 *
 * What is kept about the file itself (its transcript, index and cards) is under
 * the path as well, mostly without saying whose it is. It follows the file when
 * nobody else made any of it, and stays with whoever did otherwise.
 *
 * Every column storage_ref_columns() (supabase/schema.sql) lists for a file's
 * id is in one of the lists below; test/own-file-rename.test.ts fails when one
 * is not. Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { PIPELINE_COLUMNS, rewriteSettings, type StoredPipeline } from "@/lib/pipeline/rewrite-settings";
import { selectedFileCompositeKey, SHARED_STORAGE_SOURCE_ID } from "@/lib/pipeline/selected-files";
import { rekeyMovedFileQuietly } from "@/lib/source/store/rekey";
import { MyFilesError } from "@/lib/storage/account/errors";

type Db = SupabaseClient;
type Row = Record<string, unknown>;

/** What a My Files file's rows name as its provider, whichever store holds it. */
const PROVIDER = "SharedStorage";

/** One row a file, with the account that made it. */
export const FILE_RECORDS = [
	{ table: "external_media_transcripts", owner: "created_by" },
	{ table: "source_vision_index", owner: "user_id" },
	{ table: "source_segment_index", owner: "user_id" },
] as const;

/** What the records above are made of. These rows name the file and nobody. */
export const RECORD_PARTS: ReadonlyArray<{ table: string; provider: string; column: string }> = [
	...[
		"source_segment_embeddings",
		"source_face_embeddings",
		"source_appearance_embeddings",
		"source_entity_tags",
		"source_object_tags",
		"source_text_regions",
		"source_moments",
		"source_speakers",
		"source_speaker_turns",
		"source_speaker_parts",
		"source_cards",
		"source_card_signposts",
		"source_card_builds",
		"source_object_file_matches",
	].map((table) => ({ table, provider: "provider", column: "provider_file_id" })),
	{ table: "source_character_matches", provider: "from_provider", column: "from_file_id" },
	{ table: "source_character_matches", provider: "to_provider", column: "to_file_id" },
];

/** Rows of one account that name a file, the account in the row. */
export const OWN_ROWS: ReadonlyArray<{ table: string; column: string; owner: string; provider?: string }> = [
	{ table: "clip_links", provider: "a_provider", column: "a_file_id", owner: "owner_id" },
	{ table: "clip_links", provider: "b_provider", column: "b_file_id", owner: "owner_id" },
	{ table: "media_files", provider: "provider", column: "file_id", owner: "owner_id" },
	{ table: "transcript_user_edits", column: "source_id", owner: "user_id" },
	{ table: "library_items", column: "source_id", owner: "user_id" },
];

/** Rows that belong to something of the account's. */
export const ROWS_OF_THEIRS: ReadonlyArray<{ table: string; column: string; provider?: string; of: string; parent: string }> = [
	{ table: "avatar_clips", provider: "provider", column: "file_id", of: "avatar_id", parent: "user_avatars" },
	{ table: "product_lab_stack_items", column: "library_file_id", of: "offer_id", parent: "product_lab_offers" },
];

/** Columns where the path is part of the value, renamed by `renameKeys` and `renameGroups`. */
export const COMPOSED = [
	{ table: "source_person_links", column: "key" },
	{ table: "source_card_signposts", column: "key" },
	{ table: "source_user_groups", column: "file_ids" },
] as const;

/** Postgres' unique_violation: a row of that name is there already. */
const TAKEN = "23505";

type Answer = { data: unknown; error: { message?: string; code?: string } | null };

async function rowsOf(what: string, read: PromiseLike<Answer>): Promise<Row[]> {
	const { data, error } = await read;
	if (error) throw new Error(`${what}: ${error.message || "no reason given"}`);
	return (data ?? []) as Row[];
}

/** An update's rows. One that would make a second row of a name leaves its row as it was. */
async function renamedRows(what: string, write: PromiseLike<Answer>): Promise<number> {
	const { data, error } = await write;
	if (error?.code === TAKEN) return 0;
	if (error) throw new Error(`${what}: ${error.message || "no reason given"}`);
	return ((data ?? []) as Row[]).length;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The accounts that made what is kept under a path ("" where a row names none), or null when nothing is. */
async function makersAt(db: Db, path: string): Promise<Set<string> | null> {
	const rows = await Promise.all(
		FILE_RECORDS.map(({ table, owner }) =>
			rowsOf(table, db.from(table).select(owner).eq("provider", PROVIDER).eq("provider_file_id", path)).then((found) => found.map((row) => text(row[owner]))),
		),
	);
	const makers = rows.flat();
	return makers.length > 0 ? new Set(makers) : null;
}

/**
 * Refuse a move to a path something is still kept under: another account's file
 * of that path, or one that was there before. The moved file would be taken for
 * it. Asked before anything is copied or moved.
 */
export async function assertPathUnused(db: Db, path: string): Promise<void> {
	const [makers, catalogued] = await Promise.all([
		makersAt(db, path),
		rowsOf("media_files", db.from("media_files").select("id").eq("provider", PROVIDER).eq("file_id", path).limit(1)),
	]);
	if (makers || catalogued.length > 0) {
		throw new MyFilesError(409, "A transcript or search index is already kept for a file at that place. Choose another folder, or give the file another name first.");
	}
}

/** Keys with a file in them: a voice (`voice:…:n`) or a card (`card:…:from-to`) of it. */
function keyRenamed(key: string, from: string, to: string): string | null {
	const m = /^(voice|card):([^:]+):(.+):(\d+(?:-\d+)?)$/.exec(key);
	return m && m[2] === PROVIDER && m[3] === from ? `${m[1]}:${PROVIDER}:${to}:${m[4]}` : null;
}

async function renameKeys(db: Db, userId: string, from: string, to: string): Promise<number> {
	let changed = 0;
	const links = await rowsOf("source_person_links", db.from("source_person_links").select("avatar_id, key").eq("user_id", userId).limit(1000));
	for (const link of links) {
		const key = keyRenamed(text(link.key), from, to);
		if (!key) continue;
		changed += await renamedRows(
			"source_person_links",
			db.from("source_person_links").update({ key }).eq("user_id", userId).eq("avatar_id", text(link.avatar_id)).eq("key", text(link.key)).select("key"),
		);
	}
	return changed;
}

async function renameGroups(db: Db, userId: string, from: string, to: string): Promise<number> {
	let changed = 0;
	for (const group of await rowsOf("source_user_groups", db.from("source_user_groups").select("id, file_ids").eq("user_id", userId).eq("provider", PROVIDER).limit(1000))) {
		const ids = Array.isArray(group.file_ids) ? (group.file_ids as unknown[]) : [];
		if (!ids.includes(from)) continue;
		const file_ids = ids.map((id) => (id === from ? to : id));
		changed += await renamedRows("source_user_groups", db.from("source_user_groups").update({ file_ids }).eq("id", text(group.id)).select("id"));
	}
	return changed;
}

/** The records of a file, and everything they are made of. */
async function renameRecords(db: Db, from: string, to: string): Promise<number> {
	let changed = 0;
	// The parts first: until the records follow, a second try finds them under the old path and goes on.
	const voices = await rowsOf("source_speakers", db.from("source_speakers").select("voice").eq("provider", PROVIDER).eq("provider_file_id", from));
	for (const { voice } of voices) {
		await renamedRows(
			"source_card_signposts",
			db
				.from("source_card_signposts")
				.update({ key: `voice:${PROVIDER}:${to}:${voice}` })
				.eq("provider", PROVIDER)
				.eq("provider_file_id", from)
				.eq("key", `voice:${PROVIDER}:${from}:${voice}`)
				.select("card_id"),
		);
	}
	for (const { table, provider, column } of RECORD_PARTS) {
		await renamedRows(table, db.from(table).update({ [column]: to }).eq(provider, PROVIDER).eq(column, from).select(column));
	}
	// Links between two files that no account keeps as its own.
	for (const end of ["a", "b"]) {
		await renamedRows(
			"clip_links",
			db.from("clip_links").update({ [`${end}_file_id`]: to }).eq(`${end}_provider`, PROVIDER).eq(`${end}_file_id`, from).eq("owner_id", "").select("id"),
		);
	}
	for (const { table } of FILE_RECORDS) {
		changed += await renamedRows(table, db.from(table).update({ provider_file_id: to }).eq("provider", PROVIDER).eq("provider_file_id", from).select("provider_file_id"));
	}
	return changed;
}

/** `fileId`, `providerFileId`, `fileIds` and their like: the fields of a pipeline's settings that hold a file's id. */
const ID_FIELD = /file_?ids?$/i;

/** Settings with the file's id renamed: its own fields, and the keys its entries are kept under. The same object when it is not in them. */
export function settingsRenamed<T>(settings: T, from: string, to: string): T {
	const fromKey = selectedFileCompositeKey(SHARED_STORAGE_SOURCE_ID, from);
	const toKey = selectedFileCompositeKey(SHARED_STORAGE_SOURCE_ID, to);
	const walk = (value: unknown, isId: boolean): unknown => {
		if (typeof value === "string") return value === fromKey ? toKey : isId && value === from ? to : value;
		if (Array.isArray(value)) {
			const next = value.map((item) => walk(item, isId && typeof item === "string"));
			return next.some((item, i) => item !== value[i]) ? next : value;
		}
		if (!value || typeof value !== "object") return value;
		const entry = value as Row;
		// A file of another provider can have the same text for its id.
		const itsOwn = entry.provider === undefined || entry.provider === null || entry.provider === PROVIDER;
		let changed = false;
		const next: Row = {};
		for (const [key, item] of Object.entries(entry)) {
			const renamed = walk(item, itsOwn && ID_FIELD.test(key));
			const at = key === fromKey ? toKey : key;
			if (renamed !== item || at !== key) changed = true;
			next[at] = renamed;
		}
		return changed ? next : value;
	};
	return walk(settings, false) as T;
}

/** Whether a pipeline's file of that path is the mover's: they put it there, it has one of its addresses, or the pipeline is theirs and nobody else put it there. */
function isTheirs(pipeline: StoredPipeline, userId: string, from: string, addresses: ReadonlySet<string>): boolean {
	const chosen = (pipeline.generation_settings as Row | null)?.selectedFiles;
	const entries = Object.values((chosen && typeof chosen === "object" ? chosen : {}) as Row).filter(
		(entry): entry is Row => !!entry && typeof entry === "object" && (entry as Row).fileId === from && ((entry as Row).provider ?? PROVIDER) === PROVIDER,
	);
	const owns = pipeline.user_id === userId;
	if (entries.length === 0) return owns;
	return entries.every((entry) => (text(entry.addedBy) ? entry.addedBy === userId : owns || addresses.has(text(entry.url))));
}

async function renameOnPipelines(db: Db, userId: string, from: string, to: string, addresses: ReadonlySet<string>): Promise<number> {
	const shares = await rowsOf("pipeline_shares", db.from("pipeline_shares").select("pipeline_id").eq("user_id", userId));
	const shared = shares.map((share) => text(share.pipeline_id)).filter(Boolean);
	const pipelines = await rowsOf(
		"pipeline_configs",
		db
			.from("pipeline_configs")
			.select(PIPELINE_COLUMNS)
			.or(shared.length > 0 ? `user_id.eq.${userId},id.in.(${shared.join(",")})` : `user_id.eq.${userId}`),
	);
	let changed = 0;
	for (const pipeline of pipelines as unknown as StoredPipeline[]) {
		const saved = await rewriteSettings(db, pipeline, (stored) =>
			isTheirs(stored, userId, from, addresses) ? settingsRenamed(stored.generation_settings, from, to) : stored.generation_settings,
		);
		if (saved) changed++;
	}
	return changed;
}

/** One spelling of the old path. */
async function renameOne(db: Db, userId: string, from: string, to: string, addresses: ReadonlySet<string>): Promise<number> {
	let changed = 0;
	const makers = await makersAt(db, from);
	if (makers && [...makers].every((maker) => maker === "" || maker === userId)) {
		changed += await renameRecords(db, from, to);
		// Its records in the source store are named by the path too: they follow it.
		await rekeyMovedFileQuietly(db, from, to);
	}
	for (const { table, column, owner, provider } of OWN_ROWS) {
		let update = db.from(table).update({ [column]: to }).eq(owner, userId).eq(column, from);
		if (provider) update = update.eq(provider, PROVIDER);
		changed += await renamedRows(table, update.select(column));
	}
	for (const { table, column, provider, of, parent } of ROWS_OF_THEIRS) {
		let read = db.from(table).select(`id, ${of}`).eq(column, from);
		if (provider) read = read.eq(provider, PROVIDER);
		const rows = await rowsOf(table, read as unknown as PromiseLike<Answer>);
		if (rows.length === 0) continue;
		const own = await rowsOf(parent, db.from(parent).select("id").eq("user_id", userId).in("id", [...new Set(rows.map((row) => text(row[of])))]));
		const theirs = new Set(own.map((row) => row.id));
		const ids = rows.filter((row) => theirs.has(row[of])).map((row) => text(row.id));
		if (ids.length > 0) changed += await renamedRows(table, db.from(table).update({ [column]: to }).in("id", ids).select("id"));
	}
	for (const item of await rowsOf("library_items", db.from("library_items").select("id, source_meta").eq("user_id", userId).eq("source_meta->>providerFileId", from))) {
		const meta = (item.source_meta ?? {}) as Row;
		if ((meta.provider ?? PROVIDER) !== PROVIDER) continue;
		changed += await renamedRows("library_items", db.from("library_items").update({ source_meta: { ...meta, providerFileId: to } }).eq("id", text(item.id)).select("id"));
	}
	changed += await renameKeys(db, userId, from, to);
	changed += await renameGroups(db, userId, from, to);
	return changed + (await renameOnPipelines(db, userId, from, to, addresses));
}

/**
 * Rename a file of `userId`'s own storage in what they saved: `from` is its old
 * path, in each spelling it was saved under, `addresses` its old and new
 * addresses (after rewriteStorageRefs has gone over them). Returns how many
 * rows changed. Throws when a read or a write fails; what was changed until
 * then stays, and calling it again goes on from there.
 */
export async function renameOwnFile(
	db: Db,
	file: { userId: string; from: readonly string[]; to: string; addresses: Iterable<string> },
): Promise<number> {
	const addresses = new Set(file.addresses);
	let changed = 0;
	for (const from of new Set(file.from)) {
		if (from && from !== file.to) changed += await renameOne(db, file.userId, from, file.to, addresses);
	}
	return changed;
}
