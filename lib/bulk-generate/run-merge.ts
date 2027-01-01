/**
 * run-merge.ts — the generate engine for one template per ratio.
 *
 * This replaces the planner's slide-stacking path (`combineTemplatesForRow`).
 * There is nothing to combine any more: each target ratio already has its own
 * template, laid out at that size, with intro/footage/overlays/outro as clips
 * carrying timing policies. Generate's job is to hydrate a row into that
 * template, resolve the elastic timing against the row's real footage, and
 * create one output per size.
 *
 * The loop order is **job, then ratio** — every size of one video finishes
 * before the next video starts. Doing it the other way round (all rows at 9:16,
 * then all rows at 16:9) means a stopped run leaves half the sizes missing for
 * every video instead of a clean prefix of finished ones.
 */

import { spliceClipMeta } from "@/lib/caption/srt";
import { isBackgroundClip } from "@/lib/editor/background-track";
import { hasLaterShots } from "@/lib/clip/row-shots";
import { AFTER_FOOTAGE_SLACK_SEC, EDGE_SEC, type FootageGap, type FootageRun, readClipTiming, resolveEditTiming, timedClipId, withClipTiming } from "@/lib/clip/timing";
import { readClipMergeKey, withClipMergeKey } from "@/lib/clip/merge";
import { createEditCopies } from "@/lib/clip/copies";
import type { ShotstackEdit } from "./combine";
import {
	applyRowValuesToMerge,
	mergeToken,
	mergeValueIsReal,
	normalizeMergeKey,
	upsertMergeEntry,
	wholeMergeKey,
} from "./merge-keys";
import {
	activeMergeRows,
	createMergeRow,
	mergeRowValues,
	type ClipMatchSettings,
	type MergeClipIdea,
	type MergeData,
	type MergeRow,
} from "./merge-data";
import { expandBoundVideoToHops, hasTheseShots, takeOutLaterShots } from "./merge-ai-place";
import {
	isMergeAiReady,
	mergeRowRenderValues,
	resolveMergeAiSpec,
	type MergeAiSpec,
} from "./merge-ai-spec";
import { CLIP_SRC_MERGE_KEY, type RatioOutput } from "./types";
import type { ClipSpan } from "./clip-spans";
import { resolveRowTemplate } from "./row-templates";
import { lineageFromRow } from "./lineage";

export interface MergeGenerateContext {
	templatesApiBase: string;
	templatesApiQuery: string;
	/**
	 * Where templates are read and each output's instance is written when
	 * they are not on our servers: a guest's (and a pipeline saved on this
	 * device) live in this browser (services/guest-generate.ts). Unset, the
	 * templates API above is used.
	 */
	templateStore?: MergeTemplateStore;
}

/** Template I/O for a run whose templates are not on our servers. */
export interface MergeTemplateStore {
	readEdit(templateId: string): Promise<ShotstackEdit | null>;
	createInstance(opts: {
		name: string;
		edit: ShotstackEdit;
		parentTemplateId: string;
		mergeRowId: string;
		groupId: string | null;
	}): Promise<string>;
}

/** A liked clip the palette can match onto a row's footage field. */
export interface GenerateLikedClip {
	id: string;
	sourceUrl?: string;
	startSec?: number;
	endSec?: number;
	title?: string;
	text?: string;
	provider?: string;
	providerFileId?: string;
	sourceId?: string;
	editedWords?: Array<{ text: string; start: number; end: number; deleted?: boolean }>;
	/** A joined clip's stretches in play order; each is reframed and laid on the timeline in turn. */
	spans?: ClipSpan[];
}

/** Rebuild a generate clip from a row's persisted idea snapshot. */
export function generateClipFromIdea(idea: MergeClipIdea): GenerateLikedClip {
	return {
		id: idea.id,
		title: idea.title,
		text: idea.text,
		sourceUrl: idea.sourceUrl,
		startSec: idea.startSec,
		endSec: idea.endSec,
		provider: idea.provider,
		providerFileId: idea.providerFileId,
		sourceId: idea.sourceId,
		...(idea.spans ? { spans: idea.spans } : {}),
	};
}

/** Fill gaps on a live palette clip from the row snapshot (or the reverse). */
export function mergeClipWithIdea(
	clip: GenerateLikedClip,
	idea?: MergeClipIdea | null,
): GenerateLikedClip {
	if (!idea) return clip;
	return {
		...clip,
		title: clip.title || idea.title,
		text: clip.text || idea.text,
		sourceUrl: clip.sourceUrl || idea.sourceUrl,
		startSec: clip.startSec ?? idea.startSec,
		endSec: clip.endSec ?? idea.endSec,
		provider: clip.provider || idea.provider,
		providerFileId: clip.providerFileId || idea.providerFileId,
		sourceId: clip.sourceId || idea.sourceId,
		...(clip.spans ?? idea.spans ? { spans: clip.spans ?? idea.spans } : {}),
	};
}

/** Clip ideas stored on the table, so a run does not need the live palette. */
export function likedClipsFromMergeData(data: MergeData | null | undefined): GenerateLikedClip[] {
	const out: GenerateLikedClip[] = [];
	const seen = new Set<string>();
	for (const row of data?.rows ?? []) {
		for (const idea of Object.values(row.clipIdeas ?? {})) {
			if (seen.has(idea.id)) continue;
			seen.add(idea.id);
			out.push(generateClipFromIdea(idea));
		}
	}
	return out;
}

/** Live palette first, then any idea snapshots the table has that the palette does not. */
export function mergeLikedClipsWithRows(
	liked: GenerateLikedClip[],
	mergeData: MergeData | null | undefined,
): GenerateLikedClip[] {
	const fromRows = likedClipsFromMergeData(mergeData);
	if (fromRows.length === 0) return liked;
	const have = new Set(liked.map((c) => c.id));
	return [...liked, ...fromRows.filter((c) => !have.has(c.id))];
}

