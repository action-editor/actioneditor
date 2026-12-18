/**
 * Named people, logos, and products seen in a source, with a time. Written
 * from a `media_understand objects` pass (or by hand through
 * `source_tag_entities`) and read at clip time, so "a shot with Elon Musk" or
 * "the FOLDHOME logo" is a query over `source_entity_tags`, not a prompt.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";

export type EntityKind = "person" | "logo" | "product";

export interface EntityTag {
	tSec: number;
	kind: EntityKind;
	label: string;
	score: number;
}

const KINDS = new Set<EntityKind>(["person", "logo", "product"]);
const MAX_TAGS = 5000;
const TAG_PAGE = 1000;

export function sanitizeEntityTags(rows: unknown): EntityTag[] {
	if (!Array.isArray(rows)) return [];
	const out: EntityTag[] = [];
	for (const raw of rows) {
		if (!raw || typeof raw !== "object") continue;
		const r = raw as Record<string, unknown>;
		const kind = String(r.kind ?? "").toLowerCase() as EntityKind;
		const label = typeof r.label === "string" ? r.label.trim().slice(0, 120) : "";
		const tSec = Number(r.tSec ?? r.t_sec);
		if (!KINDS.has(kind) || !label || !Number.isFinite(tSec) || tSec < 0) continue;
		const score = Number(r.score);
		out.push({ tSec, kind, label, score: Number.isFinite(score) ? Math.max(0, Math.min(1, score)) : 0.5 });
		if (out.length >= MAX_TAGS) break;
	}
	return out;
}

/** Replace the tags for a file (or append when `replace` is false). */
export async function persistEntityTags(
	supabase: SupabaseClient,
	opts: { provider: string; fileId: string; tags: EntityTag[]; replace?: boolean },
): Promise<number> {
	const tags = sanitizeEntityTags(opts.tags);
	if (opts.replace !== false) {
		// The caller's tags only: what a describe named (source vlm,
		// lib/source/vision/moments.ts) stays.
		await supabase
			.from("source_entity_tags")
			.delete()
			.eq("provider", opts.provider)
			.eq("provider_file_id", opts.fileId)
			.neq("source", "vlm");
	}
	if (tags.length) {
		const { error } = await supabase.from("source_entity_tags").insert(
			tags.map((t) => ({
				provider: opts.provider,
				provider_file_id: opts.fileId,
				t_sec: t.tSec,
				kind: t.kind,
				label: t.label,
				score: t.score,
			})),
		);
		if (error) throw new Error(error.message);
	}
	// The frames' names follow (a replace with none removes them).
	if (tags.length || opts.replace !== false) {
		await recordsAfterPass(supabase, [{ provider: opts.provider, fileId: opts.fileId }], "names");
	}
	return tags.length;
}

/** Tags for one file, optionally one kind or a label substring. Sorted by time. */
export async function loadEntityTags(
	supabase: SupabaseClient,
	opts: { provider: string; fileId: string; kind?: EntityKind; query?: string; fromSec?: number; toSec?: number },
): Promise<EntityTag[]> {
	const rows: Array<{ t_sec: unknown; kind: unknown; label: unknown; score: unknown }> = [];
	for (let from = 0; from < MAX_TAGS; from += TAG_PAGE) {
		let q = supabase
			.from("source_entity_tags")
			.select("t_sec, kind, label, score")
			.eq("provider", opts.provider)
			.eq("provider_file_id", opts.fileId);
		if (opts.kind) q = q.eq("kind", opts.kind);
		if (opts.query?.trim()) q = q.ilike("label", `%${opts.query.trim().replace(/[%_]/g, "")}%`);
		if (opts.fromSec != null) q = q.gte("t_sec", opts.fromSec);
		if (opts.toSec != null) q = q.lte("t_sec", opts.toSec);
		const { data, error } = await q.order("t_sec", { ascending: true }).range(from, from + TAG_PAGE - 1);
		if (error) throw new Error(error.message);
		rows.push(...(data ?? []));
		if ((data ?? []).length < TAG_PAGE) break;
	}
	return sanitizeEntityTags(rows.map((r) => ({ tSec: r.t_sec, kind: r.kind, label: r.label, score: r.score })));
}
