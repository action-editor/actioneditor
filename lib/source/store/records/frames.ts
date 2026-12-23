/**
 * Frames: one record per sampled still with everything seen in it.
 *
 * The passes sample on their own grids (the index every 1 or 2 s, the
 * captions every 1 to 4 s, lib/source/vision/density.ts) and save their
 * own rows: faces, looks, objects and on-screen text from the index;
 * descriptions, answers, names and read text from a picture model; voices
 * on the faces from the speakers pass. A frame gathers every row at one
 * still time (whole ms), so where the grids meet one record holds all of
 * it, and two picture models at one time are two entries in `seen`, not
 * two records. A span (a caption over several stills, a line of text up
 * for 20 s) sits on the still where it was saved and carries its own end;
 * the frame ends at the latest of those ends and the next still.
 *
 * Each part keeps what its row holds as the row holds it (frames-2): a face
 * or look with no box, an object with no label, a line's text as read, a
 * description untrimmed, and the exact seconds where a time is not whole ms
 * (types.ts FrameExact), so the previewer's window is answered from the
 * records (lib/source/vision/details-window.ts). Only a row with no time is
 * left out.
 *
 * Parts are sorted, so the same rows in any order build the same record.
 */

import { assertUniqueIds, KIND_CODES, ms, recordId, voiceKey } from "./ids";
import {
	type AppearanceIn,
	type BoxRow,
	type BuildOptions,
	baseOf,
	boxOf,
	boxRow,
	cmpStr,
	type EntityTagIn,
	type FaceIn,
	fitList,
	isRow,
	type MomentIn,
	numAt,
	type ObjectTagIn,
	offsetOf,
	type RecordFile,
	strAt,
	type TextRegionIn,
	withSome,
} from "./input";
import {
	type Box,
	FRAME_RULES,
	type FrameExact,
	type FrameFace,
	type FrameLine,
	type FrameLook,
	type FrameNamed,
	type FrameObject,
	type FrameRecord,
	type FrameSeen,
} from "./types";

/** lib/source/vision/moments.ts MOMENT_MODEL_RANK: the better picture model is listed and named first. */
export const FRAME_MODEL_RANK: Readonly<Record<string, number>> = Object.freeze({ "qwen3vl-8b": 2, claude: 2, "qwen3-vl-2b": 1, "qwen2.5-vl-3b": 1 });
/** The longest a frame stands for the stills after it (the widest captions grid). */
export const FRAME_STEP_MAX_MS = 4000;
/** A frame's labels kept for the filter: the store's filterable values are at most 4 KiB. */
export const FRAME_LABELS_MAX = 48;

const DESCRIBING = new Set(["caption", "scene"]);
const NAMED_KINDS = new Set(["person", "logo", "product"]);
/** A moment's texts, kept as the row holds them when it holds a non-empty string (moments.ts momentFromDb). */
const SEEN_TEXTS = ["caption", "setting", "action", "mood", "camera"] as const;

const rank = (model: string | undefined) => (model ? (FRAME_MODEL_RANK[model] ?? 0) : -1);

/** The first of `keys` that holds a non-empty string, as it is (not trimmed). */
function rawStr(row: object, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const raw = (row as Record<string, unknown>)[key];
		if (typeof raw === "string" && raw) return raw;
	}
	return undefined;
}

/** The seconds on the whole file's clock where whole ms would lose them, else undefined. */
function exactSec(sec: number, offset: number): number | undefined {
	return ms(sec) / 1000 === sec ? undefined : sec + offset / 1000;
}

/** A part's own time where its row's time is not whole ms. */
function exactStart(sec: number, offset: number): FrameExact {
	const exact = exactSec(sec, offset);
	return exact === undefined ? {} : { t_sec: exact };
}

/**
 * A part's end: `end_ms` when it ends after the part's start (`t`, whole ms on
 * the whole file), with `end_sec` beside it where the end is not whole ms;
 * `end_sec` alone when it does not end after its start (a moment saved with
 * its end at its start, a span cut at the file's running time).
 */
function exactEnd(row: object, t: number, offset: number): { end_ms?: number; end_sec?: number } {
	const sec = numAt(row, "t_end_sec", "tEndSec");
	if (sec === undefined) return {};
	const end = ms(sec) + offset;
	const exact = exactSec(sec, offset);
	if (end > t) return exact === undefined ? { end_ms: end } : { end_ms: end, end_sec: exact };
	return { end_sec: exact ?? sec + offset / 1000 };
}

export interface FrameRows {
	moments?: readonly MomentIn[];
	textRegions?: readonly TextRegionIn[];
	objectTags?: readonly ObjectTagIn[];
	entityTags?: readonly EntityTagIn[];
	faces?: readonly FaceIn[];
	appearance?: readonly AppearanceIn[];
}

