/**
 * lib/source/vision/index-copy.ts — a person's copy of a file's index
 * results, in their own storage.
 *
 * The index (video index, sentence windows, who is talking, scene captions)
 * is kept in this site's database and search store. When a file's passes
 * come to rest after an index job, what is saved about the file is also
 * written as one zip, in the format "Export data" makes
 * (lib/source/export/cloud-bundle.ts: a file on This computer can import
 * it), to:
 *  - the folder the person chose in their own storage (Settings: where what
 *    they make is saved, else where what they upload is), and
 *  - their Hugging Face bucket, when "Keep a copy in my Hugging Face bucket"
 *    is on (lib/compute/hf-keep-index.ts) and that bucket is not the folder
 *    itself.
 * Account storage (HighLevel) takes no zip, so with no folder of their own
 * and the switch off nothing is written, and nothing is read for it.
 *
 * The zip has one name a file, so a later save replaces it where the
 * provider writes over a name; where it makes a new object each time, the
 * one before is removed by its ref (source_index_copies).
 *
 * It runs inside the job's finish and only then: nothing here is started by
 * a clock. Never throws.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { BUNDLE_SUFFIX, bundleBaseName } from "@/lib/source/bundle/format";
import { buildCloudBundle, type CloudFileSections, cloudSectionsHaveData } from "@/lib/source/export/cloud-bundle";
import { CLOUD_EXPORT_ROWS, CLOUD_EXPORT_WHOLE, type CloudFileRef, cloudFileExportSection } from "@/lib/source/export/cloud-file";
import type { DestinationRole } from "@/lib/storage/output-destination";
import type { StorageLocation, StorageObjectRef, StorageWriter, WriterCredentials } from "@/lib/storage/providers/writer";
import { isEntityVisionProvider } from "./entity-refs";

export const INDEX_COPIES = "source_index_copies";

/** The jobs whose finish saves a copy. */
export const INDEX_COPY_TOOLS: ReadonlySet<string> = new Set(["source_index_vision", "source_index_segments", "source_index_speakers", "source_index_moments"]);

/** A zip above this is not sent: the server holds it whole, and a signed-in Hugging Face connection takes 16 MB from it. */
export const INDEX_COPY_MAX_BYTES = 16 * 1024 * 1024;
/** Files of one job a copy is saved for: the finish answers the machine that ran the job. */
export const INDEX_COPY_MAX_FILES = 8;
/** Pages of one section before giving up (4000 rows each). */
const MAX_PAGES = 100;

export type IndexCopyTarget = "folder" | "backup";

export interface IndexCopyPlace {
	target: IndexCopyTarget;
	provider: string;
	connectionId: string;
	location: StorageLocation;
	label: string;
	writer: StorageWriter;
	creds: WriterCredentials;
}

type Row = Record<string, unknown>;
type FileRef = { provider: string; fileId: string; sourceId?: string; name?: string };

export interface IndexCopyDeps {
	/** The folder of the person's own, or null when they chose none. */
	folder?: (userId: string) => Promise<IndexCopyPlace | null>;
	/** Their Hugging Face bucket when keeping a copy is on, or null. */
	backup?: (userId: string) => Promise<IndexCopyPlace | null>;
	/** Everything saved about one file. */
	sections?: (userId: string, file: FileRef) => Promise<CloudFileSections>;
	/** Whether a pass over the file is still running. */
	running?: (files: FileRef[]) => Promise<Set<string>>;
	/** The writer of the connection an earlier copy was written with; null when it is gone. */
	writerOf?: (userId: string, provider: string, connectionId: string) => Promise<{ writer: StorageWriter; creds: WriterCredentials } | null>;
	zip?: (entries: Record<string, string | Uint8Array>) => Promise<ArrayBuffer>;
	now?: () => Date;
}

const keyOf = (f: { provider: string; fileId: string }) => `${f.provider}::${f.fileId}`;

const ROLES: readonly DestinationRole[] = ["output", "input"];

async function folderOf(supabase: SupabaseClient, userId: string): Promise<IndexCopyPlace | null> {
	const { resolveOutputDestination } = await import("@/lib/storage/output-destination");
	for (const role of ROLES) {
		const { resolved } = await resolveOutputDestination(supabase, userId, role);
		if (!resolved) continue;
		const { destination, writer, creds } = resolved;
		return { target: "folder", provider: destination.provider, connectionId: destination.connectionId, location: destination.location, label: destination.label, writer, creds };
	}
	return null;
}

async function backupOf(userId: string): Promise<IndexCopyPlace | null> {
	const { hfKeepIndexPlace } = await import("@/lib/compute/hf-keep-index");
	const place = await hfKeepIndexPlace(userId);
	return place ? { target: "backup", connectionId: "", ...place } : null;
}

/** Whether the backup would land in the bucket the folder is already in. Pure. */
export function sameBucket(folder: IndexCopyPlace | null, backup: IndexCopyPlace | null): boolean {
	if (!folder || !backup || folder.provider !== backup.provider) return false;
	const a = folder.location;
	const b = backup.location;
	return !!a.bucket && a.bucket === b.bucket && (a.namespace ?? b.namespace) === b.namespace;
}

