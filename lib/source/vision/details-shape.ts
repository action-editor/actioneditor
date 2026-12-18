/**
 * What the source previewer shows of a file's vision index, and the pure work
 * behind it: the overview a timeline draws, the rows at a moment, ranges merged
 * from hits, chapters, suggested clips and snapping a range to spoken words.
 *
 * No I/O and only type imports, so the route (lib/source/vision/details.ts), a
 * Local file's IndexedDB rows and the browser all build the same shapes.
 *
 * Times here are on the indexed file's own clock. A split source indexes each
 * part as its own file, so the caller adds the part's offset for the transcript.
 */

import { jaccard } from "@/lib/linking/similarity";
import { clusterByGap } from "@/lib/linking/spans";
import { captionWords as sceneWords } from "@/lib/linking/text";
import { coverageFromHits, mostlySources } from "@/lib/media/search/coverage";
import type { MatchSource } from "@/lib/media/search/types";
import type { MomentRow } from "./moments";
import { type VoiceFace, voiceFaces } from "./speaker-lines";
import type { SpeakerTurn } from "./speaker-shots";

export type DetailBox = { x: number; y: number; width: number; height: number };

export type DetailFace = {
	tSec: number;
	box?: DetailBox | null;
	/** The voice this face talks with, when the speakers pass matched one (lib/source/vision/speakers.ts). */
	speaker?: number | null;
};

export type DetailObject = { tSec: number; label: string; score: number; box?: DetailBox | null };

export type DetailText = {
	tSec: number;
	tEndSec: number | null;
	text: string | null;
	score: number;
	box?: DetailBox | null;
};

export type LabelKind = "person" | "logo" | "product" | "object";

export type DetailTag = { tSec: number; kind: Exclude<LabelKind, "object">; label: string; score: number };

export type VisionPassStatus = {
	/** Faces, objects and text with boxes. */
	index: string;
	/** Captions. */
	moments: string;
	/** Windows the Similar tab's looks-like search reads. */
	segments: string;
	/** Who is talking: voice turns and the face each voice belongs to. */
	speakers?: string;
};

/** The rows of one file, or of one time window of it. */
export type VisionDetailRows = {
	faces: DetailFace[];
	objects: DetailObject[];
	text: DetailText[];
	moments: MomentRow[];
	tags: DetailTag[];
	/** The crops the look prints were read from. Only pages of rows carry these. */
	appearance?: DetailFace[];
	/** When each voice talks. Only pages of rows carry these. */
	turns?: SpeakerTurn[];
};

export type VisionSource = VisionDetailRows & {
	durationSec?: number | null;
	status: VisionPassStatus;
	/** Pixel size the boxes were read at, when a row recorded it. */
	frame?: { width: number; height: number } | null;
};

/** One index still: time, faces in frame, objects other than people. */
export type OverviewStill = [t: number, faces: number, objects: number];

export type OverviewCaption = {
	t: number;
	end: number;
	caption: string;
	setting?: string;
};

export type OverviewLabel = {
	kind: LabelKind;
	label: string;
	count: number;
	times: number[];
};

export type OverviewText = {
	text: string;
	count: number;
	spans: Array<[number, number]>;
	/** How sure the reader was at its surest, 0..1. */
	score: number;
};

export type VisionOverview = {
	durationSec: number;
	status: VisionPassStatus;
	/** The frame face and object boxes are in; null when it is the source's own pixels. */
	frame: { width: number; height: number } | null;
	/** The frame on-screen text boxes are in, when it was recorded. Text can be read from a smaller still than faces. */
	textFrame?: { width: number; height: number } | null;
	/** Seconds between index stills. */
	stepSec: number;
	counts: {
		faces: number;
		objects: number;
		textLines: number;
		moments: number;
		tags: number;
		distinctCaptions: number;
	};
	stills: OverviewStill[];
	captions: OverviewCaption[];
	labels: OverviewLabel[];
	text: OverviewText[];
	/** Time and URL of each stored still, for the timeline's hover preview. */
	stillUrls: Array<[number, string]>;
	/** Who is talking over the whole file, as [voice, start, end]: the transcript's speaker lines read these. */
	turns?: Array<[number, number, number]>;
	/** One face per voice for the transcript's speaker thumbnails, in frame pixels (lib/source/vision/speaker-lines.ts). */
	voiceFaces?: VoiceFace[];
};

/** Whether the index saved anything with a box to draw on the video. Words read by captions have none. */
export function hasSavedBoxes(overview: VisionOverview | null | undefined): overview is VisionOverview {
	return !!overview && (overview.counts.faces > 0 || overview.counts.objects > 0 || overview.frame != null);
}