/** One unit of work: a row, optionally paired with a liked clip. */
export interface GenerateJob {
	/** 1-based position in the run, for names and progress. */
	index: number;
	row: MergeRow;
	/** Position of `row` in the non-ignored table. */
	rowIndex: number;
	clip?: GenerateLikedClip;
	label: string;
}

export interface RunMergeGenerateOptions {
	context: MergeGenerateContext;
	/** One template id per ratio id, each already that canvas size. */
	templatesByRatio: Record<string, string>;
	/** Concrete pixel sizes, in the order they should be rendered. */
	ratios: RatioOutput[];
	mergeData: MergeData;
	clipMatch?: ClipMatchSettings;
	likedClips?: GenerateLikedClip[];
	/** Base name for created templates (usually the pipeline name). */
	baseName: string;
	pipelineId?: string | null;
	groupId?: string | null;
	/** Inclusive 1-based slice of the job list. Omit to run every job. */
	jobRange?: { from: number; to: number };
	/**
	 * Reframe a clip window into per-ratio footage URLs. Injected by the caller
	 * (browser WebCodecs), cached per source+window for the run.
	 */
	reframeClip?: (args: {
		sourceUrl: string;
		startSec: number;
		endSec: number;
		/** Source identity, so reframe can read the vision index's text boxes. */
		provider?: string;
		fileId?: string;
	}) => Promise<{ urlsByRatio: Record<string, string>; durationSec: number } | null>;
	/**
	 * Measure a media URL's duration, so `length: "source"` clips resolve against
	 * the row's actual footage rather than the fallback's length.
	 */
	measureDuration?: (url: string) => Promise<number | undefined>;
	/** The caller lays a voice over each video after it is made (a narrated deck), so none is ended with footage that is over early. */
	keepsLength?: boolean;
	onStatus?: (message: string | null) => void;
	onProgress?: (completed: number, total: number, lastId?: string) => void;
	/** Fired after each size is created, so the caller can render and queue it. */
	onOutputCreated?: (info: {
		job: GenerateJob;
		ratioId: string;
		templateId: string;
		name: string;
		values: Record<string, string>;
		/** The created edit's end, after timing resolved. */
		timelineSec?: number;
		/** How long that edit plays the CLIP_SRC footage, when a clip binds it. */
		footageSec?: number;
		/** Where the row's footage was over before its place in the template, and the video goes on. */
		footageGaps?: FootageGap[];
	}) => void | Promise<void>;
	/**
	 * Produce a row's still or storyline hops and wait until they have URLs.
	 * Required when the row has an AI spec that is not already `ready`.
	 */
	prepareRowAi?: (
		row: MergeRow,
		spec: MergeAiSpec,
	) => Promise<MergeRow>;
	/** Persist hop/still status onto the live Merge Data table. */
	onRowAiUpdated?: (row: MergeRow) => void;
	source?: Record<string, unknown> | null;
}

export interface RunMergeGenerateResult {
	createdIds: string[];
	/** One entry per failed job/size; the batch continues past a bad row. */
	errors: Array<{ job: string; message: string }>;
	jobCount: number;
}

/** Thrown when a target ratio has no template — never silently reframed. */
export class MissingRatioTemplateError extends Error {
	constructor(public readonly ratios: string[]) {
		super(
			`Assign a template for ${ratios.join(", ")}. Each target ratio needs its own template at that size.`,
		);
		this.name = "MissingRatioTemplateError";
	}
}

function buildUrl(ctx: MergeGenerateContext, path: string): string {
	const url = `${ctx.templatesApiBase}${path}`;
	if (!ctx.templatesApiQuery) return url;
	return url.includes("?")
		? `${url}&${ctx.templatesApiQuery}`
		: `${url}?${ctx.templatesApiQuery}`;
}

async function fetchTemplateEdit(
	ctx: MergeGenerateContext,
	id: string,
): Promise<ShotstackEdit | null> {
	if (ctx.templateStore) return ctx.templateStore.readEdit(id);
	const res = await fetch(buildUrl(ctx, `/${id}`), { credentials: "include" });
	if (!res.ok) return null;
	const body = (await res.json().catch(() => null)) as
		| { edit?: ShotstackEdit }
		| null;
	return body?.edit ?? null;
}

/** First non-empty of TITLE, FIRST_NAME, the clip idea, or the job number. */
function jobLabel(row: MergeRow, index: number, clipTitle?: string): string {
	const values = mergeRowValues(row);
	const named = values.TITLE || values.FIRST_NAME;
	if (named && clipTitle) return `${named} · ${clipTitle}`;
	return named || clipTitle || `row ${index}`;
}

function selectedLikedClips(
	clipMatch: ClipMatchSettings | undefined,
	likedClips: GenerateLikedClip[],
): GenerateLikedClip[] {
	return clipMatch?.clipIds?.length
		? likedClips.filter((c) => clipMatch.clipIds!.includes(c.id))
		: likedClips;
}

/**
 * Expand the table into the run's job list.
 *
 * `expand: "clips×rows"` runs every liked clip against every row — clip 1 with
 * all rows, then clip 2 — so a batch that stops early has finished whole clips.
 *
 * An empty table plus liked clips is still a run: one video per selected clip.
 * That is what "I liked 3 clips, generate 3 videos" means, and it used to leave
 * Generate disabled with "Add a row first".
 */