/** The places a copy goes to. A place that cannot be read is left out, with a note in the log. */
export async function indexCopyPlaces(supabase: SupabaseClient, userId: string, deps: IndexCopyDeps = {}): Promise<IndexCopyPlace[]> {
	const read = async (what: string, get: () => Promise<IndexCopyPlace | null>): Promise<IndexCopyPlace | null> => {
		try {
			return await get();
		} catch (err) {
			console.warn(`[index-copy] ${what} was not read:`, err instanceof Error ? err.message : err);
			return null;
		}
	};
	const folder = await read("the person's folder", () => (deps.folder ?? ((id) => folderOf(supabase, id)))(userId));
	const backup = await read("the Hugging Face bucket", () => (deps.backup ?? backupOf)(userId));
	return [folder, sameBucket(folder, backup) ? null : backup].filter((p): p is IndexCopyPlace => !!p);
}

/** 32 bits of the file's address as 8 hex: two files of one name do not write over each other. */
async function tagOf(file: { provider: string; fileId: string }): Promise<string> {
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${file.provider}\u0000${file.fileId}`)));
	return [...bytes.subarray(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The zip's name: the file's own, what tells it from another of that name, and the export's suffix. */
export async function indexCopyName(file: { provider: string; fileId: string }, fileName: string): Promise<string> {
	return `${bundleBaseName(fileName).slice(0, 120)}-${await tagOf(file)}${BUNDLE_SUFFIX}.zip`;
}

/** Everything saved about one file, read as "Export data" reads it. */
export async function readIndexSections(supabase: SupabaseClient, userId: string, file: FileRef): Promise<CloudFileSections> {
	const ref: CloudFileRef = { provider: file.provider, fileId: file.fileId, ...(file.sourceId ? { sourceId: file.sourceId } : {}) };
	const out: CloudFileSections = { rows: {} };
	for (const name of CLOUD_EXPORT_WHOLE) {
		const { data } = await cloudFileExportSection(supabase, userId, ref, name);
		if (name === "file") out.file = (data ?? null) as CloudFileSections["file"];
		else if (name === "transcript") out.transcript = (data ?? null) as CloudFileSections["transcript"];
		else if (name === "cards") out.cards = (data ?? null) as CloudFileSections["cards"];
		else out.speakers = (Array.isArray(data) ? data : []) as CloudFileSections["speakers"];
	}
	for (const name of Object.keys(CLOUD_EXPORT_ROWS)) {
		const rows: Row[] = [];
		let offset: number | null = 0;
		for (let page = 0; offset !== null && page < MAX_PAGES; page++) {
			const answer = await cloudFileExportSection(supabase, userId, ref, name, offset);
			rows.push(...(answer.rows ?? []));
			offset = typeof answer.next === "number" ? answer.next : null;
		}
		(out.rows as Record<string, Row[]>)[name] = rows;
	}
	return out;
}

async function zipOf(entries: Record<string, string | Uint8Array>): Promise<ArrayBuffer> {
	const { default: JSZip } = await import("jszip");
	const zip = new JSZip();
	for (const [path, entry] of Object.entries(entries)) zip.file(path, entry, { compression: "DEFLATE" });
	return zip.generateAsync({ type: "arraybuffer" });
}

/** What tells one stored object from another, whichever provider. */
const objectOf = (ref: StorageObjectRef): string => String(ref.fileId ?? ref.id ?? ref.key ?? ref.path ?? JSON.stringify(ref));

interface CopyRow {
	target: IndexCopyTarget;
	storage_provider: string;
	connection_id: string;
	ref: StorageObjectRef;
}

export type IndexCopyOutcome =
	| { target: IndexCopyTarget; saved: true; place: string; bytes: number }
	| { target: IndexCopyTarget; saved: false; reason: "failed"; detail: string };

export type IndexCopyResult =
	| { file: string; saved: IndexCopyOutcome[] }
	| { file: string; saved: []; skipped: "running" | "nothing-saved" | "too-large" | "failed"; detail?: string };

/**
 * Writes one file's copy to each place. The caller has checked that the
 * person reaches the file (they ran an index job over it). Never throws.
 */
export async function saveIndexCopy(supabase: SupabaseClient, userId: string, file: FileRef, places: IndexCopyPlace[], deps: IndexCopyDeps = {}): Promise<IndexCopyResult> {
	const key = keyOf(file);
	try {
		const sections = await (deps.sections ?? ((u, f) => readIndexSections(supabase, u, f)))(userId, file);
		if (!cloudSectionsHaveData(sections)) return { file: key, saved: [], skipped: "nothing-saved" };
		const now = deps.now?.() ?? new Date();
		const built = buildCloudBundle(sections, { name: file.name }, { now });
		const bytes = await (deps.zip ?? zipOf)(built.entries as Record<string, string | Uint8Array>);
		if (bytes.byteLength > INDEX_COPY_MAX_BYTES) return { file: key, saved: [], skipped: "too-large" };
		const name = await indexCopyName(file, built.manifest.file.name);
		const { data, error } = await supabase.from(INDEX_COPIES).select("target, storage_provider, connection_id, ref").eq("user_id", userId).eq("provider", file.provider).eq("provider_file_id", file.fileId);
		if (error) throw new Error(error.message);
		const before = new Map(((data ?? []) as CopyRow[]).map((r) => [r.target, r]));
		const saved: IndexCopyOutcome[] = [];
		for (const place of places) {
			try {
				const ref = await place.writer.upload(place.creds, place.location, { name, contentType: "application/zip", bytes });
				const { error: kept } = await supabase.from(INDEX_COPIES).upsert(
					{
						user_id: userId,
						provider: file.provider,
						provider_file_id: file.fileId,
						target: place.target,
						storage_provider: place.provider,
						connection_id: place.connectionId,
						ref,
						bytes: bytes.byteLength,
						updated_at: now.toISOString(),
					},
					{ onConflict: "user_id,provider,provider_file_id,target" },
				);
				if (kept) throw new Error(kept.message);
				saved.push({ target: place.target, saved: true, place: place.label, bytes: bytes.byteLength });
				// The copy before this one, when it is another object. One written over in place is the new copy: it stays.
				const old = before.get(place.target);
				if (old && (old.storage_provider !== place.provider || old.connection_id !== place.connectionId || objectOf(old.ref) !== objectOf(ref))) {
					await removeOld(supabase, userId, old, place, deps);
				}
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				console.warn(`[index-copy] a file's index was not saved to ${place.label}:`, detail);
				saved.push({ target: place.target, saved: false, reason: "failed", detail: detail.slice(0, 200) });
			}
		}
		return { file: key, saved };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		console.warn("[index-copy] a file's index was not read for its copy:", detail);
		return { file: key, saved: [], skipped: "failed", detail: detail.slice(0, 200) };
	}
}

