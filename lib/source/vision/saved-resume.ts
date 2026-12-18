/**
 * lib/source/vision/saved-resume.ts — where a vision pass over a file got to,
 * read from what the database holds for that file, not from the job row.
 *
 * A job's own running result (`doneFiles`, `doneWindows`, `doneStills`...)
 * lives only on that row: a box that adopts the running row gets it
 * (orphanSaladJobs), but a retry, a job re-queued by hand, or a fresh press on
 * the same files is a new row with none of it, and started every file again.
 * This reads the per-file state instead, so whichever row carries the files,
 * the machine handed it skips what is finished and picks the file in flight
 * up where its saved rows end:
 *
 * - source_index_vision: `source_vision_index.status = done` finishes a file;
 *   `index_reach` (written by noteVisionIndexReach as a box saves) says how far
 *   its stills and OCR reached, and `complete` once the box finished the file
 *   but the job had not ended yet.
 * - source_index_segments: `source_segment_index.status = done` finishes a
 *   file; otherwise the window starts already in source_segment_embeddings
 *   for the pass's model are skipped.
 * - source_index_speakers: `speakers_status` done or skipped finishes a file
 *   (a file's voices are saved whole).
 * - Moments resume from their saved rows on their own (/api/worker/moments).
 *
 * A reindex (`__reindex`, lib/source/vision/reindex.ts) runs over finished
 * files on purpose, so for it only what was written since the job was created
 * counts; speakers keep no time and are never skipped for a reindex. A face
 * re-index (lib/source/vision/face-reindex.ts) gets only its text skip.
 *
 * The result has the shape the boxes already read as `args.resume`
 * (lib/fleet/vision-replica.ts VisionResume; workers/ai-image-video/src/vision-dispatch.mjs).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { VisionResume } from "@/lib/fleet/vision-replica";
import { faceReindexResume, isFaceReindexJob } from "./face-reindex";
import { reindexToken } from "./reindex";

/** The passes this reads saved state for. */
export const SAVED_RESUME_TOOLS: readonly string[] = [
	"source_index_vision",
	"source_index_segments",
	"source_index_speakers",
];

/** The segment pass embeds with CLIP on a box as in a tab (workers/ai-image-video/src/segment-embed.mjs). */
export const BOX_SEGMENT_MODEL = "clip_vit_b32";

/** Window starts read per page, and pages per file (a 3 h file at 4 s windows is 2,700). */
const WINDOW_PAGE = 1000;
const WINDOW_MAX_PAGES = 5;

type FileRef = { provider: string; fileId: string };

/** How far a box's index of one file reached, as stored on its source_vision_index row. */
export interface VisionIndexReach {
	stills?: number | null;
	text?: number | null;
	counts?: Record<string, number> | null;
	/** The box finished the file; the job had not ended, so status is not done yet. */
	complete?: boolean;
	/** When this was written (ISO), for a reindex's "since". */
	at?: string;
	jobId?: string;
}

const key = (f: FileRef) => `${f.provider}::${f.fileId}`;

export function jobFileRefs(args: Record<string, unknown> | null | undefined): FileRef[] {
	const files = (args as { files?: unknown } | null)?.files;
	if (!Array.isArray(files)) return [];
	const seen = new Set<string>();
	const out: FileRef[] = [];
	for (const raw of files) {
		const f = raw as { provider?: unknown; fileId?: unknown } | null;
		const provider = typeof f?.provider === "string" ? f.provider.trim() : "";
		const fileId = typeof f?.fileId === "string" ? f.fileId.trim() : "";
		if (!provider || !fileId) continue;
		const k = `${provider}::${fileId}`;
		if (seen.has(k)) continue;
		seen.add(k);
		out.push({ provider, fileId });
	}
	return out;
}

/** Written at or after `since` (both ISO or epoch ms); everything counts without a `since`. */
function since(at: unknown, sinceMs: number | null): boolean {
	if (sinceMs == null) return true;
	const t = typeof at === "string" ? Date.parse(at) : Number.NaN;
	return Number.isFinite(t) && t >= sinceMs;
}

function finiteOrNull(n: unknown): number | null {
	return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}

function countsOf(raw: unknown): Record<string, number> | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const out: Record<string, number> = {};
	for (const [name, n] of Object.entries(raw as Record<string, unknown>)) {
		const v = finiteOrNull(n);
		if (v != null) out[name] = v;
	}
	return Object.keys(out).length ? out : null;
}