export interface FrameOptions extends BuildOptions {
	/** The model of moments that name none (a tab's: LocalVisionIndex.momentsModel). */
	momentsModel?: string | null;
	/** The file's running time in ms on the whole file, for the last frame's end. */
	durationMs?: number;
	/** A face row's person (cluster), by row id, once the person pass saves it (G1). */
	facePeople?: ReadonlyMap<string, number>;
	appearancePeople?: ReadonlyMap<string, number>;
}

interface Draft {
	t: number;
	seen: FrameSeen[];
	lines: FrameLine[];
	objects: FrameObject[];
	named: FrameNamed[];
	faces: FrameFace[];
	looks: FrameLook[];
}

const cmpBox = (a?: Box, b?: Box) => {
	if (!a || !b) return a ? 1 : b ? -1 : 0;
	return a[1] - b[1] || a[0] - b[0] || a[2] - b[2] || a[3] - b[3];
};
const cmpText = cmpStr;
const cmpAll = (a: object, b: object) => cmpStr(JSON.stringify(a), JSON.stringify(b));

function sizeOf(row: TextRegionIn): [number, number] | undefined {
	const w = numAt(row, "frame_width", "frameWidth");
	const h = numAt(row, "frame_height", "frameHeight");
	return w !== undefined && h !== undefined && w > 0 && h > 0 ? [w, h] : undefined;
}

/** What word search reads in a frame: the descriptions, the answers and the names, each once. */
function frameText(seen: readonly FrameSeen[], named: readonly FrameNamed[]): string {
	const parts: string[] = [];
	for (const s of seen) {
		if (DESCRIBING.has(s.kind)) parts.push(s.caption ?? "", s.setting ?? "", s.action ?? "", s.mood ?? "", s.camera ?? "");
		else {
			const st = isRow(s.structured) ? s.structured : {};
			parts.push(s.caption ?? "", typeof st.question === "string" ? st.question : "", typeof st.answer === "string" ? st.answer : "");
		}
	}
	parts.push(...named.map((n) => n.label));
	return [...new Set(parts.map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean))].join("\n");
}

function gridStep(times: readonly number[]): number {
	const gaps: number[] = [];
	for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
	gaps.sort((a, b) => a - b);
	const mid = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
	return mid > 0 ? Math.min(mid, FRAME_STEP_MAX_MS) : 1000;
}

