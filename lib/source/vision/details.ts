/**
 * Reads a file's vision rows for the source previewer. No embedding column is
 * ever selected: the previewer shows what was seen, and a file's vectors would
 * be megabytes of numbers nobody reads.
 *
 * The index tables have no owner column, so the route checks that the caller
 * may read the file (assertFileReachable) before calling anything here.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { storeReaderWanted } from "@/lib/source/store/read-flags";
import {
	buildVisionOverview,
	type DetailFace,
	type DetailObject,
	type DetailTag,
	type DetailText,
	type VisionDetailRows,
	type VisionOverview,
	type VisionPassStatus,
	trimOverview,
} from "./details-shape";
import { faceOfRow, lookOfRow, MOMENT_LOOKBACK_SEC, objectOfRow, textOfRegion, WINDOW_TABLE_ROWS, windowInOrder } from "./details-window";
import { loadEntityTags } from "./entity-tags";
import { listMoments } from "./moments";
import { VISION_READ_STATUSES } from "./persist";
import { listSegmentStatuses } from "./segments";
import { readSpeakerTurns } from "./speakers";
import { loadTextRegions } from "./text-regions";

const PAGE_ROWS = 1000;
/** Most rows read from one table, far past any real file: a guard, not a limit anyone meets. */
const MAX_TABLE_ROWS = WINDOW_TABLE_ROWS;
/** Vercel stops a response at 4.5 MB. */
const MAX_OVERVIEW_BYTES = 4_000_000;

export const FACE_COLUMNS = "t_sec, box, speaker";
export const OBJECT_COLUMNS = "t_sec, label, score, box";
export const APPEARANCE_COLUMNS = "t_sec, box";

export type VisionFileRef = { provider: string; fileId: string };
export type VisionWindow = { fromSec?: number; toSec?: number };

async function readPages(
	supabase: SupabaseClient,
	table: string,
	columns: string,
	ref: VisionFileRef,
	window: VisionWindow,
): Promise<Array<Record<string, unknown>>> {
	const rows: Array<Record<string, unknown>> = [];
	for (let from = 0; from < MAX_TABLE_ROWS; from += PAGE_ROWS) {
		let q = supabase
			.from(table)
			.select(columns)
			.eq("provider", ref.provider)
			.eq("provider_file_id", ref.fileId);
		if (window.fromSec != null) q = q.gte("t_sec", window.fromSec);
		if (window.toSec != null) q = q.lte("t_sec", window.toSec);
		const { data, error } = await q.order("t_sec").range(from, from + PAGE_ROWS - 1);
		if (error) throw new Error(error.message);
		const page = (data ?? []) as unknown as Array<Record<string, unknown>>;
		rows.push(...page);
		if (page.length < PAGE_ROWS) break;
	}
	return rows;
}

async function readFaces(
	supabase: SupabaseClient,
	ref: VisionFileRef,
	window: VisionWindow,
): Promise<DetailFace[]> {
	const rows = await readPages(supabase, "source_face_embeddings", FACE_COLUMNS, ref, window);
	return rows.map(faceOfRow);
}

async function readAppearance(
	supabase: SupabaseClient,
	ref: VisionFileRef,
	window: VisionWindow,
): Promise<DetailFace[]> {
	const rows = await readPages(supabase, "source_appearance_embeddings", APPEARANCE_COLUMNS, ref, window);
	return rows.map(lookOfRow);
}

async function readObjects(
	supabase: SupabaseClient,
	ref: VisionFileRef,
	window: VisionWindow,
): Promise<DetailObject[]> {
	const rows = await readPages(supabase, "source_object_tags", OBJECT_COLUMNS, ref, window);
	return rows.map(objectOfRow);
}

async function readRows(
	supabase: SupabaseClient,
	userId: string,
	ref: VisionFileRef,
	window: VisionWindow,
): Promise<VisionDetailRows & { frame: { width: number; height: number } | null }> {
	const [faces, objects, textOut, tags, moments] = await Promise.all([
		readFaces(supabase, ref, window),
		readObjects(supabase, ref, window),
		loadTextRegions(supabase, { userId, ...ref, ...window, includeUnboxed: true }),
		loadEntityTags(supabase, { ...ref, ...window }),
		listMoments(supabase, {
			...ref,
			...(window.fromSec != null ? { fromSec: Math.max(0, window.fromSec - MOMENT_LOOKBACK_SEC) } : {}),
			...(window.toSec != null ? { toSec: window.toSec } : {}),
		}),
	]);
	const framed = textOut.regions.find((r) => r.frameWidth > 0 && r.frameHeight > 0);
	const text: DetailText[] = textOut.regions.map(textOfRegion);
	return {
		faces,
		objects,
		text,
		tags: tags as DetailTag[],
		moments,
		frame: framed ? { width: framed.frameWidth, height: framed.frameHeight } : null,
	};
}