/** A span of the file to play, select or clip. */
export type VisionRange = {
	t0: number;
	t1: number;
	snippet?: string;
	matchedOn: MatchSource[];
	score: number;
	/** A matcher that covers most of the file, as one row: a faint band on the timeline. */
	standing?: boolean;
	/** On a standing row: 0..1 of the file that matched. */
	coverage?: number;
};

/**
 * The one selection the previewer holds, on the source clock (a split source's
 * whole length, the clock the transcript's words use). Whichever surface set it
 * says so, and a snapped range keeps where the vision edges were to undo to.
 */
export type VisionSelection = {
	startSec: number;
	endSec: number;
	origin: "transcript" | "vision" | "timeline";
	/** The transcript's words in it, when the transcript set it. */
	text?: string;
	/** What found it, for a clip whose range nobody speaks over. */
	snippet?: string;
	/** Edges before snapping. Present only when snapping moved one. */
	unsnapped?: { startSec: number; endSec: number };
};

/** A search hit, whichever matcher found it. */
export type RangeHit = {
	t0: number;
	t1: number;
	text?: string;
	snippet?: string;
	matchedOn?: readonly MatchSource[];
	source?: MatchSource;
	kind?: "spoken" | "vision" | "moment";
	score?: number;
	standing?: boolean;
	coverage?: number;
};

const CAPTION_KINDS = new Set(["caption", "scene"]);
const DEFAULT_STEP_SEC = 4;

/** A still URL longer than this is an inlined picture, not a link. */
export const MAX_STILL_URL_LENGTH = 2000;

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

function median(values: number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)] ?? null;
}

/** The usual gap between stills, the index's grid. */
function gridStep(times: number[]): number {
	const sorted = [...new Set(times)].sort((a, b) => a - b);
	const gaps: number[] = [];
	for (let i = 1; i < sorted.length; i++) {
		const gap = (sorted[i] as number) - (sorted[i - 1] as number);
		if (gap > 0) gaps.push(gap);
	}
	const step = median(gaps);
	return step && step > 0 ? step : DEFAULT_STEP_SEC;
}

function isPerson(label: string): boolean {
	return label.trim().toLowerCase() === "person";
}

/**
 * One caption per time: an ask or an object answer is not a description of the
 * picture, and two models at one time are one moment. A caption row beats a
 * scene row, and a row with no end runs to the next.
 */
export function captionsFromMoments(moments: readonly MomentRow[], durationSec = 0): OverviewCaption[] {
	const byTime = new Map<number, MomentRow>();
	for (const row of moments) {
		const caption = typeof row.caption === "string" ? row.caption.trim() : "";
		if (!caption || !CAPTION_KINDS.has(row.kind) || !Number.isFinite(row.tSec)) continue;
		const key = Math.round(row.tSec * 1000);
		const held = byTime.get(key);
		if (!held || (held.kind !== "caption" && row.kind === "caption")) byTime.set(key, row);
	}
	const rows = [...byTime.values()].sort((a, b) => a.tSec - b.tSec);
	return rows.map((row, i) => {
		const next = rows[i + 1]?.tSec;
		const fallback = next ?? (durationSec > row.tSec ? durationSec : row.tSec + DEFAULT_STEP_SEC);
		const end = typeof row.tEndSec === "number" && row.tEndSec > row.tSec ? row.tEndSec : fallback;
		const setting = typeof row.setting === "string" ? row.setting.trim() : "";
		return {
			t: row.tSec,
			end,
			caption: (row.caption as string).trim(),
			...(setting ? { setting } : {}),
		};
	});
}

