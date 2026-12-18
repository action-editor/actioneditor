import type { SupabaseClient } from "@supabase/supabase-js";
import { loadEntityTags } from "@/lib/source/vision/entity-tags";
import { type SourceSpan, type VisualEntity, type VisualTextLine, visualBlockFromEvidence } from "@/lib/social/visual-block";

/** The worker's version: read the OCR lines and entity tags straight from Postgres. */
export async function loadVisualBlockFromDb(supabase: SupabaseClient, spans: SourceSpan[]): Promise<string> {
	if (!spans.length) return "";
	const lines: VisualTextLine[] = [];
	const entities: VisualEntity[] = [];
	await Promise.all(
		spans.map(async (span) => {
			const [{ data: rows }, tags] = await Promise.all([
				supabase
					.from("source_text_regions")
					.select("t_sec, text")
					.eq("provider", span.provider)
					.eq("provider_file_id", span.providerFileId)
					.gte("t_sec", span.fromSec)
					.lte("t_sec", span.toSec)
					.not("text", "is", null)
					.limit(200),
				loadEntityTags(supabase, { provider: span.provider, fileId: span.providerFileId, fromSec: span.fromSec, toSec: span.toSec }).catch(() => []),
			]);
			for (const row of (rows ?? []) as Array<{ t_sec: number; text: string | null }>) {
				if (row.text) lines.push({ text: row.text, t0: Number(row.t_sec) || span.fromSec });
			}
			for (const tag of tags) entities.push({ kind: tag.kind, label: tag.label, tSec: tag.tSec });
		}),
	);
	return visualBlockFromEvidence(lines, entities);
}
