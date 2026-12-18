/**
 * On-screen text from the vision index: where each line is, how long it is
 * up, and what it says. Boxes are in the indexed frame's pixels; callers
 * scale to their own frame size.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { VISION_READ_STATUSES } from "./persist";

export type StoredTextRegion = {
	/** index: PP-OCR with a box; vlm: a describe's on-screen text, no box (includeUnboxed). Absent on rows built client-side. */
	source?: "index" | "vlm";
	tSec: number;
	/** End of the span. Null on rows from the first pass (one still each). */
	tEndSec: number | null;
	x: number;
	y: number;
	width: number;
	height: number;
	score: number;
	frameWidth: number;
	frameHeight: number;
	text: string | null;
	textScore: number | null;
};

const PAGE_ROWS = 1000;

/**
 * True when the file has a readable vision index (done, or running with a
 * chunk saved). One row per file whoever made it: a colleague's index of a
 * shared file counts. Who may read the file is the caller's check
 * (assertFileReachable), made before this.
 */
async function indexReadable(
	supabase: SupabaseClient,
	provider: string,
	fileId: string,
): Promise<boolean> {
	const { data: index } = await supabase
		.from("source_vision_index")
		.select("status, moments_status")
		.eq("provider", provider)
		.eq("provider_file_id", fileId)
		.maybeSingle();
	return Boolean(
		index &&
			((VISION_READ_STATUSES as readonly string[]).includes(String(index.status)) ||
				(VISION_READ_STATUSES as readonly string[]).includes(String(index.moments_status ?? ""))),
	);
}

function numOrNull(v: unknown): number | null {
	const n = Number(v);
	return v == null || !Number.isFinite(n) ? null : n;
}

/**
 * Text spans for one source file that overlap `fromSec`..`toSec` (source
 * clock). Empty with indexed false when the file has no readable index.
 * Reads any user's index of the file: callers check that the caller may
 * read the file first (assertFileReachable), so a guessed id is a 404
 * there, not a read here.
 */
export async function loadTextRegions(
	supabase: SupabaseClient,
	opts: {
		/** Who asked. The index is the file's, not this user's. */
		userId: string;
		provider: string;
		fileId: string;
		fromSec?: number;
		toSec?: number;
		/** Case-insensitive substring match on what the text says. */
		query?: string;
		/**
		 * Also the lines a describe read (source vlm): text with a time but no
		 * box. Off by default, so the reframe and overlay readers that place by
		 * box never see one.
		 */
		includeUnboxed?: boolean;
	},
): Promise<{ indexed: boolean; regions: StoredTextRegion[] }> {
	if (!(await indexReadable(supabase, opts.provider, opts.fileId))) {
		return { indexed: false, regions: [] };
	}
	const regions: StoredTextRegion[] = [];
	for (let from = 0; ; from += PAGE_ROWS) {
		let q = supabase
			.from("source_text_regions")
			.select("t_sec, t_end_sec, box, score, frame_width, frame_height, text, text_score, source")
			.eq("provider", opts.provider)
			.eq("provider_file_id", opts.fileId);
		if (!opts.includeUnboxed) q = q.not("box", "is", null);
		if (Number.isFinite(opts.toSec)) q = q.lte("t_sec", opts.toSec as number);
		if (Number.isFinite(opts.fromSec)) {
			const f = opts.fromSec as number;
			q = q.or(`t_end_sec.gte.${f},and(t_end_sec.is.null,t_sec.gte.${f})`);
		}
		const needle = opts.query?.trim();
		if (needle) q = q.ilike("text", `%${needle.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
		const { data, error } = await q.order("t_sec").range(from, from + PAGE_ROWS - 1);
		if (error) throw new Error(error.message);
		for (const r of data ?? []) {
			const box = (r.box ?? {}) as Record<string, unknown>;
			regions.push({
				source: r.source === "vlm" ? "vlm" : "index",
				tSec: Number(r.t_sec) || 0,
				tEndSec: numOrNull(r.t_end_sec),
				x: Number(box.x) || 0,
				y: Number(box.y) || 0,
				width: Number(box.width) || 0,
				height: Number(box.height) || 0,
				score: Number(r.score) || 0,
				frameWidth: Number(r.frame_width) || 0,
				frameHeight: Number(r.frame_height) || 0,
				text: typeof r.text === "string" ? r.text : null,
				textScore: numOrNull(r.text_score),
			});
		}
		if ((data?.length ?? 0) < PAGE_ROWS) break;
	}
	return { indexed: true, regions };
}
