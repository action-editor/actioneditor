/**
 * The files a baseline holds: each file's rows as the records writer reads
 * them (lib/source/store/write.ts readFileRows), the fixed queries and the
 * answers. A dump holds user content, so it goes under `.tmp/` (gitignored)
 * unless a path is given, never under test/fixtures.
 *
 *   <dir>/meta.json        who, when, how the rows were read
 *   <dir>/rows/NN.json     one file's rows (FileDump)
 *   <dir>/queries.json     the queries (shapes.ts Query)
 *   <dir>/baseline.json    the rows readers' answers (AnswerSet)
 *   <dir>/answers-*.json   later runs, by reader
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildFileRecords, type FileBuildOptions, type FileRows, recordFile, type SourceRecord } from "../../lib/source/store/records";
import { type ScopeFile, sealScope, type StoreScope } from "../../lib/source/store/store";
import { fakeDb, type FakeDb } from "./fake-db";
import type { AnswerSet, FileRef, Query } from "./shapes";

type Row = Record<string, unknown>;

export const DEFAULT_ROOT = ".tmp/store-baselines";

export interface FileDump {
	address: { provider: string; fileId: string };
	name?: string;
	/**
	 * The id the trial builds this file's records under. Never the file's real
	 * canonical id: `trial:<provider>:<file id>`, so a trial namespace can be
	 * told from a live one by its ids too.
	 */
	canonical: string;
	rows: FileRows;
	/** buildFileRecords options as JSON (no Set). */
	opts: Omit<FileBuildOptions, "voicesWithVector"> & { voicesWithVector?: number[] };
}

export interface DumpMeta {
	via: "live" | "synthetic";
	at: string;
	user?: string;
	files: number;
	/** What reading the rows cost: requests and rows. */
	read?: { requests: number; rows: number; ms: number };
	note?: string;
}

export const trialCanonical = (a: { provider: string; fileId: string }) => `trial:${a.provider}:${a.fileId}`;

export function durationOf(d: FileDump): number | undefined {
	if (d.opts.durationMs) return d.opts.durationMs / 1000;
	const words = (d.rows.transcript?.words ?? []) as Array<{ end?: number }>;
	const last = words.length ? Number(words[words.length - 1]?.end) : Number.NaN;
	return Number.isFinite(last) ? last : undefined;
}

export const refOf = (d: FileDump): FileRef => ({
	...d.address,
	...(d.name ? { name: d.name } : {}),
	...(durationOf(d) !== undefined ? { durationSec: durationOf(d) } : {}),
});

export function buildOpts(d: FileDump): FileBuildOptions {
	const { voicesWithVector, ...rest } = d.opts;
	return { ...rest, ...(voicesWithVector ? { voicesWithVector: new Set(voicesWithVector) } : {}) };
}

// ─── files on disk ──────────────────────────────────────────────────────────

const writeJson = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value)}\n`);
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

export function writeDump(dir: string, meta: DumpMeta, files: readonly FileDump[], queries: readonly Query[], baseline?: AnswerSet): void {
	mkdirSync(join(dir, "rows"), { recursive: true });
	writeJson(join(dir, "meta.json"), meta);
	for (const [i, f] of files.entries()) writeJson(join(dir, "rows", `${String(i + 1).padStart(2, "0")}.json`), f);
	writeJson(join(dir, "queries.json"), queries);
	if (baseline) writeJson(join(dir, "baseline.json"), baseline);
}

export function readDump(dir: string): { meta: DumpMeta; files: FileDump[]; queries: Query[]; baseline: AnswerSet | null } {
	const rowsDir = join(dir, "rows");
	const files = readdirSync(rowsDir)
		.filter((n) => n.endsWith(".json"))
		.sort()
		.map((n) => readJson<FileDump>(join(rowsDir, n)));
	let baseline: AnswerSet | null = null;
	try {
		baseline = readJson<AnswerSet>(join(dir, "baseline.json"));
	} catch {
		baseline = null;
	}
	return { meta: readJson<DumpMeta>(join(dir, "meta.json")), files, queries: readJson<Query[]>(join(dir, "queries.json")), baseline };
}

export function writeAnswers(dir: string, set: AnswerSet): string {
	const path = join(dir, `answers-${set.reader}-${set.via}-${set.at.replace(/[:.]/g, "-")}.json`);
	writeJson(path, set);
	return path;
}

// ─── the dumped rows as tables, for the rows readers ───────────────────────

/** The tables the rows readers read, rebuilt from dumps (each row given its address back). */
export function dumpTables(files: readonly FileDump[]): Record<string, Row[]> {
	const t: Record<string, Row[]> = {};
	const add = (table: string, rows: readonly unknown[] | null | undefined, where: Row) => {
		if (!t[table]) t[table] = [];
		const list = t[table];
		for (const r of rows ?? []) list.push({ ...(r as Row), ...where });
	};
	for (const f of files) {
		const where = { provider: f.address.provider, provider_file_id: f.address.fileId };
		const r = f.rows;
		if (r.facts?.index) add("source_vision_index", [r.facts.index], where);
		if (r.facts?.cardBuild ?? r.cards?.build) add("source_card_builds", [r.facts?.cardBuild ?? r.cards?.build], where);
		if (r.transcript || r.ideas !== undefined) {
			add(
				"external_media_transcripts",
				[
					{
						transcript_json: r.transcript ?? null,
						clip_analysis_json: r.ideas ?? null,
						clip_analysis_status: r.facts?.ideas?.status ?? null,
						clip_analysis_updated_at: r.facts?.ideas?.updated_at ?? null,
					},
				],
				where,
			);
		}
		add("source_speaker_turns", r.turns as unknown[], where);
		add("source_moments", r.vision?.moments as unknown[], where);
		add("source_text_regions", r.vision?.textRegions as unknown[], where);
		add("source_object_tags", r.vision?.objectTags as unknown[], where);
		add("source_entity_tags", r.vision?.entityTags as unknown[], where);
		add("source_face_embeddings", r.vision?.faces as unknown[], where);
		add("source_appearance_embeddings", r.vision?.appearance as unknown[], where);
		add("source_speakers", r.people?.voices as unknown[], where);
		add("source_cards", r.cards?.cards as unknown[], where);
		add("source_card_signposts", r.cards?.signposts as unknown[], where);
		// clip_links rows carry both ends themselves.
		add("clip_links", (r.links ?? []).map((l) => ({ owner_id: "", origin: "auto", ...(l as unknown as Row) })), {});
	}
	return t;
}

export const dumpDb = (files: readonly FileDump[]): FakeDb => fakeDb(dumpTables(files));

// ─── records and a scope ────────────────────────────────────────────────────

export interface BuiltFile {
	dump: FileDump;
	ref: FileRef;
	scopeFile: ScopeFile;
	records: SourceRecord[];
}

/** Every file's records, built from its rows by the pure builders (lib/source/store/records). */
export async function buildRecords(files: readonly FileDump[]): Promise<BuiltFile[]> {
	const out: BuiltFile[] = [];
	for (const dump of files) {
		const file = await recordFile(dump.canonical);
		const records = buildFileRecords(file, dump.rows, buildOpts(dump));
		const ref = refOf(dump);
		out.push({
			dump,
			ref,
			records,
			scopeFile: { key: file.key, canonical: file.canonical, addresses: [{ ...dump.address, offsetMs: 0, ...(dump.name ? { name: dump.name } : {}) }] },
		});
	}
	return out;
}

/** The trial's scope: every built file, reached by its one address at offset 0. */
export const scopeOf = (built: readonly BuiltFile[]): StoreScope => sealScope({ files: built.map((b) => b.scopeFile) });