/** One file's vision rows as frame records, one per still time. Only rows without a time are left out. */
export function framesFromRows(file: RecordFile, rows: FrameRows, opts: FrameOptions = {}): FrameRecord[] {
	const offset = offsetOf(opts);
	const drafts = new Map<number, Draft>();
	const at = (t: number): Draft => {
		let d = drafts.get(t);
		if (!d) {
			d = { t, seen: [], lines: [], objects: [], named: [], faces: [], looks: [] };
			drafts.set(t, d);
		}
		return d;
	};
	/** The row's time in whole ms on the whole file, and its exact seconds where those differ. */
	const timeOf = (row: object): { t: number; exact: FrameExact } | undefined => {
		const sec = numAt(row, "t_sec", "tSec");
		return sec === undefined ? undefined : { t: ms(sec) + offset, exact: exactStart(sec, offset) };
	};

	for (const row of rows.moments ?? []) {
		const time = timeOf(row);
		if (!time) continue;
		const { t } = time;
		const seen = { kind: typeof row.kind === "string" && row.kind ? row.kind : "caption" } as FrameSeen;
		const model = strAt(row, "model") ?? (opts.momentsModel || undefined);
		if (model) seen.model = model;
		for (const field of SEEN_TEXTS) {
			const value = row[field];
			if (typeof value === "string" && value) seen[field] = value;
		}
		if (row.structured !== undefined && row.structured !== null) seen.structured = row.structured;
		Object.assign(seen, exactEnd(row, t, offset), time.exact);
		const still = rawStr(row, "still_url", "stillUrl");
		if (still) seen.still = still;
		at(t).seen.push(seen);
	}
	for (const row of rows.textRegions ?? []) {
		const time = timeOf(row);
		if (!time) continue;
		const { t } = time;
		const line = { source: row.source === "vlm" ? "vlm" : "index", score: numAt(row, "score") ?? 0 } as FrameLine;
		if (typeof row.text === "string") line.text = row.text;
		withSome(line, { box: boxOf(row.box), text_score: numAt(row, "text_score", "textScore"), size: sizeOf(row) });
		at(t).lines.push(Object.assign(line, exactEnd(row, t, offset), time.exact));
	}
	for (const row of rows.objectTags ?? []) {
		const time = timeOf(row);
		if (!time) continue;
		const object = withSome({ label: String(row.label ?? ""), score: numAt(row, "score") ?? 0 } as FrameObject, { box: boxOf(row.box) });
		at(time.t).objects.push(Object.assign(object, time.exact));
	}
	for (const row of rows.entityTags ?? []) {
		const time = timeOf(row);
		const kind = String(row.kind ?? "").toLowerCase();
		const label = strAt(row, "label");
		if (!time || !label || !NAMED_KINDS.has(kind)) continue;
		const named = { kind: kind as FrameNamed["kind"], label, score: numAt(row, "score") ?? 0, source: row.source === "vlm" ? "vlm" : "index" } as FrameNamed;
		at(time.t).named.push(Object.assign(withSome(named, { box: boxOf(row.box) }), time.exact));
	}
	for (const row of rows.faces ?? []) {
		const time = timeOf(row);
		if (!time) continue;
		const ref = strAt(row, "id");
		const voice = Number.isInteger(row.speaker) && (row.speaker as number) >= 0 ? (row.speaker as number) : undefined;
		const face = withSome({} as FrameFace, { box: boxOf(row.box), voice, person: ref ? opts.facePeople?.get(ref) : undefined, ref, model: strAt(row, "model") });
		at(time.t).faces.push(Object.assign(face, time.exact));
	}
	for (const row of rows.appearance ?? []) {
		const time = timeOf(row);
		if (!time) continue;
		const ref = strAt(row, "id");
		const look = withSome({} as FrameLook, { box: boxOf(row.box), person: ref ? opts.appearancePeople?.get(ref) : undefined, ref, model: strAt(row, "model") });
		at(time.t).looks.push(Object.assign(look, time.exact));
	}

	const times = [...drafts.keys()].sort((a, b) => a - b);
	const step = gridStep(times);
	const records = times.map((t, i) => {
		const d = drafts.get(t) as Draft;
		// Each list in one order whatever order the rows came in; the whole part breaks a tie.
		d.seen.sort((a, b) => rank(b.model) - rank(a.model) || cmpText(a.model, b.model) || cmpText(a.kind, b.kind) || cmpText(a.caption, b.caption) || cmpAll(a, b));
		d.lines.sort((a, b) => cmpText(a.source, b.source) || cmpBox(a.box, b.box) || cmpText(a.text, b.text) || (a.end_ms ?? 0) - (b.end_ms ?? 0) || cmpAll(a, b));
		d.objects.sort((a, b) => cmpText(a.label, b.label) || b.score - a.score || cmpBox(a.box, b.box) || cmpAll(a, b));
		d.named.sort((a, b) => cmpText(a.kind, b.kind) || cmpText(a.label, b.label) || cmpText(a.source, b.source) || cmpBox(a.box, b.box) || b.score - a.score || cmpAll(a, b));
		d.faces.sort((a, b) => cmpBox(a.box, b.box) || cmpText(a.ref, b.ref) || cmpAll(a, b));
		d.looks.sort((a, b) => cmpBox(a.box, b.box) || cmpText(a.ref, b.ref) || cmpAll(a, b));
		const lines = d.lines;

		const next = times[i + 1];
		const reach =
			next !== undefined
				? Math.min(next - t, FRAME_STEP_MAX_MS)
				: opts.durationMs !== undefined && opts.durationMs > t
					? Math.min(opts.durationMs - t, step)
					: step;
		const until = t + reach;
		const ends = [until, ...d.seen.map((s) => s.end_ms ?? t), ...lines.map((l) => l.end_ms ?? t)];
		const labels = fitList(
			[
				...new Set(
					[...d.objects.map((o) => o.label), ...d.named.map((n) => n.label)].map((l) => l.trim().toLowerCase().slice(0, 120)).filter(Boolean),
				),
			].slice(0, FRAME_LABELS_MAX),
		);
		const voices = [...new Set(d.faces.map((f) => f.voice).filter((v): v is number => v !== undefined))].sort((a, b) => a - b);
		const describer = d.seen.find((s) => DESCRIBING.has(s.kind) && s.model) ?? d.seen.find((s) => s.model);
		const record: FrameRecord = {
			...baseOf(file, "frame", recordId(file.key, KIND_CODES.frame, [t]), t, Math.max(...ends), frameText(d.seen, d.named)),
			rules: FRAME_RULES,
			until_ms: until,
			seen: d.seen,
			lines,
			objects: d.objects,
			named: d.named,
			faces: d.faces,
			looks: d.looks,
			labels,
			keys: voices.map((v) => `person:${voiceKey(file.key, v)}`),
			screen: [...new Set(lines.map((l) => (l.text ?? "").replace(/\s+/g, " ").trim()).filter(Boolean))].join("\n"),
		};
		return withSome(record, { model: describer?.model });
	});
	assertUniqueIds(records);
	return records;
}