/** A stored `index_reach`, or null when it is not one. */
export function parseVisionIndexReach(raw: unknown): VisionIndexReach | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const reach: VisionIndexReach = {
		stills: finiteOrNull(r.stills),
		text: finiteOrNull(r.text),
		counts: countsOf(r.counts),
		complete: r.complete === true,
		...(typeof r.at === "string" ? { at: r.at } : {}),
		...(typeof r.jobId === "string" ? { jobId: r.jobId } : {}),
	};
	if (!reach.complete && reach.stills == null && reach.text == null) return null;
	return reach;
}

/** The two resumes as one: every finished file, and the further point inside each file. */
export function mergeVisionResume(a: VisionResume | null, b: VisionResume | null): VisionResume | null {
	if (!a) return b;
	if (!b) return a;
	const files = new Map<string, FileRef>();
	for (const f of [...a.files, ...b.files]) files.set(key(f), { provider: f.provider, fileId: f.fileId });
	const windows: Record<string, number[]> = {};
	for (const src of [a.windows, b.windows]) {
		for (const [k, list] of Object.entries(src ?? {})) {
			windows[k] = [...new Set([...(windows[k] ?? []), ...list])].sort((x, y) => x - y);
		}
	}
	const furthest = (x?: Record<string, number>, y?: Record<string, number>) => {
		const out: Record<string, number> = { ...(x ?? {}) };
		for (const [k, n] of Object.entries(y ?? {})) out[k] = Math.max(out[k] ?? n, n);
		return out;
	};
	const stills = furthest(a.stills, b.stills);
	const text = furthest(a.text, b.text);
	// Counts go with the reach they were counted at: keep the side whose stills reach further.
	const counts: Record<string, Record<string, number>> = { ...(a.counts ?? {}) };
	for (const [k, c] of Object.entries(b.counts ?? {})) {
		if (!counts[k] || (b.stills?.[k] ?? -1) >= (a.stills?.[k] ?? -1)) counts[k] = c;
	}
	return {
		files: [...files.values()],
		...(Object.keys(windows).length ? { windows } : {}),
		...(Object.keys(stills).length ? { stills } : {}),
		...(Object.keys(text).length ? { text } : {}),
		...(Object.keys(counts).length ? { counts } : {}),
	};
}

/** Drop a finished file's in-file points: the box skips the file whole. */
function tidy(resume: VisionResume): VisionResume | null {
	const done = new Set(resume.files.map(key));
	const pick = <T>(m?: Record<string, T>) => {
		if (!m) return undefined;
		const out = Object.fromEntries(Object.entries(m).filter(([k]) => !done.has(k)));
		return Object.keys(out).length ? out : undefined;
	};
	const windows = pick(resume.windows);
	const stills = pick(resume.stills);
	const text = pick(resume.text);
	const counts = pick(resume.counts);
	if (!resume.files.length && !windows && !stills && !text) return null;
	return {
		files: resume.files,
		...(windows ? { windows } : {}),
		...(stills ? { stills } : {}),
		...(text ? { text } : {}),
		...(counts ? { counts } : {}),
	};
}

export interface SavedResumeInput {
	tool: string;
	args: Record<string, unknown> | null | undefined;
	/** The job's created_at (ISO or epoch ms): a reindex counts only what was written since. */
	createdAt?: string | number | null;
	/** The segment model this runner embeds with; CLIP when omitted. */
	segmentModel?: string;
	/**
	 * Finished files only, no point inside a file: the listing a tab or a
	 * box's Chrome page polls stays one small read (packages/actioneditor-editor/
	 * services/mcp-relay-handlers.ts splitResumedTabFiles). The page asks for
	 * the point inside a file once, when it starts that file
	 * (app/api/source-vision/persist `resumeFor`).
	 */
	filesOnly?: boolean;
}

/**
 * What the database holds for this job's files, as `args.resume`. Null when
 * nothing is saved, the tool has no saved state, or a read fails (the job then
 * runs as it would have).
 */
