/**
 * What lib/source/vision/details.ts loadVisionWindow makes of each row, and
 * the one order its answer is in. No I/O, so the window's records half
 * (lib/source/store/readers.ts visionWindowFromStore) reads the frame
 * records back as the tables' rows (records/frames.ts rowsFromFrames) and
 * through the same code:
 *   - faces, looks and objects: loadVisionWindow maps its own rows with
 *     faceOfRow, lookOfRow and objectOfRow;
 *   - on-screen text, moments and speaker turns: regionOfRow, momentOfRow
 *     and turnOfRow copy what loadTextRegions, listMoments (momentFromDb) and
 *     readSpeakerTurns do to theirs, and windowOfRows makes the filters their
 *     queries make; entity tags go through sanitizeEntityTags itself.
 * test/source-store-read.test.ts holds the two halves equal over the same rows.
 */

import { byCode } from "@/lib/source/store/read-order";
import type { DetailBox, DetailFace, DetailObject, DetailTag, DetailText, VisionDetailRows } from "./details-shape";
import { sanitizeEntityTags } from "./entity-tags";
import type { MomentKind, MomentRow } from "./moments";
import type { SpeakerTurn } from "./speaker-shots";
import type { StoredTextRegion } from "./text-regions";

type Row = Record<string, unknown>;

/** Captions can start this far before a window and still cover it: a window's moments start this much earlier. */
export const MOMENT_LOOKBACK_SEC = 30;
/** Most rows loadVisionWindow reads from one table (faces, objects, looks): a guard, not a limit anyone meets. */
export const WINDOW_TABLE_ROWS = 60_000;
/** Most entity tag rows loadEntityTags reads (lib/source/vision/entity-tags.ts MAX_TAGS). */
export const WINDOW_TAG_ROWS = 5000;
/**
 * Most speaker turns readSpeakerTurns gets back: it asks for 5,000, and
 * PostgREST answers at most its max-rows (1,000, Supabase's default).
 */
export const WINDOW_TURN_ROWS = 1000;

/** A box of four finite numbers with some width and height, else null. */
export function detailBoxOf(raw: unknown): DetailBox | null {
	if (!raw || typeof raw !== "object") return null;
	const box = raw as Row;
	const out = {
		x: Number(box.x),
		y: Number(box.y),
		width: Number(box.width),
		height: Number(box.height),
	};
	return Object.values(out).every(Number.isFinite) && out.width > 0 && out.height > 0 ? out : null;
}

/** A source_face_embeddings row (t_sec, box, speaker). */
export function faceOfRow(r: Row): DetailFace {
	return {
		tSec: Number(r.t_sec) || 0,
		box: detailBoxOf(r.box),
		...(Number.isInteger(r.speaker) ? { speaker: Number(r.speaker) } : {}),
	};
}

/** A source_appearance_embeddings row (t_sec, box). */
export function lookOfRow(r: Row): DetailFace {
	return { tSec: Number(r.t_sec) || 0, box: detailBoxOf(r.box) };
}

/** A source_object_tags row (t_sec, label, score, box). */
export function objectOfRow(r: Row): DetailObject {
	return {
		tSec: Number(r.t_sec) || 0,
		label: String(r.label ?? ""),
		score: Number(r.score) || 0,
		box: detailBoxOf(r.box),
	};
}

function numOrNull(v: unknown): number | null {
	const n = Number(v);
	return v == null || !Number.isFinite(n) ? null : n;
}

/** A source_text_regions row as lib/source/vision/text-regions.ts loadTextRegions gives it. */
export function regionOfRow(r: Row): StoredTextRegion {
	const box = (r.box ?? {}) as Row;
	return {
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
	};
}

/** A text line as the window shows it: a describe's line, or one with no width or height, has no box. */
export function textOfRegion(r: StoredTextRegion): DetailText {
	return {
		tSec: r.tSec,
		tEndSec: r.tEndSec,
		text: r.text,
		score: r.textScore ?? r.score,
		box: r.source === "vlm" || !(r.width > 0 && r.height > 0) ? null : { x: r.x, y: r.y, width: r.width, height: r.height },
	};
}

/** lib/source/vision/moments.ts KINDS and TEXT_FIELDS (test/source-store-read.test.ts holds them equal). */
export const MOMENT_KINDS: ReadonlySet<string> = new Set<MomentKind>(["caption", "ask", "scene", "objects", "ocr"]);
export const MOMENT_TEXT = ["caption", "setting", "action", "mood", "camera"] as const;

function finiteNumber(v: unknown): number | null {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

/** A source_moments row as lib/source/vision/moments.ts listMoments (momentFromDb) gives it. */
export function momentOfRow(r: Row): MomentRow {
	const end = r.t_end_sec == null ? null : finiteNumber(r.t_end_sec);
	const kind = typeof r.kind === "string" && MOMENT_KINDS.has(r.kind) ? (r.kind as MomentKind) : "caption";
	const row: MomentRow = { tSec: finiteNumber(r.t_sec) ?? 0, tEndSec: end, kind };
	for (const field of MOMENT_TEXT) {
		const value = r[field];
		if (typeof value === "string" && value) row[field] = value;
	}
	if (r.structured != null) row.structured = r.structured;
	row.stillUrl = typeof r.still_url === "string" && r.still_url ? r.still_url : null;
	return row;
}

/** A source_speaker_turns row as lib/source/vision/speakers.ts readSpeakerTurns gives it. */
export function turnOfRow(r: Row): SpeakerTurn {
	return { voice: Number(r.voice), start: Number(r.start_sec), end: Number(r.end_sec) };
}

// ─── The order ───────────────────────────────────────────────────────────────

const num = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);
const opt = (a: number | null | undefined, b: number | null | undefined) => (a == null || b == null ? (a == null ? (b == null ? 0 : -1) : 1) : num(a, b));
const optText = (a: string | null | undefined, b: string | null | undefined) => (a == null || b == null ? (a == null ? (b == null ? 0 : -1) : 1) : byCode(a, b));
const boxOrder = (a: DetailBox | null | undefined, b: DetailBox | null | undefined) =>
	!a || !b ? (a ? 1 : b ? -1 : 0) : num(a.x, b.x) || num(a.y, b.y) || num(a.width, b.width) || num(a.height, b.height);