export function expandGenerateJobs(
	mergeData: MergeData,
	clipMatch: ClipMatchSettings | undefined,
	likedClips: GenerateLikedClip[] = [],
): GenerateJob[] {
	const rows = activeMergeRows(mergeData);
	const wanted = selectedLikedClips(clipMatch, likedClips);
	const jobs: GenerateJob[] = [];

	if (clipMatch?.expand === "clips×rows") {
		const bases = rows.length > 0 ? rows : [createMergeRow()];
		for (const clip of wanted) {
			for (let r = 0; r < bases.length; r++) {
				const index = jobs.length + 1;
				jobs.push({
					index,
					row: bases[r],
					rowIndex: r,
					clip,
					label: jobLabel(bases[r], r + 1, clip.title || clip.id),
				});
			}
		}
		return jobs;
	}

	if (rows.length === 0 && wanted.length > 0) {
		return wanted.map((clip, i) => ({
			index: i + 1,
			row: {
				id: `clip-${clip.id}`,
				values: {},
				clipBindings: { [CLIP_SRC_MERGE_KEY]: clip.id },
				clipIdeas: {
					[CLIP_SRC_MERGE_KEY]: {
						id: clip.id,
						title: clip.title,
						text: clip.text,
						startSec: clip.startSec ?? 0,
						endSec: clip.endSec ?? clip.startSec ?? 0,
						provider: clip.provider,
						providerFileId: clip.providerFileId,
						sourceUrl: clip.sourceUrl,
						sourceId: clip.sourceId,
					},
				},
			},
			rowIndex: i,
			clip,
			label: clip.title || `clip ${i + 1}`,
		}));
	}

	for (let r = 0; r < rows.length; r++) {
		const row = rows[r];
		const preview = resolveJobClip(
			{ index: r + 1, row, rowIndex: r, label: "" },
			CLIP_SRC_MERGE_KEY,
			clipMatch,
			likedClips,
		);
		jobs.push({
			index: r + 1,
			row,
			rowIndex: r,
			label: jobLabel(row, r + 1, preview?.title),
		});
	}
	if (jobs.length === 0) {
		const row = createMergeRow();
		return [{ index: 1, row, rowIndex: 0, label: jobLabel(row, 1) }];
	}
	return jobs;
}

/**
 * Resolve a job's footage field. First hit wins:
 *
 *  1. the cell holds an http(s) URL,
 *  2. the row pins a liked clip for this field (`clipBindings`),
 *  3. the cell is a clip number or id (`3`, `CLIP:3`),
 *  4. `clipMatch.defaultClipId` — the same clip on every row,
 *  5. nothing, so the template's fallback renders.
 */
