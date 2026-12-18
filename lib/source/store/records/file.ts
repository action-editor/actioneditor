/**
 * The file record (one a file: its length, labels, which passes made its
 * records and how many of each) and its chapters (the previewer's chapters,
 * lib/source/vision/details-shape.ts buildChapters over the captions).
 */

import { buildChapters, captionsFromMoments } from "@/lib/source/vision/details-shape";
import type { MomentKind, MomentRow } from "@/lib/source/vision/moments";
import { type CardBuildIn, cardRulesOfStamp } from "./cards";
import { FRAME_MODEL_RANK } from "./frames";
import { assertUniqueIds, fileRecordId, KIND_CODES, ms, recordId } from "./ids";
import { type BuildOptions, baseOf, cmpStr, fitList, type MomentIn, msAt, numAt, offsetOf, type RecordFile, strAt, withSome } from "./input";
import { keptWords, type TranscriptIn, transcriptHasNoSpeech, transcriptStamp } from "./segments";
import {
	CHAPTER_RULES,
	type ChapterRecord,
	cardRules,
	type FilePass,
	type FilePassName,
	type FileRecord,
	RECORD_KINDS,
	type RecordKind,
	type SourceRecord,
} from "./types";

/** The file's labels kept (source_vision_index.labels are COCO labels, at most 80 today). */
export const FILE_LABELS_MAX = 200;

export interface ChapterOptions extends BuildOptions {
	/** The file's running time in ms on the whole file: the last caption runs to it. */
	durationMs?: number;
	/** The model of moments that name none (a tab's momentsModel). */
	momentsModel?: string | null;
}

/**
 * The chapters of one file from its moments. Where two picture models
 * described one time, the better one's words are used (FRAME_MODEL_RANK).
 */
export function chaptersOf(file: RecordFile, moments: readonly MomentIn[], opts: ChapterOptions = {}): ChapterRecord[] {
	const offset = offsetOf(opts);
	const best = new Map<number, { row: MomentRow; model?: string }>();
	for (const m of moments) {
		const t = msAt(m, 0, "t_sec", "tSec");
		if (t === undefined) continue;
		const model = strAt(m, "model") ?? (opts.momentsModel || undefined);
		const kind = (strAt(m, "kind") ?? "caption") as MomentKind;
		const caption = strAt(m, "caption");
		if (!caption || (kind !== "caption" && kind !== "scene")) continue;
		const held = best.get(t);
		const rank = (x?: string) => (x ? (FRAME_MODEL_RANK[x] ?? 0) : -1);
		if (held && (rank(held.model) > rank(model) || (rank(held.model) === rank(model) && held.row.kind === "caption"))) continue;
		const end = numAt(m, "t_end_sec", "tEndSec");
		best.set(t, { row: { tSec: t / 1000, tEndSec: end ?? null, kind, caption, setting: strAt(m, "setting") }, model });
	}
	const rows = [...best.values()].sort((a, b) => a.row.tSec - b.row.tSec);
	const durationSec = opts.durationMs !== undefined ? Math.max(0, opts.durationMs - offset) / 1000 : 0;
	const chapters = buildChapters(captionsFromMoments(rows.map((r) => r.row), durationSec));
	const models = new Map<string, number>();
	for (const r of rows) if (r.model) models.set(r.model, (models.get(r.model) ?? 0) + 1);
	const model = [...models].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0]))[0]?.[0];
	const out = chapters.map((ch, i) => {
		const t0 = ms(ch.t0) + offset;
		const t1 = Math.max(t0, ms(ch.t1) + offset);
		const record: ChapterRecord = {
			...baseOf(file, "chapter", recordId(file.key, KIND_CODES.chapter, [t0, t1]), t0, t1, ch.title),
			rules: CHAPTER_RULES,
			ordinal: i + 1,
			n: ch.captions,
		};
		return withSome(record, { model });
	});
	assertUniqueIds(out);
	return out;
}

/** The source_vision_index row's fields the file record reads. */
export interface VisionIndexIn {
	status?: string | null;
	labels?: string[] | null;
	duration_sec?: number | null;
	indexed_at?: string | null;
	moments_status?: string | null;
	moments_model?: string | null;
	speakers_status?: string | null;
	speakers_model?: string | null;
}