/** Words as one spelling: "Zoom" and "zoom" are one label, shown as written most often. */
function foldLabels(
	rows: ReadonlyArray<{ kind: LabelKind; label: string; tSec: number }>,
): OverviewLabel[] {
	const groups = new Map<string, { kind: LabelKind; spellings: Map<string, number>; times: Set<number> }>();
	for (const row of rows) {
		const label = row.label.trim();
		if (!label) continue;
		const key = `${row.kind}:${label.toLowerCase()}`;
		const group = groups.get(key) ?? { kind: row.kind, spellings: new Map(), times: new Set() };
		group.spellings.set(label, (group.spellings.get(label) ?? 0) + 1);
		group.times.add(round2(row.tSec));
		groups.set(key, group);
	}
	const out: OverviewLabel[] = [];
	for (const group of groups.values()) {
		const [label] = [...group.spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] as [
			string,
			number,
		];
		const times = [...group.times].sort((a, b) => a - b);
		out.push({ kind: group.kind, label, count: times.length, times });
	}
	return out.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** On-screen lines, folded and with neighbouring spans joined. */
function foldText(rows: readonly DetailText[], stepSec: number): OverviewText[] {
	type Group = { spellings: Map<string, number>; spans: Array<[number, number]>; count: number; score: number };
	const groups = new Map<string, Group>();
	for (const row of rows) {
		const text = (row.text ?? "").trim();
		if (!text || !Number.isFinite(row.tSec)) continue;
		const key = text.toLowerCase();
		const group: Group = groups.get(key) ?? { spellings: new Map(), spans: [], count: 0, score: 0 };
		group.score = Math.max(group.score, Number.isFinite(row.score) ? row.score : 0);
		group.spellings.set(text, (group.spellings.get(text) ?? 0) + 1);
		group.count += 1;
		const end = typeof row.tEndSec === "number" && row.tEndSec > row.tSec ? row.tEndSec : row.tSec;
		group.spans.push([row.tSec, end]);
		groups.set(key, group);
	}
	const out: OverviewText[] = [];
	for (const group of groups.values()) {
		const [text] = [...group.spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] as [
			string,
			number,
		];
		const spans = group.spans.sort((a, b) => a[0] - b[0]);
		const joined: Array<[number, number]> = [];
		for (const span of spans) {
			const last = joined[joined.length - 1];
			if (last && span[0] <= last[1] + stepSec) last[1] = Math.max(last[1], span[1]);
			else joined.push([round2(span[0]), round2(span[1])]);
		}
		out.push({ text, count: group.count, spans: joined, score: group.score });
	}
	return out.sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
}

/** Everything the timeline and the Whole video view read, with no boxes. */
export function buildVisionOverview(source: VisionSource): VisionOverview {
	const times = [...source.faces.map((f) => f.tSec), ...source.objects.map((o) => o.tSec)];
	const stepSec = gridStep(
		times.length > 1 ? times : source.moments.map((m) => m.tSec),
	);
	const stillMap = new Map<number, OverviewStill>();
	const stillAt = (t: number): OverviewStill => {
		const key = round2(t);
		const held = stillMap.get(key);
		if (held) return held;
		const still: OverviewStill = [key, 0, 0];
		stillMap.set(key, still);
		return still;
	};
	for (const face of source.faces) stillAt(face.tSec)[1] += 1;
	for (const object of source.objects) {
		const still = stillAt(object.tSec);
		if (!isPerson(object.label)) still[2] += 1;
	}
	const stills = [...stillMap.values()].sort((a, b) => a[0] - b[0]);

	let lastSeen = 0;
	for (const still of stills) lastSeen = Math.max(lastSeen, still[0]);
	for (const m of source.moments) lastSeen = Math.max(lastSeen, typeof m.tEndSec === "number" ? m.tEndSec : m.tSec);
	for (const r of source.text) lastSeen = Math.max(lastSeen, typeof r.tEndSec === "number" ? r.tEndSec : r.tSec);
	const durationSec =
		typeof source.durationSec === "number" && source.durationSec > 0 ? source.durationSec : lastSeen;

	const captions = captionsFromMoments(source.moments, durationSec);
	const labels = foldLabels([
		...source.tags.map((tag) => ({ kind: tag.kind, label: tag.label, tSec: tag.tSec })),
		...source.objects.map((object) => ({ kind: "object" as const, label: object.label, tSec: object.tSec })),
	]);
	const stillUrls: Array<[number, string]> = [];
	const seenStill = new Set<number>();
	for (const row of source.moments) {
		const url = row.stillUrl;
		if (typeof url !== "string" || !/^https?:\/\//.test(url) || url.length > MAX_STILL_URL_LENGTH) continue;
		const t = round2(row.tSec);
		if (seenStill.has(t)) continue;
		seenStill.add(t);
		stillUrls.push([t, url]);
	}
	stillUrls.sort((a, b) => a[0] - b[0]);
	const picks = source.turns?.length ? voiceFaces(source.faces) : [];
	// The recorded frame is the one text was read from. Faces and objects that run past it were read from the source's own pixels.
	const textFrame = source.frame ?? null;
	let right = 0;
	let bottom = 0;
	for (const row of [...source.faces, ...source.objects]) {
		if (!row.box) continue;
		right = Math.max(right, row.box.x + row.box.width);
		bottom = Math.max(bottom, row.box.y + row.box.height);
	}
	const boxFrame = textFrame && (right > textFrame.width * 1.03 || bottom > textFrame.height * 1.03) ? null : textFrame;

	return {
		durationSec,
		status: source.status,
		frame: boxFrame,
		textFrame,
		stepSec,
		counts: {
			faces: source.faces.length,
			objects: source.objects.length,
			textLines: source.text.length,
			moments: source.moments.length,
			tags: source.tags.length,
			distinctCaptions: new Set(captions.map((c) => c.caption.toLowerCase())).size,
		},
		stills,
		captions,
		labels,
		text: foldText(source.text, stepSec),
		stillUrls,
		...(source.turns?.length
			? { turns: source.turns.map((t): [number, number, number] => [t.voice, round2(t.start), round2(t.end)]) }
			: {}),
		...(picks.length ? { voiceFaces: picks } : {}),
	};
}

/** The overview without what is only nice to have, when a long file would pass the response limit. */
export function trimOverview(overview: VisionOverview, maxBytes: number): VisionOverview {
	let out = overview;
	const size = (value: VisionOverview) => JSON.stringify(value).length;
	if (size(out) <= maxBytes) return out;
	out = { ...out, stillUrls: [] };
	if (size(out) <= maxBytes) return out;
	out = { ...out, text: out.text.slice(0, 500), labels: out.labels.slice(0, 500) };
	if (size(out) <= maxBytes) return out;
	return { ...out, captions: out.captions.filter((_, i) => i % 2 === 0) };
}

export type MomentSnapshot = {
	/** The caption that covers this time, with its other fields. */
	moment: MomentRow | null;
	faces: DetailFace[];
	objects: DetailObject[];
	text: DetailText[];
	tags: DetailTag[];
};

/** The nearest sampled rows to `t`, none when the nearest is further than `within`. */
function nearestRows<T extends { tSec: number }>(rows: readonly T[], t: number, within: number): T[] {
	let best: number | null = null;
	for (const row of rows) {
		const gap = Math.abs(row.tSec - t);
		if (gap <= within && (best === null || gap < Math.abs(best - t))) best = row.tSec;
	}
	return best === null ? [] : rows.filter((row) => row.tSec === best);
}

/** The text lines on screen at a time. */
export function textAt(rows: readonly DetailText[], t: number, stepSec = DEFAULT_STEP_SEC): DetailText[] {
	return rows.filter((row) => {
		const end = typeof row.tEndSec === "number" && row.tEndSec > row.tSec ? row.tEndSec : row.tSec + stepSec;
		return t >= row.tSec && t < end;
	});
}

/** What was saved for one time. */
export function rowsAt(rows: VisionDetailRows, t: number, stepSec = DEFAULT_STEP_SEC): MomentSnapshot {
	const within = Math.max(stepSec / 2, 0.5) + 0.01;
	let moment: MomentRow | null = null;
	for (const row of rows.moments) {
		if (!CAPTION_KINDS.has(row.kind) || !row.caption) continue;
		const end = typeof row.tEndSec === "number" && row.tEndSec > row.tSec ? row.tEndSec : row.tSec + stepSec;
		if (t >= row.tSec && t < end && (!moment || moment.kind !== "caption" || row.kind === "caption")) {
			moment = row;
		}
	}
	return {
		moment,
		faces: nearestRows(rows.faces, t, within),
		objects: nearestRows(rows.objects, t, within),
		text: textAt(rows.text, t, stepSec),
		tags: nearestRows(rows.tags, t, within),
	};
}

/** Rows that touch a window, by time, for one page of a file. */
export function rowsInWindow(source: VisionDetailRows, from: number, to: number): VisionDetailRows {
	const inSpan = (t: number, end?: number | null) => (typeof end === "number" ? end : t) >= from && t <= to;
	return {
		faces: source.faces.filter((r) => inSpan(r.tSec)),
		objects: source.objects.filter((r) => inSpan(r.tSec)),
		text: source.text.filter((r) => inSpan(r.tSec, r.tEndSec)),
		moments: source.moments.filter((r) => inSpan(r.tSec, r.tEndSec)),
		tags: source.tags.filter((r) => inSpan(r.tSec)),
		...(source.appearance ? { appearance: source.appearance.filter((r) => inSpan(r.tSec)) } : {}),
	};
}

export type RangeSummary = {
	captions: Array<{ caption: string; count: number; t: number }>;
	labels: Array<{ kind: LabelKind; label: string; count: number }>;
	text: Array<{ text: string; t: number }>;
	faces: { max: number; stills: number };
};

/** What a selection holds: what the Selection scope lists. */
export function summarizeRange(overview: VisionOverview, t0: number, t1: number): RangeSummary {
	const captions = new Map<string, { caption: string; count: number; t: number }>();
	for (const row of overview.captions) {
		if (row.end <= t0 || row.t >= t1) continue;
		const key = row.caption.toLowerCase();
		const held = captions.get(key);
		if (held) held.count += 1;
		else captions.set(key, { caption: row.caption, count: 1, t: row.t });
	}
	const labels: RangeSummary["labels"] = [];
	for (const label of overview.labels) {
		const count = label.times.filter((t) => t >= t0 && t <= t1).length;
		if (count > 0) labels.push({ kind: label.kind, label: label.label, count });
	}
	const text: RangeSummary["text"] = [];
	for (const line of overview.text) {
		const span = line.spans.find(([from, to]) => to >= t0 && from <= t1);
		if (span) text.push({ text: line.text, t: Math.max(t0, span[0]) });
	}
	const stills = overview.stills.filter((s) => s[0] >= t0 && s[0] <= t1);
	return {
		captions: [...captions.values()].sort((a, b) => a.t - b.t),
		labels: labels.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
		text: text.sort((a, b) => a.t - b.t),
		faces: { max: stills.reduce((most, s) => Math.max(most, s[1]), 0), stills: stills.length },
	};
}

function hitSources(hit: RangeHit): MatchSource[] {
	if (hit.matchedOn?.length) return [...hit.matchedOn];
	if (hit.source) return [hit.source];
	if (hit.kind === "spoken") return ["transcript"];
	if (hit.kind === "vision") return ["visual"];
	return [];
}

/**
 * Hits close together as one range to watch. A match on the file's name says
 * nothing about a time in it, so it is left out. Best score first; a hit marked
 * `standing` chains nothing: they make one row, ranked by its score like the rest.
 */
export function momentRanges(hits: readonly RangeHit[], gapSec = 10): VisionRange[] {
	const usable = hits
		.map((hit) => {
			const t0 = Number(hit.t0);
			const t1 = Number(hit.t1);
			return { hit, t0, t1: Math.max(t0, Number.isFinite(t1) ? t1 : t0), sources: hitSources(hit) };
		})
		.filter(({ t0, sources }) => Number.isFinite(t0) && !(sources.length === 1 && sources[0] === "name"))
		.sort((a, b) => a.t0 - b.t0);
	type Usable = (typeof usable)[number];
	// One range from a group of hits: the first opens it, the rest widen it.
	const asRange = (group: readonly Usable[]): VisionRange => {
		let range: VisionRange | null = null;
		for (const { hit, t0, t1, sources } of group) {
			const score = typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0;
			const snippet = hit.snippet ?? hit.text;
			if (!range) {
				range = { t0, t1, ...(snippet ? { snippet } : {}), matchedOn: [...sources], score };
				if (hit.standing === true) {
					range.standing = true;
					if (typeof hit.coverage === "number") range.coverage = hit.coverage;
				}
				continue;
			}
			range.t1 = Math.max(range.t1, t1);
			for (const source of sources) if (!range.matchedOn.includes(source)) range.matchedOn.push(source);
			if (score > range.score || (!range.snippet && snippet)) {
				range.score = Math.max(range.score, score);
				if (snippet) range.snippet = snippet;
			}
		}
		return range as VisionRange;
	};
	// Standing hits are one group whatever their times; the rest group by the gap.
	const standing = usable.filter(({ hit }) => hit.standing === true);
	const groups = clusterByGap(usable.filter(({ hit }) => hit.standing !== true), gapSec);
	if (standing.length > 0) groups.push(standing);
	// In the order their first hits came, so ranges that tie on everything keep their old order.
	const ranges = groups
		.map((group) => ({ first: usable.indexOf(group[0]), range: asRange(group) }))
		.sort((a, b) => a.first - b.first)
		.map((entry) => entry.range);
	ranges.sort((a, b) => b.score - a.score || b.t1 - b.t0 - (a.t1 - a.t0) || a.t0 - b.t0);
	return ranges;
}

/** Marks the hits of a matcher that covers most of the file, for hits this browser found itself. */
export function markStandingHits<T extends RangeHit>(hits: readonly T[], durationSec?: number | null): T[] {
	const coverage = coverageFromHits(
		hits.map((hit) => ({ source: hit.source, t0: Number(hit.t0) || 0, t1: Number(hit.t1) || 0 })),
		durationSec,
	);
	const standing = mostlySources(coverage);
	return hits.map((hit) =>
		hit.source && standing.has(hit.source) ? { ...hit, standing: true, coverage: coverage?.share ?? 0 } : hit,
	);
}

/** Where a name, logo, object or line of text is on screen, in time order. */
export function rangesForLabel(
	overview: VisionOverview,
	pick: { kind: LabelKind; label: string } | { text: string },
	gapSec = 10,
): VisionRange[] {
	const step = overview.stepSec;
	let hits: RangeHit[] = [];
	if ("text" in pick) {
		const key = pick.text.toLowerCase();
		const line = overview.text.find((row) => row.text.toLowerCase() === key);
		hits = (line?.spans ?? []).map(([t0, t1]) => ({
			t0,
			t1: t1 > t0 ? t1 : t0 + step,
			snippet: line?.text,
			source: "ocr" as const,
			score: 1,
		}));
	} else {
		const key = pick.label.toLowerCase();
		const label = overview.labels.find((row) => row.kind === pick.kind && row.label.toLowerCase() === key);
		const source: MatchSource = pick.kind === "object" ? "object" : "entity";
		hits = (label?.times ?? []).map((t) => ({ t0: t, t1: t + step, snippet: label?.label, source, score: 1 }));
	}
	return momentRanges(hits, gapSec).sort((a, b) => a.t0 - b.t0);
}

export type VisionChapter = { t0: number; t1: number; title: string; captions: number };

function captionWords(caption: OverviewCaption): Set<string> {
	return sceneWords(`${caption.caption} ${caption.setting ?? ""}`);
}

const wordOverlap = jaccard;

/**
 * Neighbouring captions that say much the same thing as one chapter. Each
 * caption is compared with the chapter so far, so a slow change splits where a
 * step-by-step comparison would not. A chapter shorter than `minSec` joins the
 * one before it. No model: this reads stored words only.
 */
export function buildChapters(
	captions: readonly OverviewCaption[],
	opts: { overlap?: number; minSec?: number } = {},
): VisionChapter[] {
	// Set on a 72-minute two-person call with screen shares: 0.15 gave its six real
	// sections, 0.25 cut one layout into 27 chapters with the same title.
	const overlap = opts.overlap ?? 0.15;
	const minSec = opts.minSec ?? 20;
	const open: Array<VisionChapter & { words: Map<string, number> }> = [];
	for (const caption of captions) {
		const words = captionWords(caption);
		const current = open[open.length - 1];
		if (current) {
			// The chapter's words said in at least a quarter of its captions, so one odd line does not widen it.
			const floor = Math.max(1, Math.ceil(current.captions / 4));
			const common = new Set([...current.words].filter(([, n]) => n >= floor).map(([w]) => w));
			if (wordOverlap(words, common) >= overlap) {
				current.t1 = Math.max(current.t1, caption.end);
				current.captions += 1;
				for (const word of words) current.words.set(word, (current.words.get(word) ?? 0) + 1);
				continue;
			}
		}
		open.push({
			t0: caption.t,
			t1: caption.end,
			title: caption.caption,
			captions: 1,
			words: new Map([...words].map((w) => [w, 1])),
		});
	}
	const merged: VisionChapter[] = [];
	for (const { t0, t1, title, captions: count } of open) {
		const last = merged[merged.length - 1];
		if (last && t1 - t0 < minSec) {
			last.t1 = Math.max(last.t1, t1);
			last.captions += count;
			continue;
		}
		merged.push({ t0, t1, title, captions: count });
	}
	// A short opener has nothing before it to join, so the next chapter takes it.
	const first = merged[0];
	const second = merged[1];
	if (first && second && first.t1 - first.t0 < minSec) {
		merged.splice(0, 2, { ...second, t0: first.t0, title: first.title, captions: first.captions + second.captions });
	}
	return merged;
}

export type SuggestionGroup = {
	id: "broll" | "text" | "tagged" | "solo";
	title: string;
	ranges: VisionRange[];
};

/** A timed word, from the transcript. */
export type RangeWord = { text: string; start: number; end: number };

const SUGGESTIONS_PER_GROUP = 12;
const BROLL_MIN_SEC = 3;
const TEXT_MIN_SEC = 2;
const TEXT_MAX_SEC = 30;
const SOLO_MIN_SEC = 5;
const SOLO_MAX_SEC = 60;
/** On screen for this share of the file: a name label or a watermark, not a moment. */
const PERSISTENT_SHARE = 0.4;
/** Below this the reader is usually guessing at a blur or a sign in the background. */
const TEXT_MIN_SCORE = 0.9;
/** A title holds once. A line that keeps coming back is a sign in the room. */
const TEXT_MAX_SPANS = 3;
const TEXT_MIN_LETTERS = 4;

function indexDone(status: string): boolean {
	return status === "done";
}

function hasWordsBetween(words: readonly RangeWord[], t0: number, t1: number): boolean {
	return words.some((w) => w.end > t0 && w.start < t1);
}

function runsOf(stills: readonly OverviewStill[], stepSec: number, wanted: (s: OverviewStill) => boolean) {
	const runs: Array<[number, number]> = [];
	for (const still of stills) {
		const last = runs[runs.length - 1];
		if (!wanted(still)) continue;
		if (last && still[0] - last[1] <= stepSec * 1.5) last[1] = still[0] + stepSec;
		else runs.push([still[0], still[0] + stepSec]);
	}
	return runs;
}

function longestFirst(ranges: VisionRange[]): VisionRange[] {
	return [...ranges].sort((a, b) => b.t1 - b.t0 - (a.t1 - a.t0) || a.t0 - b.t0).slice(0, SUGGESTIONS_PER_GROUP);
}

/**
 * Ranges worth a look, found in stored rows. These say what was found, not that
 * it would make a good clip. A group whose pass has not finished is left out,
 * since an absent row there means not looked at, not not there.
 *
 * `words` are on the same clock as the overview.
 */
export function suggestRanges(overview: VisionOverview, words: readonly RangeWord[] = []): SuggestionGroup[] {
	const groups: SuggestionGroup[] = [];
	const step = overview.stepSec;
	const facesRead = indexDone(overview.status.index);
	const captionsRead = overview.captions.length > 0;

	if (facesRead && captionsRead) {
		const ranges: VisionRange[] = runsOf(overview.stills, step, (s) => s[1] === 0)
			.filter(([t0, t1]) => t1 - t0 >= BROLL_MIN_SEC)
			.map(([t0, t1]) => ({
				t0,
				t1,
				snippet: overview.captions.find((c) => c.end > t0 && c.t < t1)?.caption,
				matchedOn: ["caption"],
				score: 0,
			}));
		if (ranges.length) groups.push({ id: "broll", title: "No faces in frame", ranges: longestFirst(ranges) });
	}

	if (facesRead) {
		const ranges: VisionRange[] = [];
		for (const line of overview.text) {
			const covered = line.spans.reduce((sum, [a, b]) => sum + (b - a), 0);
			if (overview.durationSec > 0 && covered / overview.durationSec >= PERSISTENT_SHARE) continue;
			if (line.score < TEXT_MIN_SCORE || line.spans.length > TEXT_MAX_SPANS) continue;
			if ((line.text.match(/\p{L}/gu)?.length ?? 0) < TEXT_MIN_LETTERS) continue;
			for (const [t0, t1] of line.spans) {
				if (t1 - t0 < TEXT_MIN_SEC || t1 - t0 > TEXT_MAX_SEC) continue;
				ranges.push({ t0, t1, snippet: line.text, matchedOn: ["ocr"], score: 0 });
			}
		}
		const merged = momentRanges(ranges, step).sort((a, b) => a.t0 - b.t0);
		if (merged.length) {
			groups.push({ id: "text", title: "Text on screen", ranges: merged.slice(0, SUGGESTIONS_PER_GROUP) });
		}
	}

	if (overview.labels.length) {
		const ranges: VisionRange[] = [];
		for (const label of overview.labels) {
			if (label.kind !== "logo" && label.kind !== "product") continue;
			if (overview.durationSec > 0 && (label.count * step) / overview.durationSec >= PERSISTENT_SHARE) continue;
			for (const range of rangesForLabel(overview, { kind: label.kind, label: label.label })) {
				ranges.push({ ...range, snippet: label.label });
			}
		}
		if (ranges.length) groups.push({ id: "tagged", title: "Products and logos", ranges: longestFirst(ranges) });
	}

	if (facesRead && words.length) {
		const ranges: VisionRange[] = [];
		for (const [from, to] of runsOf(overview.stills, step, (s) => s[1] === 1)) {
			for (let t0 = from; to - t0 >= SOLO_MIN_SEC; t0 += SOLO_MAX_SEC) {
				const t1 = Math.min(to, t0 + SOLO_MAX_SEC);
				if (!hasWordsBetween(words, t0, t1)) continue;
				ranges.push({ t0, t1, matchedOn: ["transcript"], score: 0 });
			}
		}
		if (ranges.length) groups.push({ id: "solo", title: "One person speaking", ranges: longestFirst(ranges) });
	}
	return groups;
}

/** Bars for a lane: the strongest value in each pixel column of the view. */
export function laneBuckets(
	points: ReadonlyArray<readonly [number, number, number?]>,
	from: number,
	to: number,
	columns: number,
	holdSec = 0,
): number[] {
	const out = new Array<number>(Math.max(0, columns)).fill(0);
	const span = to - from;
	if (!(span > 0) || columns <= 0) return out;
	const columnOf = (t: number) => Math.min(columns - 1, Math.floor(((t - from) / span) * columns));
	for (const [t, value, until] of points) {
		const end = until ?? t + holdSec;
		if (end < from || t > to) continue;
		const first = columnOf(Math.max(t, from));
		// The end itself belongs to the next sample, so it paints only when the
		// point has no length at all.
		const last = end > t ? Math.max(first, Math.ceil(((Math.min(end, to) - from) / span) * columns) - 1) : first;
		for (let column = first; column <= Math.min(last, columns - 1); column++) {
			out[column] = Math.max(out[column] ?? 0, value);
		}
	}
	return out;
}

/** A view of the file `span` seconds wide around `center`, kept inside it. */
export function clampView(center: number, span: number, durationSec: number): { from: number; to: number } {
	const width = Math.min(Math.max(span, Math.min(durationSec, 4)), durationSec);
	const from = Math.max(0, Math.min(center - width / 2, durationSec - width));
	return { from, to: from + width };
}

/**
 * A typed time as seconds: "33:20", "1:02:05", or a bare "2000". Null when it
 * is not a time, so a mistyped box does not jump to zero.
 */
export function parseTimeInput(raw: string): number | null {
	const text = raw.trim();
	if (!text) return null;
	if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
	const parts = text.split(":");
	if (parts.length < 2 || parts.length > 3) return null;
	if (!parts.every((part, i) => (i === parts.length - 1 ? /^\d+(\.\d+)?$/ : /^\d+$/).test(part))) return null;
	const numbers = parts.map(Number);
	if (numbers.slice(1).some((n) => n >= 60)) return null;
	return numbers.reduce((total, n) => total * 60 + n, 0);
}

export function formatClock(sec: number): string {
	const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0));
	const hours = Math.floor(s / 3600);
	const minutes = Math.floor((s % 3600) / 60);
	const seconds = String(s % 60).padStart(2, "0");
	return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** The words a time range touches, by index. Null when it holds no speech. */
export function wordIndexesInRange(
	words: readonly RangeWord[],
	startSec: number,
	endSec: number,
): { from: number; to: number } | null {
	let from = -1;
	let to = -1;
	for (let i = 0; i < words.length; i++) {
		const word = words[i] as RangeWord;
		if (word.end > startSec && word.start < endSec) {
			if (from < 0) from = i;
			to = i;
		}
	}
	return from < 0 ? null : { from, to };
}

export type SnappedRange = {
	startSec: number;
	endSec: number;
	/** Whether either edge moved, so the UI can offer to undo it. */
	snapped: boolean;
};

const SENTENCE_END = /[.!?]["')\]]*$/;
/** A silence this long at an edge means nothing is being said there. */
const SPEECH_GAP_SEC = 0.7;

/**
 * A vision range moved out to clean speech edges. Vision times sit on a grid of
 * seconds, so they can land mid-sentence. An edge in speech moves out to the
 * sentence boundary when one is within `sentenceWithinSec`, otherwise to the
 * edge of the word. An edge in silence stays where it is.
 */
export function snapRangeToWords(
	words: readonly RangeWord[],
	startSec: number,
	endSec: number,
	sentenceWithinSec = 3,
): SnappedRange {
	if (words.length === 0) return { startSec, endSec, snapped: false };
	let start = startSec;
	let end = endSec;

	// The start edge is in speech when a word covers it, or one ends just before and another starts just after.
	const nextIndex = words.findIndex((w) => w.end > startSec);
	if (nextIndex >= 0) {
		const next = words[nextIndex] as RangeWord;
		const prev = words[nextIndex - 1];
		const inWord = next.start <= startSec;
		const betweenWords =
			prev != null && startSec - prev.end < SPEECH_GAP_SEC && next.start - startSec < SPEECH_GAP_SEC;
		if (inWord || betweenWords) {
			let edge = inWord ? nextIndex : nextIndex - 1;
			let sentence = -1;
			for (let i = edge; i >= 0; i--) {
				const word = words[i] as RangeWord;
				if (startSec - word.start > sentenceWithinSec) break;
				const before = words[i - 1];
				if (!before || SENTENCE_END.test(before.text.trim())) {
					sentence = i;
					break;
				}
			}
			if (sentence >= 0) edge = sentence;
			start = Math.min(startSec, (words[edge] as RangeWord).start);
		}
	}

	let lastIndex = -1;
	for (let i = words.length - 1; i >= 0; i--) {
		if ((words[i] as RangeWord).start < endSec) {
			lastIndex = i;
			break;
		}
	}
	if (lastIndex >= 0) {
		const last = words[lastIndex] as RangeWord;
		const after = words[lastIndex + 1];
		const inWord = last.end >= endSec;
		const betweenWords =
			after != null && endSec - last.end < SPEECH_GAP_SEC && after.start - endSec < SPEECH_GAP_SEC;
		if (inWord || betweenWords) {
			let edge = inWord ? lastIndex : lastIndex + 1;
			let sentence = -1;
			for (let i = edge; i < words.length; i++) {
				const word = words[i] as RangeWord;
				if (word.end - endSec > sentenceWithinSec) break;
				if (SENTENCE_END.test(word.text.trim())) {
					sentence = i;
					break;
				}
			}
			if (sentence >= 0) edge = sentence;
			end = Math.max(endSec, (words[edge] as RangeWord).end);
		}
	}
	return { startSec: start, endSec: end, snapped: start !== startSec || end !== endSec };
}