async function readStatus(
	supabase: SupabaseClient,
	ref: VisionFileRef,
): Promise<{ status: VisionPassStatus; durationSec: number | null }> {
	const [{ data: index }, segments] = await Promise.all([
		supabase
			.from("source_vision_index")
			.select("status, moments_status, speakers_status, duration_sec")
			.eq("provider", ref.provider)
			.eq("provider_file_id", ref.fileId)
			.maybeSingle(),
		listSegmentStatuses(supabase, [ref]),
	]);
	const duration = Number(index?.duration_sec);
	return {
		status: {
			index: String(index?.status ?? "none"),
			moments: String(index?.moments_status ?? "none"),
			segments: segments.get(`${ref.provider}::${ref.fileId}`) ?? "none",
			speakers: String(index?.speakers_status ?? "none"),
		},
		durationSec: Number.isFinite(duration) && duration > 0 ? duration : null,
	};
}

/** The whole file, summarized: what the timeline and Whole video read. */
export async function loadVisionOverview(
	supabase: SupabaseClient,
	userId: string,
	ref: VisionFileRef,
): Promise<VisionOverview> {
	const [rows, { status, durationSec }, turns] = await Promise.all([
		readRows(supabase, userId, ref, {}),
		readStatus(supabase, ref),
		readSpeakerTurns(supabase, ref, {}),
	]);
	return trimOverview(buildVisionOverview({ ...rows, turns, status, durationSec }), MAX_OVERVIEW_BYTES);
}

/**
 * Every row in one time window, boxes included: what This moment and the
 * video's boxes read. Each list in one order of what its rows show
 * (details-window.ts windowInOrder), whichever order the database gave rows
 * of one time in. With SOURCE_STORE_READ naming details it is answered from
 * the file's frame and person records when they are current
 * (lib/source/store/readers.ts visionWindowFromStore); with
 * SOURCE_STORE_READ_SHADOW from rows and compared with them after the reply.
 */
export async function loadVisionWindow(
	supabase: SupabaseClient,
	userId: string,
	ref: VisionFileRef,
	window: { fromSec: number; toSec: number },
): Promise<VisionDetailRows> {
	const rows = async (): Promise<VisionDetailRows> => {
		const [{ faces, objects, text, tags, moments }, appearance, turns] = await Promise.all([
			readRows(supabase, userId, ref, window),
			readAppearance(supabase, ref, window),
			readSpeakerTurns(supabase, ref, window),
		]);
		return windowInOrder({ faces, objects, text, tags, moments, appearance, turns });
	};
	if (!storeReaderWanted("details")) return rows();
	const [{ Fallback, readThrough }, { visionWindowFromStore }, items, { detailsAnswer }] = await Promise.all([
		import("@/lib/source/store/read"),
		import("@/lib/source/store/readers"),
		import("@/lib/source/store/baselines/details"),
		import("@/lib/source/store/baselines/shapes"),
	]);
	// The index row as the records' check read it (changedAt runs first): whether its on-screen text may be read.
	let index: VisionIndexState | null | undefined;
	const answer = (r: VisionDetailRows) => detailsAnswer(items.detailItemsOfWindow(r), window.fromSec, window.toSec);
	return readThrough<VisionDetailRows>({
		reader: "details",
		db: supabase,
		userId,
		file: ref,
		serves: true,
		rows,
		records: async (ctx) => {
			if (index === undefined) return new Fallback("index unread");
			const momentsFromSec = Math.max(0, window.fromSec - MOMENT_LOOKBACK_SEC);
			return visionWindowFromStore(ctx, { ...window, momentsFromSec }, { textReadable: textReadable(index) });
		},
		changedAt: async () => {
			index = await visionIndexState(supabase, ref);
			return visionChangedAt(index);
		},
		baseline: { rows: answer, records: answer },
	});
}

/** What of source_vision_index says whether the file's vision rows are settled and readable. */
interface VisionIndexState {
	status?: string | null;
	moments_status?: string | null;
	speakers_status?: string | null;
	indexed_at?: string | null;
}

async function visionIndexState(supabase: SupabaseClient, ref: VisionFileRef): Promise<VisionIndexState | null> {
	const { data, error } = await supabase
		.from("source_vision_index")
		.select("status, moments_status, speakers_status, indexed_at")
		.eq("provider", ref.provider)
		.eq("provider_file_id", ref.fileId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	return (data ?? null) as VisionIndexState | null;
}

/**
 * When the file's vision rows last changed, as far as source_vision_index
 * says: when it was indexed, or now while a pass is running (its rows are
 * still being written, so no records are current).
 */
function visionChangedAt(row: VisionIndexState | null): Array<string | null> {
	if (row && [row.status, row.moments_status, row.speakers_status].includes("running")) return [new Date().toISOString()];
	return [row?.indexed_at ?? null];
}

/** text-regions.ts indexReadable: the index or the moments pass is done or running. */
function textReadable(row: VisionIndexState | null): boolean {
	const readable = VISION_READ_STATUSES as readonly string[];
	return !!row && (readable.includes(String(row.status)) || readable.includes(String(row.moments_status ?? "")));
}