export async function loadSavedVisionResume(
	supabase: SupabaseClient,
	input: SavedResumeInput,
): Promise<VisionResume | null> {
	if (!SAVED_RESUME_TOOLS.includes(input.tool)) return null;
	const files = jobFileRefs(input.args);
	if (!files.length) return null;
	// A face re-index (face-reindex.ts) reads no text, and skips no file and no
	// still: what the database holds is the earlier model's or another job's,
	// and every face it removes must have been found again by this one.
	if (input.tool === "source_index_vision" && isFaceReindexJob(input.args)) {
		return input.filesOnly ? null : faceReindexResume(input.args);
	}
	const reindex = reindexToken(input.args) != null;
	const created =
		typeof input.createdAt === "number"
			? input.createdAt
			: typeof input.createdAt === "string"
				? Date.parse(input.createdAt)
				: Number.NaN;
	// A reindex with no readable start counts nothing saved: it runs every file.
	if (reindex && !Number.isFinite(created)) return null;
	const sinceMs = reindex ? created : null;
	const wanted = new Set(files.map(key));
	const fileIds = [...new Set(files.map((f) => f.fileId))];
	try {
		if (input.tool === "source_index_segments") {
			return await segmentResume(
				supabase,
				files,
				wanted,
				fileIds,
				sinceMs,
				input.segmentModel ?? BOX_SEGMENT_MODEL,
				input.filesOnly === true,
			);
		}
		const { data, error } = await supabase
			.from("source_vision_index")
			.select("provider, provider_file_id, status, indexed_at, index_reach, speakers_status")
			.in("provider_file_id", fileIds);
		if (error) return null;
		const done: FileRef[] = [];
		const stills: Record<string, number> = {};
		const text: Record<string, number> = {};
		const counts: Record<string, Record<string, number>> = {};
		for (const row of (data ?? []) as Array<Record<string, unknown>>) {
			const ref = { provider: String(row.provider), fileId: String(row.provider_file_id) };
			const k = key(ref);
			if (!wanted.has(k)) continue;
			if (input.tool === "source_index_speakers") {
				const s = String(row.speakers_status ?? "none");
				if (!reindex && (s === "done" || s === "skipped")) done.push(ref);
				continue;
			}
			if (row.status === "done" && since(row.indexed_at, sinceMs)) {
				done.push(ref);
				continue;
			}
			const reach = parseVisionIndexReach(row.index_reach);
			if (!reach || !since(reach.at, sinceMs)) continue;
			if (reach.complete) {
				done.push(ref);
				continue;
			}
			if (input.filesOnly) continue;
			if (reach.stills != null) stills[k] = reach.stills;
			if (reach.text != null) text[k] = reach.text;
			if (reach.counts) counts[k] = reach.counts;
		}
		return tidy({
			files: done,
			...(Object.keys(stills).length ? { stills } : {}),
			...(Object.keys(text).length ? { text } : {}),
			...(Object.keys(counts).length ? { counts } : {}),
		});
	} catch {
		return null;
	}
}

async function segmentResume(
	supabase: SupabaseClient,
	files: FileRef[],
	wanted: Set<string>,
	fileIds: string[],
	sinceMs: number | null,
	model: string,
	filesOnly: boolean,
): Promise<VisionResume | null> {
	const { data, error } = await supabase
		.from("source_segment_index")
		.select("provider, provider_file_id, status, indexed_at")
		.in("provider_file_id", fileIds);
	if (error) return null;
	const done: FileRef[] = [];
	const doneKeys = new Set<string>();
	for (const row of (data ?? []) as Array<Record<string, unknown>>) {
		const ref = { provider: String(row.provider), fileId: String(row.provider_file_id) };
		if (!wanted.has(key(ref))) continue;
		if (row.status === "done" && since(row.indexed_at, sinceMs)) {
			done.push(ref);
			doneKeys.add(key(ref));
		}
	}
	// The windows a file not yet done already has, in this pass's model.
	const windows: Record<string, number[]> = {};
	for (const f of files) {
		if (filesOnly || doneKeys.has(key(f))) continue;
		const starts: number[] = [];
		for (let page = 0; page < WINDOW_MAX_PAGES; page++) {
			let q = supabase
				.from("source_segment_embeddings")
				.select("t0")
				.eq("provider", f.provider)
				.eq("provider_file_id", f.fileId)
				.eq("model", model);
			if (sinceMs != null) q = q.gte("created_at", new Date(sinceMs).toISOString());
			const { data: rows, error: rowsError } = await q
				.order("t0", { ascending: true })
				.range(page * WINDOW_PAGE, page * WINDOW_PAGE + WINDOW_PAGE - 1);
			if (rowsError) return null;
			for (const r of (rows ?? []) as Array<{ t0: unknown }>) {
				const t0 = Number(r.t0);
				if (Number.isFinite(t0)) starts.push(t0);
			}
			if ((rows ?? []).length < WINDOW_PAGE) break;
		}
		if (starts.length) windows[key(f)] = [...new Set(starts)];
	}
	return tidy({ files: done, ...(Object.keys(windows).length ? { windows } : {}) });
}