async function removeOld(supabase: SupabaseClient, userId: string, old: CopyRow, place: IndexCopyPlace, deps: IndexCopyDeps): Promise<void> {
	try {
		const same = old.storage_provider === place.provider && old.connection_id === place.connectionId;
		// A backup's connection is the compute one: it has no storage connection to look up.
		const got = same
			? place
			: old.connection_id
				? await (deps.writerOf ??
						(async (u, p, c) => {
							const { connectionWriter } = await import("@/lib/storage/output-destination");
							return connectionWriter(supabase, u, p, c);
						}))(userId, old.storage_provider, old.connection_id)
				: null;
		await got?.writer.remove?.(got.creds, old.ref);
	} catch (err) {
		console.warn("[index-copy] an older copy of a file's index was left in the person's storage:", err instanceof Error ? err.message : err);
	}
}

/** The files a job names that a copy is kept for. Pure. */
export function indexCopyFiles(args: unknown): FileRef[] {
	const files = (args as { files?: unknown } | null)?.files;
	const seen = new Set<string>();
	const out: FileRef[] = [];
	for (const item of Array.isArray(files) ? files : []) {
		const f = (item ?? {}) as Row;
		if (typeof f.provider !== "string" || typeof f.fileId !== "string" || !f.provider || !f.fileId) continue;
		if (isEntityVisionProvider(f.provider) || seen.has(keyOf(f as FileRef))) continue;
		seen.add(keyOf(f as FileRef));
		out.push({
			provider: f.provider,
			fileId: f.fileId,
			...(typeof f.sourceId === "string" && f.sourceId ? { sourceId: f.sourceId } : {}),
			...(typeof f.name === "string" && f.name ? { name: f.name } : {}),
		});
	}
	return out;
}

async function runningOf(supabase: SupabaseClient, files: FileRef[]): Promise<Set<string>> {
	const { readVisionPasses } = await import("./enqueue");
	const passes = await readVisionPasses(supabase, files);
	const out = new Set<string>();
	for (const [key, p] of passes) {
		if (p.index === "running" || p.segments === "running" || p.captions === "running" || p.speakers === "running") out.add(key);
	}
	return out;
}

/**
 * After an index job is done: a copy of each of its files whose passes have
 * come to rest. A file with a pass still running is left for that pass's own
 * finish. Never throws.
 */
export async function saveIndexCopiesAfterJob(supabase: SupabaseClient, job: { tool: string; userId: string; args: unknown }, deps: IndexCopyDeps = {}): Promise<IndexCopyResult[]> {
	try {
		if (!INDEX_COPY_TOOLS.has(job.tool) || !job.userId) return [];
		const files = indexCopyFiles(job.args).slice(0, INDEX_COPY_MAX_FILES);
		if (!files.length) return [];
		// With nowhere to write, nothing about the files is read.
		const places = await indexCopyPlaces(supabase, job.userId, deps);
		if (!places.length) return [];
		const running = await (deps.running ?? ((f) => runningOf(supabase, f)))(files);
		const out: IndexCopyResult[] = [];
		for (const file of files) {
			out.push(running.has(keyOf(file)) ? { file: keyOf(file), saved: [], skipped: "running" } : await saveIndexCopy(supabase, job.userId, file, places, deps));
		}
		return out;
	} catch (err) {
		console.warn("[index-copy] the copies after an index job were not saved:", err instanceof Error ? err.message : err);
		return [];
	}
}