export function resolveJobClip(
	job: GenerateJob,
	field: string,
	clipMatch: ClipMatchSettings | undefined,
	likedClips: GenerateLikedClip[] = [],
): GenerateLikedClip | null {
	// A multiplying run has already picked the clip for this job.
	if (job.clip) return job.clip;

	const key = normalizeMergeKey(field);
	const cell = (job.row.values[key] ?? "").trim();
	if (/^https?:\/\//i.test(cell)) return null;

	const idea = job.row.clipIdeas?.[key];
	const bound = job.row.clipBindings?.[key] ?? idea?.id;
	if (bound) {
		const hit = likedClips.find((c) => c.id === bound);
		if (hit) return mergeClipWithIdea(hit, idea);
		if (idea && idea.id === bound) return generateClipFromIdea(idea);
	}

	if (cell) {
		const byId = likedClips.find((c) => c.id === cell);
		if (byId) return byId;
		const m = /^(?:CLIP:)?(\d+)$/i.exec(cell);
		if (m) {
			// 1-based into the pipeline's liked-clip list, which is stable order.
			const hit = likedClips[Number(m[1]) - 1];
			if (hit) return hit;
		}
	}

	if (clipMatch?.defaultClipId) {
		const hit = likedClips.find((c) => c.id === clipMatch.defaultClipId);
		if (hit) return hit;
	}
	return null;
}

/**
 * Whether what a run makes depends on the pipeline's list of liked clips: one
 * video per clip, or a row whose clip has to be looked up in it (in the order of
 * `resolveJobClip`). A run like that cannot go on with a list that misses some:
 * clip 3 would be another clip, and a clip not in it the template's own footage.
 */
export function runNeedsClipList(
	mergeData: MergeData,
	clipMatch: ClipMatchSettings | undefined,
	likedClips: GenerateLikedClip[],
): boolean {
	const rows = activeMergeRows(mergeData);
	if (clipMatch?.expand === "clips×rows" || rows.length === 0) return true;
	const listed = (id: string) => likedClips.some((c) => c.id === id);
	return rows.some((row) => {
		const cell = (row.values[CLIP_SRC_MERGE_KEY] ?? "").trim();
		if (/^https?:\/\//i.test(cell)) return false;
		const idea = row.clipIdeas?.[CLIP_SRC_MERGE_KEY];
		const bound = row.clipBindings?.[CLIP_SRC_MERGE_KEY] ?? idea?.id;
		// A row can keep the clip it is bound to itself.
		if (bound) return idea?.id !== bound && !listed(bound);
		const named = cell || clipMatch?.defaultClipId;
		return !!named && !listed(named);
	});
}

/** A composed deck's keys: per-slide (`S3_MEDIA`) or a named asset's (`ASSET_COIN_1`). */
const COMPOSED_SLIDE_KEY = /^S\d+_|(^|_)ASSET_/;

function clipUsesFootageSlot(clip: Record<string, unknown>): boolean {
	const asset = clip.asset as { src?: string } | undefined;
	const src = typeof asset?.src === "string" ? asset.src : "";
	return (
		wholeMergeKey(src) === CLIP_SRC_MERGE_KEY ||
		readClipMergeKey(clip) === CLIP_SRC_MERGE_KEY
	);
}

/** What `ensureFootageSlot` did, so generate can fit the deck to the footage. */
export interface FootageSlot {
	/** The clip that now plays `CLIP_SRC`, when it has an id. */
	clipId: string | null;
	/**
	 * A composed deck's own footage slide took the footage. Its authored length
	 * is a placeholder for the clip's, so generate stretches that slide to the
	 * footage and moves the slides after it (`fitComposedFootage`).
	 */
	composedSlide: boolean;
}

/**
 * Make sure a liked-clip URL has somewhere to land.
 *
 * Templates that were never bound still have a hard-coded video `src` (or no
 * video at all). Merge then writes `CLIP_SRC` into the list and nothing reads
 * it. The first video clip becomes the slot; if there is none, one is added. Only
 * a row that brings footage calls this: a row without any renders as authored.
 *
 * A clip alone on the timeline takes its footage's length. Beside other clips it
 * keeps its authored timing: the footage is trimmed to the authored length, as
 * any fixed clip is; the way to a variable length is an authored `setTiming`.
 * Footage shorter than that ends the video when nothing goes on after it, and is
 * reported when something does (`resolveEditTiming`'s `footageGaps`).
 *
 * A composed deck's footage slide (`S1_CLIP_SRC`, written by the composer with
 * no `src` at all since 74c5974c) is the slot. It used to be skipped because it
 * had no `src` string, so CLIP_SRC landed nowhere and the slide rendered black
 * with no sound: the 2026-11-08 QA render, a 40.6 s idea that came back as
 * 13 s of black. The caller fits that slide to the footage's length.
 */
export function ensureFootageSlot(edit: ShotstackEdit): FootageSlot {
	const clipCount = (edit.timeline?.tracks ?? []).reduce((n, t) => n + (t.clips?.length ?? 0), 0);
	for (const track of edit.timeline?.tracks ?? []) {
		const bound = (track.clips ?? []).find((c) => clipUsesFootageSlot(c as Record<string, unknown>));
		if (bound) {
			const id = (bound as Record<string, unknown>).id;
			return { clipId: typeof id === "string" ? id : null, composedSlide: false };
		}
	}

	// A composed deck keys every slide's clip S1_, S2_, … A slide video that
	// already has its URL (a source clip or an AI shot) is part of the deck,
	// not an empty footage slot, and a deck without one takes no footage.
	let composed = false;
	for (const track of edit.timeline?.tracks ?? []) {
		for (const clip of track.clips ?? []) {
			if (COMPOSED_SLIDE_KEY.test(readClipMergeKey(clip as Record<string, unknown>) ?? "")) {
				composed = true;
			}
		}
	}

	for (const track of edit.timeline?.tracks ?? []) {
		const clips = track.clips ?? [];
		for (let i = 0; i < clips.length; i++) {
			const clip = clips[i] as Record<string, unknown>;
			const asset = clip.asset as { type?: string; src?: string } | undefined;
			if (asset?.type !== "video") continue;
			// No `src` at all is an empty placeholder, the same as `src: ""`.
			const src = typeof asset.src === "string" ? asset.src : "";
			if (composed && /^https?:\/\//i.test(src)) continue;
			const fallback = /^https?:\/\//i.test(src) ? src : "";
			const bound = { ...clip, asset: { ...asset, src: mergeToken(CLIP_SRC_MERGE_KEY) } };
			const next = withClipMergeKey(
				clipCount === 1
					? withClipTiming(
							bound,
							{ length: "source", anchor: "start" },
							typeof clip.id === "string" ? clip.id : "footage",
						)
					: bound,
				CLIP_SRC_MERGE_KEY,
			);
			clips[i] = next as (typeof clips)[number];
			track.clips = clips;
			upsertMergeEntry(edit, CLIP_SRC_MERGE_KEY, fallback, "video");
			const id = (next as Record<string, unknown>).id;
			return {
				clipId: typeof id === "string" ? id : null,
				composedSlide: composed && clipCount > 1,
			};
		}
	}
	if (composed) return { clipId: null, composedSlide: false };

	const others = (edit.timeline?.tracks ?? []).flatMap((t) => t.clips ?? []).filter((c) => !isBackgroundClip(c as Record<string, unknown>));
	const added = withClipMergeKey(
		withClipTiming(
			{
				asset: { type: "video", src: mergeToken(CLIP_SRC_MERGE_KEY), fit: "cover" },
				start: 0,
				length: 5,
			},
			// With other clips it goes behind them, as long as they are, and in
			// front of a Background, which covers whatever is behind it.
			others.length === 0 ? { length: "source", anchor: "start" } : { length: "fill", anchor: "start" },
			"footage",
		),
		CLIP_SRC_MERGE_KEY,
		"footage",
	);
	const tracks = edit.timeline?.tracks ? [...edit.timeline.tracks] : [];
	let at = tracks.length;
	while (at > 0 && (tracks[at - 1].clips ?? []).some((c) => isBackgroundClip(c as Record<string, unknown>))) at--;
	tracks.splice(at, 0, { clips: [added] });
	edit.timeline = { ...(edit.timeline ?? {}), tracks };
	upsertMergeEntry(edit, CLIP_SRC_MERGE_KEY, "", "video");
	return { clipId: "footage", composedSlide: false };
}

/**
 * The trimmed footage for one output size. With reframe off, reframeClipToRatios
 * makes a single variant keyed "source" (trimmed, uncropped); every size plays it.
 * Looking up only the size's own key dropped that clip on the floor.
 */
export function pickFootageUrl(
	urlsByRatio: Record<string, string> | undefined,
	ratioId: string,
): string | undefined {
	if (!urlsByRatio) return undefined;
	return urlsByRatio[ratioId] || urlsByRatio.source || undefined;
}

/**
 * Fit a composed deck to its footage: the footage slide plays the whole clip,
 * every slide after it moves by the difference, and a clip that ran to the
 * slide's end (a lower third over the footage, a background under the deck)
 * runs to the new end. Before this a 40.6 s idea in an 8 s footage slide came
 * out as 8 s of footage and the CTA, 13 s in all.
 *
 * Leaves an edit with elastic timing markers alone: those decks already say
 * how they stretch, and resolveEditTiming does it.
 */
export function fitComposedFootage(edit: ShotstackEdit, clipId: string, footageSec: number): boolean {
	if (!(footageSec > 0)) return false;
	const all = (edit.timeline?.tracks ?? []).flatMap((t) => (t.clips ?? []) as Array<Record<string, unknown>>);
	if (all.some((c) => c.openreelTiming && typeof c.openreelTiming === "object")) return false;
	const slide = all.find((c) => c.id === clipId);
	if (!slide) return false;
	const start = Number(slide.start) || 0;
	const length = Number(slide.length) || 0;
	const end = start + length;
	const delta = footageSec - length;
	if (Math.abs(delta) < 0.01) return false;
	const newEnd = start + footageSec;
	const round = (n: number) => Math.round(n * 1000) / 1000;
	for (const clip of all) {
		if (clip === slide) continue;
		const cStart = Number(clip.start) || 0;
		const cLength = Number(clip.length) || 0;
		const cEnd = cStart + cLength;
		if (cStart > start + EDGE_SEC && cStart >= end - AFTER_FOOTAGE_SLACK_SEC) {
			clip.start = round(cStart + delta);
		} else if (cStart <= end - AFTER_FOOTAGE_SLACK_SEC && cEnd >= end - EDGE_SEC) {
			clip.length = round(Math.max(0.1, cLength + delta));
		} else if (delta < 0 && cStart >= start && cEnd > newEnd) {
			clip.length = round(Math.max(0.1, newEnd - cStart));
		}
	}
	slide.length = round(footageSec);
	return true;
}

/** One reframed stretch of a joined clip, for one output size. */
export interface FootagePart {
	url: string;
	durationSec: number;
}

/**
 * How much alternate stretches of a joined clip are pushed in. Two stretches
 * of the same talking head cut together jump; a slightly tighter frame on
 * every other one reads as a deliberate cut to a second angle.
 */
export const JOIN_PUSH_IN = 1.1;

/**
 * Lay a joined clip's stretches end to end where the template plays
 * `CLIP_SRC`: the bound clip becomes one clip per stretch on the same track,
 * each with the bound clip's own fit, position and effects, every other one
 * pushed in. The first keeps the id and the binding. A fixed-time template
 * (a composed deck) first grows its footage slide to the joined length, so
 * the slides after it move; in an elastic one each stretch is a source-length
 * clip, and whatever followed the footage follows its last stretch. Returns each new clip's length by id for the timing pass,
 * or null when no clip plays `CLIP_SRC`. `runs` is told which clips stand where the template has one.
 */
export function placeFootageSpans(
	edit: ShotstackEdit,
	parts: readonly FootagePart[],
	opts: { pushIn?: boolean; runs?: FootageRun[] } = {},
): Record<string, number> | null {
	const usable = parts.filter((p) => p.url && p.durationSec > 0);
	if (usable.length < 2) return null;
	const tracks = edit.timeline?.tracks ?? [];
	let trackIndex = -1;
	let clipIndex = -1;
	for (let t = 0; t < tracks.length && trackIndex < 0; t++) {
		const at = (tracks[t].clips ?? []).findIndex((c) => clipUsesFootageSlot(c as Record<string, unknown>));
		if (at >= 0) {
			trackIndex = t;
			clipIndex = at;
		}
	}
	if (trackIndex < 0) return null;
	const all = tracks.flatMap((t) => (t.clips ?? []) as Array<Record<string, unknown>>);
	const elastic = all.some((c) => c.openreelTiming && typeof c.openreelTiming === "object");
	const original = tracks[trackIndex].clips?.[clipIndex] as Record<string, unknown>;
	// Every stretch after the first is a copy of the footage clip: an id no
	// other clip has, and the footage clip's extension data (a crop, a grade,
	// masks) under it (lib/clip/copies.ts).
	const copies = createEditCopies(edit);
	const baseId = typeof original.id === "string" && original.id ? original.id : copies.claimClipId("footage");
	if (original.id !== baseId) original.id = baseId;
	const ids = usable.map((_, i) => (i === 0 ? baseId : copies.claimClipId(`${baseId}-span-${i}`)));
	const total = usable.reduce((sum, p) => sum + p.durationSec, 0);
	if (!elastic) fitComposedFootage(edit, baseId, total);
	const baseStart = Number(original.start) || 0;
	opts.runs?.push({ ids, start: baseStart, length: Number(original.length) || 0 });
	const ownTiming = readClipTiming(original);
	const baseScale = typeof original.scale === "number" && original.scale > 0 ? original.scale : 1;
	const asset = (original.asset && typeof original.asset === "object" ? original.asset : { type: "video" }) as Record<string, unknown>;
	const round = (n: number) => Math.round(n * 1000) / 1000;
	const durations: Record<string, number> = {};
	let at = 0;
	const next = usable.map((part, i) => {
		const id = ids[i];
		durations[id] = part.durationSec;
		let clip: Record<string, unknown> = {
			...original,
			id,
			start: round(baseStart + at),
			length: round(part.durationSec),
			// The first keeps the template's `{{CLIP_SRC}}`, which the row filled with the first stretch.
			asset: i === 0 ? asset : { ...asset, type: "video", src: part.url },
			...(opts.pushIn !== false && i % 2 === 1 ? { scale: round(baseScale * JOIN_PUSH_IN) } : {}),
		};
		// Source-length clips side by side on one track play one after another
		// (clip-timing.ts), so each stretch takes the footage clip's own policy.
		if (elastic) clip = withClipTiming(clip, i === 0 && ownTiming?.length === "source" ? ownTiming : { length: "source", anchor: "start" }, id);
		at += part.durationSec;
		return i === 0 ? clip : withClipMergeKey(clip, null, id);
	});
	const clips = [...(tracks[trackIndex].clips ?? [])];
	clips.splice(clipIndex, 1, ...(next as typeof clips));
	tracks[trackIndex].clips = clips;
	spliceClipMeta(edit, trackIndex, clipIndex, 1, next.length);
	// What followed the footage now follows its last stretch.
	const lastId = ids[ids.length - 1];
	for (const other of all) {
		const timing = other.openreelTiming as { anchor?: string; afterClipId?: string } | undefined;
		if (other !== original && timing?.anchor === "after" && timing.afterClipId === baseId) {
			other.openreelTiming = { ...timing, afterClipId: lastId };
		}
	}
	for (const id of ids.slice(1)) copies.noteCopy(baseId, id);
	copies.writeExtensions(edit);
	return durations;
}

/** The length the timeline gives the clip playing `CLIP_SRC`, after timing resolved. */
export function footageSlotLength(edit: ShotstackEdit): number | undefined {
	for (const track of edit.timeline?.tracks ?? []) {
		for (const clip of track.clips ?? []) {
			if (!clipUsesFootageSlot(clip as Record<string, unknown>)) continue;
			const length = Number((clip as Record<string, unknown>).length);
			if (Number.isFinite(length) && length > 0) return length;
		}
	}
	return undefined;
}

/** The edit's end: the last clip's start + length. */
export function editEndSec(edit: ShotstackEdit): number {
	let end = 0;
	for (const track of edit.timeline?.tracks ?? []) {
		for (const clip of track.clips ?? []) {
			const c = clip as Record<string, unknown>;
			end = Math.max(end, (Number(c.start) || 0) + (Number(c.length) || 0));
		}
	}
	return end;
}

/**
 * Run the table: for each job, render every target ratio before the next job.
 */
export async function runMergeGenerate(
	opts: RunMergeGenerateOptions,
): Promise<RunMergeGenerateResult> {
	const {
		context,
		templatesByRatio,
		ratios,
		mergeData,
		clipMatch,
		likedClips = [],
		baseName,
		jobRange,
		reframeClip,
		measureDuration,
		keepsLength,
		onStatus,
		onProgress,
		onOutputCreated,
		pipelineId,
		groupId,
		prepareRowAi,
		onRowAiUpdated,
		source,
	} = opts;

	const missing = ratios
		.map((r) => r.id)
		.filter((id) => !templatesByRatio[id]);
	if (missing.length > 0) throw new MissingRatioTemplateError(missing);

	const allJobs = expandGenerateJobs(mergeData, clipMatch, likedClips);
	const from = Math.max(1, jobRange?.from ?? 1);
	const to = Math.min(allJobs.length, jobRange?.to ?? allJobs.length);
	const jobs = allJobs.slice(from - 1, to);

	const result: RunMergeGenerateResult = {
		createdIds: [],
		errors: [],
		jobCount: jobs.length,
	};
	const total = jobs.length * Math.max(1, ratios.length);
	let done = 0;

	// Templates are re-fetched per run (not cached across runs) so an edit saved
	// in another tab is picked up, but once per run is enough.
	const editCache = new Map<string, ShotstackEdit>();
	const loadEdit = async (templateId: string): Promise<ShotstackEdit> => {
		const hit = editCache.get(templateId);
		if (hit) return hit;
		const edit = await fetchTemplateEdit(context, templateId);
		if (!edit) throw new Error(`Template ${templateId} could not be loaded`);
		editCache.set(templateId, edit);
		return edit;
	};

	// Footage shared across jobs and sizes is only reframed / measured once.
	const reframeCache = new Map<
		string,
		{ urlsByRatio: Record<string, string>; durationSec: number }
	>();
	const durationCache = new Map<string, number | undefined>();
	const measure = async (url: string): Promise<number | undefined> => {
		if (!url || !measureDuration) return undefined;
		if (durationCache.has(url)) return durationCache.get(url);
		let value: number | undefined;
		try {
			value = await measureDuration(url);
		} catch {
			value = undefined;
		}
		durationCache.set(url, value);
		return value;
	};

	for (const job of jobs) {
		const spec = resolveMergeAiSpec(job.row);
		if (spec?.kind === "invalid") {
			result.errors.push({ job: job.label, message: spec.error });
			done += Math.max(1, ratios.length);
			onProgress?.(done, total);
			continue;
		}
		if (spec) {
			let row = job.row;
			// Generate exports the authored template when hops/stills are not
			// ready. Waiting here used to block a whole selected group for a
			// GPU storyline that the Templates CTA never asked to start.
			if (!isMergeAiReady(row.aiContent, spec) && prepareRowAi) {
				onStatus?.(`Generating AI for ${job.label}…`);
				try {
					row = await prepareRowAi(row, spec);
					job.row = row;
					onRowAiUpdated?.(row);
				} catch {
					onStatus?.(null);
				} finally {
					onStatus?.(null);
				}
			}
		}

		const values = mergeRowRenderValues(job.row);

		// Footage is reframed once per job and then handed to each size, because
		// reframing is the expensive step and each ratio needs its own crop.
		const clip = resolveJobClip(job, CLIP_SRC_MERGE_KEY, clipMatch, likedClips);
		if (clip) job.clip = clip;
		let footage:
			| { urlsByRatio: Record<string, string>; durationSec: number }
			| undefined;
		// A joined clip: one piece of footage per stretch, in play order.
		let spanFootage: Array<{ urlsByRatio: Record<string, string>; durationSec: number }> | undefined;
		if (clip && !clip.sourceUrl) {
			result.errors.push({
				job: job.label,
				message:
					"This clip idea has no playable parent video. Keep the source file selected — generate trims that file; ideas do not need their own shortened clip.",
			});
			done += Math.max(1, ratios.length);
			onProgress?.(done, total);
			continue;
		}
		const joinSpans = clip?.spans && clip.spans.length >= 2 ? clip.spans : undefined;
		if (clip?.sourceUrl && reframeClip) {
			const startSec = clip.startSec ?? 0;
			const endSec = clip.endSec ?? startSec;
			// A stretch from another file (a linked moment swapped in) is cut from that file.
			const reframeWindow = async (
				from: number,
				to: number,
				label: string,
				other?: { sourceUrl?: string; provider?: string; providerFileId?: string },
			) => {
				const foreign = !!other?.provider && !!other.providerFileId;
				if (foreign && !other?.sourceUrl) throw new Error("a stretch from another file has no playable URL");
				const sourceUrl = foreign ? (other?.sourceUrl as string) : (clip.sourceUrl as string);
				const cacheKey = `${sourceUrl}#${from}-${to}`;
				const cached = reframeCache.get(cacheKey);
				if (cached) return cached;
				onStatus?.(label);
				const res = await reframeClip({
					sourceUrl,
					startSec: from,
					endSec: to,
					provider: foreign ? other?.provider : clip.provider,
					fileId: foreign ? other?.providerFileId : clip.providerFileId,
				});
				if (res) reframeCache.set(cacheKey, res);
				return res ?? undefined;
			};
			try {
				if (joinSpans) {
					const parts: NonNullable<typeof spanFootage> = [];
					for (let s = 0; s < joinSpans.length; s++) {
						const part = await reframeWindow(
								joinSpans[s].startSec,
								joinSpans[s].endSec,
								`Reframing footage for ${job.label} (part ${s + 1} of ${joinSpans.length})…`,
								joinSpans[s],
							);
						// A joined clip missing a stretch says something else: render none of it.
						if (!part) throw new Error(`part ${s + 1} of ${joinSpans.length} gave no footage`);
						parts.push(part);
					}
					spanFootage = parts;
					footage = parts[0];
				} else {
					footage = await reframeWindow(startSec, endSec, `Reframing footage for ${job.label}…`);
				}
			} catch (err) {
				result.errors.push({
					job: job.label,
					message: `Reframe failed: ${err instanceof Error ? err.message : String(err)}`,
				});
			} finally {
				onStatus?.(null);
			}
		}

		for (const ratio of ratios) {
			done++;
			const name = `${baseName} — ${job.label} — ${ratio.id}`;
			try {
				const inputId = resolveRowTemplate(templatesByRatio, job.row, ratio.id);
				if (!inputId) throw new Error(`No template for ${ratio.id}`);
				const edit = structuredClone(await loadEdit(inputId));
				let slot: FootageSlot | null = null;

				// This size's footage. `CLIP_SRC` is a merge value like any other, so a
				// pasted URL in the cell and a matched liked clip land the same way.
				const ratioValues = { ...values };
				const footageUrl = pickFootageUrl(footage?.urlsByRatio, ratio.id);
				if (footageUrl) {
					ratioValues[CLIP_SRC_MERGE_KEY] = footageUrl;
				} else if (clip?.sourceUrl && !/^https?:\/\//i.test(ratioValues[CLIP_SRC_MERGE_KEY] ?? "")) {
					// No trimmed footage. The template has no per-clip trim, so the
					// whole source would play from 0 s: the wrong part of the file for
					// any clip that starts later (the 2026-11-09 QA rerun played the
					// talk's first 8 s for a 244.4 s idea). Only a clip that starts at
					// the top may fall back to the source, uncropped.
					if ((clip.startSec ?? 0) > 0.5) {
						throw new Error(
							`Couldn't trim the footage for ${job.label} (${(clip.startSec ?? 0).toFixed(1)}–${(clip.endSec ?? 0).toFixed(1)} s), so it was not rendered; rendering the whole source in its place would show the wrong part of the video. Try again.`,
						);
					}
					ratioValues[CLIP_SRC_MERGE_KEY] = clip.sourceUrl;
				} else {
					// A row URL we cannot read must not overwrite the template default.
					// Blank cells already leave the fallback; a dead URL used to paint
					// over it and then fail the render.
					const cellSrc = (ratioValues[CLIP_SRC_MERGE_KEY] ?? "").trim();
					if (/^https?:\/\//i.test(cellSrc) && measureDuration) {
						const measured = await measure(cellSrc);
						if (!measured) delete ratioValues[CLIP_SRC_MERGE_KEY];
					}
				}

				const hopsReady =
					spec?.kind === "storyline" &&
					isMergeAiReady(job.row.aiContent, spec) &&
					(job.row.aiContent?.hops?.length ?? 0) > 0;
				// The row's own template may have been saved with the shots of an AI scene.
				// The row's are these: they stay as somebody left them there. Or they are
				// others, or a file: that plays in the place of all of them.
				const hasShots = spec?.kind === "storyline" && hasTheseShots(edit, job.row.aiContent?.hops ?? []);
				const putIn = { ...ratioValues };
				if (hasShots) delete putIn[normalizeMergeKey(spec.targetKey)];
				if (
					mergeValueIsReal(CLIP_SRC_MERGE_KEY, putIn[CLIP_SRC_MERGE_KEY] ?? "") ||
					(hopsReady && !hasShots && normalizeMergeKey(spec.targetKey) === CLIP_SRC_MERGE_KEY)
				) {
					slot = ensureFootageSlot(edit);
				}

				for (const [key, value] of Object.entries(putIn)) {
					const saved = edit.merge?.find((m) => normalizeMergeKey(m.find) === normalizeMergeKey(key))?.replace;
					if (value.trim() && saved !== value.trim()) takeOutLaterShots(edit, key);
				}
				// A blank (or unreadable) cell leaves the template's authored fallback.
				applyRowValuesToMerge(edit, putIn);

				// A joined clip: every stretch on the timeline, end to end.
				const runs: FootageRun[] = [];
				let spanDurations: Record<string, number> | null = null;
				if (joinSpans) {
					const parts = (spanFootage ?? []).map((part) => ({
						url: pickFootageUrl(part.urlsByRatio, ratio.id) ?? "",
						durationSec: part.durationSec,
					}));
					if (parts.length !== joinSpans.length || parts.some((p) => !p.url)) {
						throw new Error(
							`Couldn't prepare every part of ${job.label} (${joinSpans.length} joined moments), so it was not rendered; a joined clip missing a part would say something else. Try again.`,
						);
					}
					spanDurations = placeFootageSpans(edit, parts, { runs });
					if (!spanDurations) {
						throw new Error(`${job.label} joins ${joinSpans.length} moments, but this template has no footage clip to lay them on.`);
					}
				}

				if (hopsReady && !hasShots) {
					const placeErr = expandBoundVideoToHops(
						edit,
						spec.targetKey,
						job.row.aiContent!.hops!,
						spec.scenes.length,
						runs,
					);
					if (placeErr) throw new Error(placeErr);
				}

				// Measure every source-length clip against the media this row actually
				// resolved to, then lay out fill / after / from-end clips around it.
				const sourceDurations: Record<string, number> = {};
				const rowValues = new Set(Object.values(putIn).map((value) => value.trim()));
				for (const [trackIndex, track] of (edit.timeline?.tracks ?? []).entries()) {
					for (const [clipIndex, stClip] of (track.clips ?? []).entries()) {
						const id = timedClipId(stClip as Record<string, unknown>, trackIndex, clipIndex);
						if (spanDurations && spanDurations[id] != null) {
							sourceDurations[id] = spanDurations[id];
							continue;
						}
						const asset = stClip.asset as { type?: string; src?: string; trim?: number; speed?: number } | undefined;
						const src = typeof asset?.src === "string" ? asset.src : "";
						// What is left of a file from where the clip starts in it, at the speed it plays it.
						const left = (fileSec: number) => Math.max(0, fileSec - Math.max(0, Number(asset?.trim) || 0)) / (Number(asset?.speed) > 0 ? Number(asset?.speed) : 1);
						const resolved = src.startsWith("{{")
							? (edit.merge ?? []).find(
									(m) => normalizeMergeKey(m.find) === normalizeMergeKey(src.replace(/[{}\s]/g, "")),
								)?.replace
							: src;
						if (footage?.durationSec && resolved === footageUrl) {
							sourceDurations[id] = left(footage.durationSec);
							continue;
						}
						if (!resolved || !/^https?:\/\//i.test(resolved)) continue;
						// Only a source-length clip reads its media's duration, and a video
						// or sound this row filled, which may be over before its place is.
						// Every other image, sound and video in the template would be probed
						// in turn, for nothing.
						const filledByRow = resolved !== src && rowValues.has(resolved) && (asset?.type === "video" || asset?.type === "audio");
						if (!filledByRow && readClipTiming(stClip as Record<string, unknown>)?.length !== "source") continue;
						const measured = await measure(resolved);
						if (measured) sourceDurations[id] = left(measured);
					}
				}
				// A composed deck's footage slide is a placeholder length: it plays
				// the whole reframed clip, and the slides after it move.
				if (!spanDurations && slot?.composedSlide && slot.clipId && footageUrl && footage?.durationSec) {
					fitComposedFootage(edit, slot.clipId, footage.durationSec);
				}
				const laidOut = runs.length === 0 && hasLaterShots((edit.timeline?.tracks ?? []).flatMap((track) => track.clips ?? []));
				const timing = resolveEditTiming(edit, { sourceDurations, runs, keepsLength, laidOut });
				if (timing.timedClipCount > 0) {
					edit.output = {
						...(edit.output as Record<string, unknown>),
						size: { width: ratio.width, height: ratio.height },
					};
				}

				if (context.templateStore) {
					const id = await context.templateStore.createInstance({
						name,
						edit,
						parentTemplateId: inputId,
						mergeRowId: job.row.id,
						groupId: groupId ?? null,
					});
					result.createdIds.push(id);
					onProgress?.(done, total, id);
					await onOutputCreated?.({
						job,
						ratioId: ratio.id,
						templateId: id,
						name,
						values: ratioValues,
						timelineSec: editEndSec(edit),
						footageSec: footageSlotLength(edit),
						footageGaps: timing.footageGaps,
					});
					continue;
				}
				const res = await fetch(buildUrl(context, ""), {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						name,
						edit,
						source: source ?? null,
						kind: "instance",
						parentTemplateId: inputId,
						pipelineId: pipelineId ?? null,
						mergeRowId: job.row.id,
						templateGroupId: groupId ?? null,
						lineage: lineageFromRow({
							parentTemplateId: inputId,
							values: ratioValues,
							groupId: groupId ?? undefined,
						}),
					}),
				});
				if (!res.ok) {
					const j = (await res.json().catch(() => ({}))) as { error?: string };
					throw new Error(j.error || `Create failed (${res.status})`);
				}
				const body = (await res.json().catch(() => null)) as { id?: string } | null;
				if (!body?.id) throw new Error("Create succeeded but server returned no id");

				result.createdIds.push(body.id);
				onProgress?.(done, total, body.id);
				await onOutputCreated?.({
					job,
					ratioId: ratio.id,
					templateId: body.id,
					name,
					values: ratioValues,
					timelineSec: editEndSec(edit),
					footageSec: footageSlotLength(edit),
					footageGaps: timing.footageGaps,
				});
			} catch (err) {
				// One bad cell fails that size, not the batch.
				result.errors.push({
					job: `${job.label} · ${ratio.id}`,
					message: err instanceof Error ? err.message : String(err),
				});
				onProgress?.(done, total);
			}
		}
	}

	return result;
}