/**
 * `args` with `resume` widened by what the database holds for the files:
 * the row's own resume (an adopter's) and the saved state, merged.
 */
export async function withSavedVisionResume(
	supabase: SupabaseClient,
	input: SavedResumeInput,
): Promise<{ args: Record<string, unknown>; resume: VisionResume | null }> {
	const args = (input.args ?? {}) as Record<string, unknown>;
	const saved = await loadSavedVisionResume(supabase, input);
	if (!saved) return { args, resume: (args.resume as VisionResume | undefined) ?? null };
	const own = args.resume && typeof args.resume === "object" ? (args.resume as VisionResume) : null;
	const merged = mergeVisionResume(own && Array.isArray(own.files) ? own : null, saved);
	const resume = merged ? tidy(merged) : null;
	return { args: resume ? { ...args, resume } : args, resume };
}

/**
 * Store how far a box's index of each file reached, from the running result it
 * PATCHes after each saved chunk (`doneStills`, `doneText`, `doneCounts`), and
 * mark a file complete once it is in `doneFiles`. Only on rows not yet done.
 */
export async function noteVisionIndexReach(
	supabase: SupabaseClient,
	jobId: string,
	result: unknown,
	now = new Date(),
): Promise<void> {
	if (!result || typeof result !== "object" || Array.isArray(result)) return;
	const r = result as {
		partial?: unknown;
		doneFiles?: unknown;
		doneStills?: unknown;
		doneText?: unknown;
		doneCounts?: unknown;
	};
	if (r.partial !== true) return;
	const at = now.toISOString();
	const notes = new Map<string, VisionIndexReach & { ref: FileRef }>();
	const note = (k: string) => {
		const [provider, ...rest] = k.split("::");
		const fileId = rest.join("::");
		if (!provider || !fileId) return null;
		let n = notes.get(k);
		if (!n) {
			n = { ref: { provider, fileId }, at, jobId };
			notes.set(k, n);
		}
		return n;
	};
	for (const f of Array.isArray(r.doneFiles) ? r.doneFiles : []) {
		const ref = f as { provider?: unknown; fileId?: unknown };
		if (typeof ref?.provider !== "string" || typeof ref?.fileId !== "string") continue;
		const n = note(`${ref.provider}::${ref.fileId}`);
		if (n) n.complete = true;
	}
	const seconds = (raw: unknown, field: "stills" | "text") => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
			const n = finiteOrNull(v);
			if (n == null) continue;
			const entry = note(k);
			if (entry) entry[field] = n;
		}
	};
	seconds(r.doneStills, "stills");
	seconds(r.doneText, "text");
	if (r.doneCounts && typeof r.doneCounts === "object" && !Array.isArray(r.doneCounts)) {
		for (const [k, raw] of Object.entries(r.doneCounts as Record<string, unknown>)) {
			const c = countsOf(raw);
			const entry = c ? note(k) : null;
			if (entry && c) entry.counts = c;
		}
	}
	if (!notes.size) return;
	// One read for every file named: a doneFiles list repeats each finished
	// file on every PATCH, and a file already done or marked complete needs
	// no write.
	const { data, error } = await supabase
		.from("source_vision_index")
		.select("provider, provider_file_id, status, index_reach")
		.in("provider_file_id", [...new Set([...notes.values()].map((n) => n.ref.fileId))]);
	if (error) return;
	const rows = new Map(
		((data ?? []) as Array<Record<string, unknown>>).map((row) => [
			`${row.provider}::${row.provider_file_id}`,
			row,
		]),
	);
	for (const [k, n] of notes) {
		const row = rows.get(k);
		// No row yet: the chunk that makes it has not landed, and a reach with
		// no rows behind it must not be kept.
		if (!row || row.status === "done") continue;
		const { ref, ...reach } = n;
		const prior = parseVisionIndexReach(row.index_reach);
		if (reach.stills == null && reach.text == null) {
			// Only `complete`: keep the point the file reached, and skip a file
			// already marked.
			if (prior?.complete) continue;
			reach.stills = prior?.stills ?? null;
			reach.text = prior?.text ?? null;
			reach.counts = prior?.counts ?? null;
		}
		await supabase
			.from("source_vision_index")
			.update({ index_reach: reach })
			.eq("provider", ref.provider)
			.eq("provider_file_id", ref.fileId)
			.neq("status", "done");
	}
}