/** What of a frame is on screen at `tMs`: its own parts until `until_ms`, a part with an end until that end. */
export function framePartsAt(
	frame: FrameRecord,
	tMs: number,
): Pick<FrameRecord, "seen" | "lines" | "objects" | "named" | "faces" | "looks"> {
	const own = frame.t0_ms <= tMs && tMs < frame.until_ms;
	const stands = (part: { end_ms?: number }) => frame.t0_ms <= tMs && (part.end_ms !== undefined ? tMs < part.end_ms : own);
	return {
		seen: frame.seen.filter(stands),
		lines: frame.lines.filter(stands),
		objects: own ? frame.objects : [],
		named: own ? frame.named : [],
		faces: own ? frame.faces : [],
		looks: own ? frame.looks : [],
	};
}

/** A frame part that keeps exact seconds (types.ts FrameExact). */
export const keepsExactTime = (part: FrameExact): boolean => part.t_sec !== undefined || part.end_sec !== undefined;

/**
 * The frame records back as the vision tables' rows (database form, the
 * address's seconds), for an export, a bundle and the previewer's window
 * (lib/source/store/readers.ts visionWindowFromStore). A part's exact seconds
 * come back as they were saved when the address starts the file; at an offset
 * they are moved by it in floating point (the window reader reads rows there).
 */
export function rowsFromFrames(
	frames: readonly FrameRecord[],
	opts?: BuildOptions,
): {
	moments: Array<Record<string, unknown>>;
	textRegions: Array<Record<string, unknown>>;
	objectTags: Array<Record<string, unknown>>;
	entityTags: Array<Record<string, unknown>>;
	faces: Array<Record<string, unknown>>;
	appearance: Array<Record<string, unknown>>;
} {
	const offset = offsetOf(opts);
	const s = (msValue: number) => (msValue - offset) / 1000;
	const exact = (sec: number) => (offset ? sec - offset / 1000 : sec);
	const box = (b: Box | undefined): BoxRow | undefined => (b ? boxRow(b) : undefined);
	const out = { moments: [], textRegions: [], objectTags: [], entityTags: [], faces: [], appearance: [] } as ReturnType<typeof rowsFromFrames>;
	for (const f of [...frames].sort((a, b) => a.t0_ms - b.t0_ms)) {
		const startOf = (part: FrameExact) => (part.t_sec !== undefined ? exact(part.t_sec) : s(f.t0_ms));
		const endOf = (part: FrameExact & { end_ms?: number }) =>
			part.end_sec !== undefined ? exact(part.end_sec) : part.end_ms !== undefined ? s(part.end_ms) : undefined;
		for (const m of f.seen) {
			const row = withSome({ t_sec: startOf(m), kind: m.kind } as Record<string, unknown>, {
				t_end_sec: endOf(m),
				model: m.model,
				caption: m.caption,
				setting: m.setting,
				action: m.action,
				mood: m.mood,
				camera: m.camera,
				still_url: m.still,
			});
			if (m.structured !== undefined) row.structured = m.structured;
			out.moments.push(row);
		}
		for (const l of f.lines) {
			const row = withSome({ t_sec: startOf(l), score: l.score, source: l.source } as Record<string, unknown>, {
				t_end_sec: endOf(l),
				box: box(l.box),
				frame_width: l.size?.[0],
				frame_height: l.size?.[1],
				text_score: l.text_score,
			});
			if (l.text !== undefined) row.text = l.text;
			out.textRegions.push(row);
		}
		for (const o of f.objects) out.objectTags.push(withSome({ t_sec: startOf(o), label: o.label, score: o.score } as Record<string, unknown>, { box: box(o.box) }));
		for (const n of f.named) {
			out.entityTags.push(withSome({ t_sec: startOf(n), kind: n.kind, label: n.label, score: n.score, source: n.source } as Record<string, unknown>, { box: box(n.box) }));
		}
		for (const face of f.faces) {
			out.faces.push(withSome({ t_sec: startOf(face) } as Record<string, unknown>, { box: box(face.box), id: face.ref, model: face.model, speaker: face.voice }));
		}
		for (const look of f.looks) {
			out.appearance.push(withSome({ t_sec: startOf(look) } as Record<string, unknown>, { box: box(look.box), id: look.ref, model: look.model }));
		}
	}
	return out;
}