const faceOrder = (a: DetailFace, b: DetailFace) => num(a.tSec, b.tSec) || boxOrder(a.box, b.box) || opt(a.speaker, b.speaker);
const objectOrder = (a: DetailObject, b: DetailObject) => num(a.tSec, b.tSec) || byCode(a.label, b.label) || num(a.score, b.score) || boxOrder(a.box, b.box);
const textOrder = (a: DetailText, b: DetailText) =>
	num(a.tSec, b.tSec) || opt(a.tEndSec, b.tEndSec) || optText(a.text, b.text) || num(a.score, b.score) || boxOrder(a.box, b.box);
const tagOrder = (a: DetailTag, b: DetailTag) => num(a.tSec, b.tSec) || byCode(a.kind, b.kind) || byCode(a.label, b.label) || num(a.score, b.score);
const turnOrder = (a: SpeakerTurn, b: SpeakerTurn) => num(a.start, b.start) || num(a.voice, b.voice) || num(a.end, b.end);
/**
 * Moments by time, then kind, and kept in the order they came in otherwise:
 * listMoments orders by time and model, so moments of one time and kind
 * stay in model order, which the previewer's caption pick (details-shape.ts
 * rowsAt: the last caption at a time wins) depends on.
 */
const momentOrder = (a: MomentRow, b: MomentRow) => num(a.tSec, b.tSec) || byCode(a.kind, b.kind);

/**
 * The window in one order whatever order its rows came in: each list by
 * every field it shows (rows of one time come back from Postgres in no
 * order), moments as momentOrder says.
 */
export function windowInOrder(w: VisionDetailRows): VisionDetailRows {
	return {
		faces: [...w.faces].sort(faceOrder),
		objects: [...w.objects].sort(objectOrder),
		text: [...w.text].sort(textOrder),
		tags: [...w.tags].sort(tagOrder),
		moments: [...w.moments].sort(momentOrder),
		...(w.appearance ? { appearance: [...w.appearance].sort(faceOrder) } : {}),
		...(w.turns ? { turns: [...w.turns].sort(turnOrder) } : {}),
	};
}

// ─── A window from the tables' rows ──────────────────────────────────────────

/** The vision tables' rows, as records/frames.ts rowsFromFrames gives them. */
export interface WindowTables {
	moments: readonly Row[];
	textRegions: readonly Row[];
	objectTags: readonly Row[];
	entityTags: readonly Row[];
	faces: readonly Row[];
	appearance: readonly Row[];
}

const n = (v: unknown) => (typeof v === "number" ? v : Number.NaN);

/**
 * What loadVisionWindow answers over these rows: the filters its queries
 * make (each table by start time in [fromSec, toSec]; text lines that start
 * by toSec and end at fromSec or later, or start at it when they have no end;
 * moments from momentsFromSec, its look-back; turns that touch the window),
 * the same mapping, the same order. A moment's `model` orders moments of one
 * time and kind, as listMoments orders them. `cap`: the rows would have
 * stopped at one of their read limits, which only the rows can answer.
 */
export function windowOfRows(
	tables: WindowTables,
	turns: readonly Row[],
	window: { fromSec: number; toSec: number; momentsFromSec: number },
	textReadable: boolean,
): { rows: VisionDetailRows } | { cap: string } {
	const { fromSec: from, toSec: to, momentsFromSec } = window;
	const within = (r: Row) => n(r.t_sec) >= from && n(r.t_sec) <= to;
	const faces = tables.faces.filter(within);
	const objects = tables.objectTags.filter(within);
	const appearance = tables.appearance.filter(within);
	const tags = tables.entityTags.filter(within);
	if (Math.max(faces.length, objects.length, appearance.length) > WINDOW_TABLE_ROWS) return { cap: "window rows at the cap" };
	if (tags.length > WINDOW_TAG_ROWS) return { cap: "window tags at the cap" };
	const touching = turns.filter((t) => n(t.start_sec) <= to && n(t.end_sec) >= from);
	if (touching.length > WINDOW_TURN_ROWS) return { cap: "window turns at the cap" };
	const lines = textReadable
		? tables.textRegions.filter((r) => n(r.t_sec) <= to && (r.t_end_sec != null ? n(r.t_end_sec) >= from : n(r.t_sec) >= from))
		: [];
	const moments = tables.moments
		.filter((r) => n(r.t_sec) >= momentsFromSec && n(r.t_sec) <= to)
		.sort((a, b) => num(n(a.t_sec), n(b.t_sec)) || byCode(String(a.model ?? ""), String(b.model ?? "")));
	return {
		rows: windowInOrder({
			faces: faces.map(faceOfRow),
			objects: objects.map(objectOfRow),
			text: lines.map((r) => textOfRegion(regionOfRow(r))),
			tags: sanitizeEntityTags(tags.map((r) => ({ tSec: r.t_sec, kind: r.kind, label: r.label, score: r.score }))) as DetailTag[],
			moments: moments.map(momentOfRow),
			appearance: appearance.map(lookOfRow),
			turns: touching.map(turnOfRow),
		}),
	};
}
