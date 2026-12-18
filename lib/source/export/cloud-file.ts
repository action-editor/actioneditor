/**
 * What is saved about one cloud source file, read a section at a time for an
 * export (GET /api/media/export). The browser puts the sections into the
 * same zip a file on This computer exports (lib/source/bundle/format.ts), so
 * one format covers both and a cloud file's export can be imported there.
 *
 * Rows come back in the shapes the browser keeps (`tSec`, `box`, …), without
 * the face and appearance vectors: those live in the source store and are
 * not part of an export.
 *
 * The caller checks reach (`assertFileReachable`) before any section is read:
 * nothing here looks at who is asking, except the transcript, which applies
 * the person's own word edits.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { loadCardLinks, loadFileCards } from "@/lib/cards/store";
import { loadAccessibleSourceTranscript } from "@/lib/mcp/tools/transcripts";
import type { McpToolContext } from "@/lib/mcp/types";
import { fileTranscriptRow } from "@/lib/transcript/file";

export type CloudFileRef = { provider: string; fileId: string; sourceId?: string };

type Row = Record<string, unknown>;

/** Rows in one answer: well under the 4.5 MB a function may return. */
export const CLOUD_EXPORT_PAGE = 4000;

/** Sections answered whole. */
export const CLOUD_EXPORT_WHOLE = ["file", "transcript", "cards", "speakers"] as const;

interface RowSection {
	table: string;
	columns: string;
	/** The file's rows in a fixed order, so pages do not overlap. */
	order: string[];
	fileColumns?: [string, string];
	map: (row: Row) => Row;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const lean = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null && v !== undefined));

/** Sections answered a page at a time, as the rows the browser's index holds. */
export const CLOUD_EXPORT_ROWS: Record<string, RowSection> = {
	faces: {
		table: "source_face_embeddings",
		columns: "id, t_sec, box, model, speaker",
		order: ["t_sec", "id"],
		map: (r) => lean({ tSec: r.t_sec, box: r.box, model: r.model, speaker: r.speaker }),
	},
	appearance: {
		table: "source_appearance_embeddings",
		columns: "id, t_sec, box, model",
		order: ["t_sec", "id"],
		map: (r) => lean({ tSec: r.t_sec, box: r.box, model: r.model }),
	},
	objects: {
		table: "source_object_tags",
		columns: "id, t_sec, label, score, box",
		order: ["t_sec", "id"],
		map: (r) => lean({ tSec: r.t_sec, label: r.label, score: r.score, box: r.box }),
	},
	text: {
		table: "source_text_regions",
		columns: "id, t_sec, t_end_sec, box, score, frame_width, frame_height, text, text_score, source",
		order: ["t_sec", "id"],
		map: (r) =>
			lean({
				tSec: r.t_sec,
				tEndSec: r.t_end_sec,
				box: r.box,
				score: r.score,
				frameWidth: r.frame_width,
				frameHeight: r.frame_height,
				text: r.text,
				textScore: r.text_score,
				source: r.source,
			}),
	},
	tags: {
		table: "source_entity_tags",
		columns: "id, t_sec, kind, label, score, box, source",
		order: ["t_sec", "id"],
		map: (r) => lean({ tSec: r.t_sec, kind: r.kind, label: r.label, score: r.score, box: r.box, source: r.source }),
	},
	moments: {
		table: "source_moments",
		columns: "id, t_sec, t_end_sec, model, kind, caption, setting, action, mood, camera, structured, still_url",
		order: ["t_sec", "id"],
		map: (r) =>
			lean({
				tSec: r.t_sec,
				tEndSec: r.t_end_sec,
				kind: r.kind,
				caption: r.caption,
				setting: r.setting,
				action: r.action,
				mood: r.mood,
				camera: r.camera,
				structured: r.structured,
				stillUrl: r.still_url,
				model: r.model,
			}),
	},
	turns: {
		table: "source_speaker_turns",
		columns: "id, voice, start_sec, end_sec",
		order: ["start_sec", "id"],
		map: (r) => ({ voice: r.voice, startSec: r.start_sec, endSec: r.end_sec }),
	},
	matches: {
		table: "source_character_matches",
		columns: "id, from_cluster_id, to_provider, to_file_id, to_t_sec, score, kind, avatar_id",
		order: ["id"],
		fileColumns: ["from_provider", "from_file_id"],
		map: (r) =>
			lean({
				kind: r.kind,
				person: r.from_cluster_id,
				otherProvider: r.to_provider,
				otherFileId: r.to_file_id,
				otherTSec: r.to_t_sec,
				score: r.score,
				avatarId: r.avatar_id,
			}),
	},
};

export function isCloudExportSection(section: string): boolean {
	return (CLOUD_EXPORT_WHOLE as readonly string[]).includes(section) || section in CLOUD_EXPORT_ROWS;
}

export interface CloudExportAnswer {
	/** A whole section's value. */
	data?: unknown;
	/** A page of a row section. */
	rows?: Row[];
	/** The offset of the next page; null when this was the last. */
	next?: number | null;
}