export interface FileFacts {
	/** The running time (source_files, in ms), when known; else the index's or the transcript's. */
	durationMs?: number;
	index?: VisionIndexIn | null;
	transcript?: (TranscriptIn & { duration_sec?: number | null }) | null;
	cardBuild?: CardBuildIn | null;
	/** external_media_transcripts.clip_analysis_status and clip_analysis_updated_at. */
	ideas?: { status?: string | null; updated_at?: string | null } | null;
}

/** The file record, from the file's rows and the records built with it (their counts, chapter titles and length). */
export function fileRecordOf(file: RecordFile, facts: FileFacts, records: readonly SourceRecord[] = []): FileRecord {
	const index = facts.index ?? {};
	const transcript = facts.transcript ?? null;
	const noSpeech = !!transcript && transcriptHasNoSpeech(transcript);
	const words = noSpeech ? [] : keptWords(transcript?.words);
	const counts: Partial<Record<RecordKind, number>> = {};
	for (const kind of RECORD_KINDS) {
		const n = records.filter((r) => r.kind === kind).length;
		if (n) counts[kind] = n;
	}
	const lengthMs =
		facts.durationMs ??
		(numAt(index, "duration_sec") !== undefined ? ms(index.duration_sec) : undefined) ??
		(numAt(transcript ?? {}, "duration_sec") !== undefined ? ms(transcript?.duration_sec) : undefined) ??
		records.reduce((most, r) => Math.max(most, r.t1_ms), 0);

	const passes: Partial<Record<FilePassName, FilePass>> = {};
	const pass = (name: FilePassName, fields: Record<string, unknown>) => {
		const p = withSome({} as FilePass, fields);
		if (Object.keys(p).length) passes[name] = p;
	};
	if (transcript) {
		pass("transcript", {
			status: noSpeech ? "skipped" : words.length ? "done" : undefined,
			model: strAt(transcript, "model"),
			stamp: transcriptStamp(words),
			count: words.length,
		});
	}
	const faceModels = new Map<string, number>();
	for (const r of records) if (r.kind === "frame") for (const f of r.faces) if (f.model) faceModels.set(f.model, (faceModels.get(f.model) ?? 0) + 1);
	pass("index", {
		status: strAt(index, "status"),
		model: [...faceModels].sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0]))[0]?.[0],
		count: counts.frame,
		at: strAt(index, "indexed_at"),
	});
	pass("captions", { status: strAt(index, "moments_status"), model: strAt(index, "moments_model") });
	pass("speakers", {
		status: strAt(index, "speakers_status"),
		model: strAt(index, "speakers_model"),
		count: records.filter((r) => r.kind === "person" && r.source === "voice").length || undefined,
	});
	if (facts.cardBuild) {
		const n = cardRulesOfStamp(facts.cardBuild.transcript_stamp);
		pass("cards", {
			status: "done",
			rules: n ? cardRules(n) : undefined,
			stamp: [facts.cardBuild.transcript_stamp, facts.cardBuild.vision_stamp].map((s) => s ?? "").join("|"),
			count: numAt(facts.cardBuild, "cards"),
			at: strAt(facts.cardBuild, "built_at"),
		});
	}
	if (facts.ideas) pass("ideas", { status: strAt(facts.ideas, "status"), count: counts.idea, at: strAt(facts.ideas, "updated_at") });

	const labels = fitList(
		[...new Set((index.labels ?? []).filter((l): l is string => typeof l === "string" && !!l.trim()).map((l) => l.trim().slice(0, 120)))].slice(0, FILE_LABELS_MAX),
	);
	const chapters = records
		.filter((r): r is ChapterRecord => r.kind === "chapter")
		.sort((a, b) => a.t0_ms - b.t0_ms)
		.map((c) => c.text);
	const record: FileRecord = {
		...baseOf(file, "file", fileRecordId(file.key), 0, lengthMs, [...chapters, ...labels].join("\n")),
		labels,
		passes,
		counts,
	};
	return withSome(record, {
		language: strAt(transcript ?? {}, "language"),
		no_speech: noSpeech || undefined,
	});
}