async function one(supabase: SupabaseClient, table: string, columns: string, ref: CloudFileRef): Promise<Row | null> {
	const { data, error } = await supabase
		.from(table)
		.select(columns)
		.eq("provider", ref.provider)
		.eq("provider_file_id", ref.fileId)
		.limit(1)
		.maybeSingle();
	if (error) throw new Error(`${table}: ${error.message}`);
	return (data as Row | null) ?? null;
}

/** The file's name, size and address as our own records have them, and how far each index got. */
async function fileSection(supabase: SupabaseClient, userId: string, ref: CloudFileRef): Promise<Row> {
	const [vision, segments] = await Promise.all([
		one(
			supabase,
			"source_vision_index",
			"status, labels, duration_sec, indexed_at, error, moments_status, moments_model, moments_error, speakers_status, speakers_model, speakers_error",
			ref,
		),
		one(supabase, "source_segment_index", "status, model, duration_sec, indexed_at, error", ref),
	]);
	const { data } = await supabase
		.from("provider_file_index")
		.select("name, size_bytes, content_type, url")
		.eq("user_id", userId)
		.eq("provider", ref.provider)
		.eq("file_id", ref.fileId)
		.limit(1);
	const row = ((data ?? [])[0] ?? {}) as Row;
	let name = String(row.name ?? "");
	let type = String(row.content_type ?? "");
	const size = num(Number(row.size_bytes ?? Number.NaN));
	const url = String(row.url ?? "");
	if (!name) {
		const transcript = await one(supabase, "external_media_transcripts", "filename, content_type", ref);
		name = String(transcript?.filename ?? "");
		type = type || String(transcript?.content_type ?? "");
	}
	return lean({
		provider: ref.provider,
		fileId: ref.fileId,
		name,
		size,
		type,
		url,
		durationSec: num(vision?.duration_sec) ?? num(segments?.duration_sec),
		vision,
		segments,
	});
}

/** The transcript as saved, the person's own word edits, and the file's clip ideas. */
async function transcriptSection(supabase: SupabaseClient, userId: string, ref: CloudFileRef): Promise<Row> {
	const ctx = { supabase, userId } as unknown as McpToolContext;
	let loaded: Awaited<ReturnType<typeof loadAccessibleSourceTranscript>> | null = null;
	try {
		loaded = await loadAccessibleSourceTranscript(ctx, ref.provider, ref.fileId, ref.sourceId);
	} catch (e) {
		// No transcript, or one this person may not read: the export goes on without it.
		const status = (e as { status?: number }).status;
		if (status !== 404 && status !== 403) throw e;
	}
	const json = loaded?.row?.transcript_json;
	const { data, error } = await fileTranscriptRow(supabase, { provider: ref.provider, fileId: loaded?.ownerFileId ?? ref.fileId }, "clip_analysis_json");
	if (error) throw new Error(`external_media_transcripts: ${error.message}`);
	const clipIdeas: unknown = (data as Row | null)?.clip_analysis_json ?? null;
	return {
		transcript: json && typeof json === "object" ? json : null,
		text: loaded?.row?.transcript_text ?? null,
		edits: loaded?.overlay?.length ? loaded.overlay : null,
		language: loaded?.language ?? null,
		model: loaded?.model ?? null,
		clipIdeas,
	};
}

/** One section of a file's saved data. The caller has already checked that the person reaches the file. */
export async function cloudFileExportSection(
	supabase: SupabaseClient,
	userId: string,
	ref: CloudFileRef,
	section: string,
	offset = 0,
): Promise<CloudExportAnswer> {
	if (section === "file") return { data: await fileSection(supabase, userId, ref) };
	if (section === "transcript") return { data: await transcriptSection(supabase, userId, ref) };
	if (section === "cards") {
		const file = { provider: ref.provider, fileId: ref.fileId };
		const [cards, links, build] = await Promise.all([
			loadFileCards(supabase, file),
			loadCardLinks(supabase, file),
			supabase.from("source_card_builds").select("refined_at").eq("provider", ref.provider).eq("provider_file_id", ref.fileId).maybeSingle(),
		]);
		// `refined`: a model has checked where the speech cards are cut.
		return { data: { cards, links, refined: !!(build.data as Row | null)?.refined_at } };
	}
	if (section === "speakers") {
		const { data, error } = await supabase
			.from("source_speakers")
			.select("voice, seconds, votes, clips, model")
			.eq("provider", ref.provider)
			.eq("provider_file_id", ref.fileId)
			.order("voice");
		if (error) throw new Error(`source_speakers: ${error.message}`);
		return { data: data ?? [] };
	}
	const spec = CLOUD_EXPORT_ROWS[section];
	if (!spec) throw new Error(`Unknown section: ${section}`);
	const from = Math.max(0, Math.floor(offset) || 0);
	const [providerColumn, fileColumn] = spec.fileColumns ?? ["provider", "provider_file_id"];
	let query = supabase.from(spec.table).select(spec.columns).eq(providerColumn, ref.provider).eq(fileColumn, ref.fileId);
	for (const column of spec.order) query = query.order(column);
	const { data, error } = await query.range(from, from + CLOUD_EXPORT_PAGE - 1);
	if (error) throw new Error(`${spec.table}: ${error.message}`);
	const rows = ((data ?? []) as unknown as Row[]).map(spec.map);
	return { rows, next: rows.length === CLOUD_EXPORT_PAGE ? from + CLOUD_EXPORT_PAGE : null };
}
