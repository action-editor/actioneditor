/**
 * Bulk Generate engine: combine the templates referenced by the vertical planner
 * into a single ShotStack `edit` per CSV row, applying that row's merge-field
 * values, then persist one new template per row.
 *
 * This operates directly on ShotStack `edit` JSON (the DB storage format) rather
 * than round-tripping through the OpenReel `Project` model, which keeps
 * concatenation simple: shift clip `start` times and stack the referenced
 * templates' tracks into one timeline.
 *
 * Rendering/export is intentionally NOT performed here. Generated rows are
 * ordinary `shotstack_templates`; wiring an automated render/export step is left
 * as the `onRowTemplateCreated` hook.
 */

import {
	type PlannerSlide,
	type RatioOutput,
	type ReframeMode,
	hasDedicatedRatioTemplate,
	resolveSlideTemplateId,
	resolveClipCsvKeys,
	PRESENTER_OVERLAY_MERGE_KEY,
	CLIP_SRC_MERGE_KEY,
} from "./types";
import { isBackgroundClip, withBackgroundClipMeta } from "@/lib/editor/background-track";
import {
	type CaptionWord,
	captionMetaKey,
	captionMetaPosition,
	narrationMetaKey,
	narrationMetaPosition,
	writeCaptionMeta,
} from "@/lib/caption/srt";
import { createEditCopies } from "@/lib/clip/copies";
import { placeSmartTimings, resolveClipTimings } from "@/lib/template/smart-timing";
import { mergeValueIsReal, normalizeMergeKey } from "./merge-keys";

export type { CaptionWord };

/** How template media clips are fitted into a reframed output canvas. */
export type FitMode = "cover" | "contain";

/** Context needed to resolve per-slide reframe behavior for one output variant. */
export interface ReframeContext {
	/** The ratio id being generated (for per-ratio overrides); undefined = native. */
	ratioId?: string;
	/** Global "Force Zoom Out" — used to resolve a slide's "inherit" mode. */
	forceZoomedOut?: boolean;
}

interface ResolvedTransform {
	fit: FitMode;
	scale: number;
	offsetX: number;
	offsetY: number;
}

/**
 * Resolve the effective fit + transform for a slide in a given ratio:
 * per-ratio override → slide default → global (inherit).
 */
function resolveSlideTransform(
	slide: PlannerSlide,
	ctx: ReframeContext,
): ResolvedTransform {
	const override = ctx.ratioId ? slide.ratioOverrides?.[ctx.ratioId] : undefined;
	const mode: ReframeMode = override?.mode ?? slide.reframeMode ?? "inherit";
	const effective: "zoomOut" | "faceTrack" =
		mode === "inherit" ? (ctx.forceZoomedOut ? "zoomOut" : "faceTrack") : mode;
	return {
		fit: effective === "zoomOut" ? "contain" : "cover",
		scale: override?.scale ?? 1,
		offsetX: override?.offsetX ?? 0,
		offsetY: override?.offsetY ?? 0,
	};
}

/* ------------------------------------------------------------------ */
/*  Minimal ShotStack shapes (only what we touch)                      */
/* ------------------------------------------------------------------ */

interface ShotstackClip {
	asset?: unknown;
	start?: number;
	length?: number | string;
	[key: string]: unknown;
}

interface ShotstackTrack {
	clips: ShotstackClip[];
	[key: string]: unknown;
}

interface ShotstackTimeline {
	tracks: ShotstackTrack[];
	[key: string]: unknown;
}

export interface ShotstackEdit {
	timeline?: ShotstackTimeline;
	output?: Record<string, unknown>;
	merge?: Array<{ find: string; replace: string }>;
	[key: string]: unknown;
}

/* ------------------------------------------------------------------ */
/*  Merge-field extraction (round-trip from a template's edit)         */
/* ------------------------------------------------------------------ */

/**
 * Extract the merge-field keys a template actually uses: its declared
 * `edit.merge[].find` entries plus any `{{ TOKEN }}` placeholders found anywhere
 * in the edit JSON. Deduped case-insensitively (first spelling wins), preserving
 * discovery order. This is what powers the planner's "sync from template".
 */
export function extractMergeKeys(edit: ShotstackEdit): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	const add = (key: string) => {
		const norm = normalizeMergeKey(key);
		if (!norm || seen.has(norm)) return;
		seen.add(norm);
		out.push(norm);
	};
	for (const m of edit.merge ?? []) {
		if (m?.find) add(m.find);
	}
	try {
		const json = JSON.stringify(edit);
		const re = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
		let match: RegExpExecArray | null = re.exec(json);
		while (match !== null) {
			add(match[1]);
			match = re.exec(json);
		}
	} catch {
		/* non-serializable edit — declared merge keys are still returned */
	}
	return out;
}

/**
 * Internal/plumbing merge keys that should never be surfaced to the planner or
 * become CSV columns: the CFS generator's `__CFS_*`/`__*` metadata and the
 * caption pipeline's `CAPTION_SRT_*` sidecar keys.
 */
export function isInternalMergeKey(key: string): boolean {
	// Not normalizeMergeKey: `__CFS_*` keys depend on the leading underscores
	// that normalization keeps but the trim/upper here is all we need.
	const k = key.trim().toUpperCase();
	return (
		k.startsWith("__") ||
		k.startsWith("CAPTION_SRT") ||
		k === PRESENTER_OVERLAY_MERGE_KEY ||
		k === CLIP_SRC_MERGE_KEY ||
		// The editor's saved undo steps, not a column.
		k === "EDIT_HISTORY"
	);
}

/** Drop internal/plumbing keys, keeping only user-facing merge fields. */
export function publicMergeKeys(keys: string[]): string[] {
	return keys.filter((k) => !isInternalMergeKey(k));
}

/* ------------------------------------------------------------------ */
/*  Combine                                                            */
/* ------------------------------------------------------------------ */

/** Duration of a template = the latest clip end across all its tracks. */
function templateDuration(edit: ShotstackEdit): number {
	let max = 0;
	for (const row of resolveClipTimings(edit.timeline?.tracks ?? [])) {
		for (const clip of row) max = Math.max(max, clip.start + clip.length);
	}
	return max;
}

/**
 * Each template with its clips placed in numbers (lib/template/smart-timing.ts):
 * a clip saved as `start: "auto"` or `length: "end"` would otherwise sit at 0
 * or reach the end of the whole combined video once templates are laid end to
 * end.
 */
const placedEdits = new WeakMap<ShotstackEdit, ShotstackEdit>();
function placedTemplates(editsById: Map<string, ShotstackEdit>): Map<string, ShotstackEdit> {
	const out = new Map<string, ShotstackEdit>();
	for (const [id, edit] of editsById) {
		let placed = placedEdits.get(edit);
		if (!placed) {
			const tracks = edit.timeline?.tracks;
			placed = tracks ? { ...edit, timeline: { ...edit.timeline, tracks: placeSmartTimings(tracks) } } : edit;
			placedEdits.set(edit, placed);
		}
		out.set(id, placed);
	}
	return out;
}

/** Duration of an already-combined edit (latest clip end). */
export function editDuration(edit: ShotstackEdit): number {
	return templateDuration(edit);
}

/**
 * Estimate the combined content duration (seconds) for a set of planner slides,
 * ignoring the full-length caption track. Mirrors the timing math in
 * {@link combineTemplatesForRow} so the planner can validate a plan against the
 * pipeline's min/max clip length before generating.
 */
export function estimateContentDuration(
	slides: PlannerSlide[],
	templateEdits: Map<string, ShotstackEdit>,
	ratioId?: string,
): number {
	const editsById = placedTemplates(templateEdits);
	// Sequence members (sequence templates + clip bands) are laid end-to-end; the
	// clip footage duration is only known at generation time, so a clip band
	// contributes its authored minDuration as a floor. Overlays (and legacy
	// non-placement slides) are positioned at their own start. Caption/presenter
	// span the content rather than extend it, so they're excluded.
	const ordered = [...slides].sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0));
	let seqCursor = 0;
	let overlayMax = 0;
	// End-anchored overlays begin `fromEndSec` before the end; one longer than
	// its `fromEndSec` extends the composition tail by the difference.
	const endOverlays: { span: number; fromEnd: number }[] = [];
	for (const slide of ordered) {
		if (slide.kind === "caption" || slide.kind === "presenter") continue;
		const isSequence = slide.kind === "clip" || slide.placement === "sequence";
		if (slide.kind === "clip") {
			seqCursor += slide.minDuration || 0;
			continue;
		}
		const edit = editsById.get(resolveSlideTemplateId(slide, ratioId));
		if (!edit?.timeline?.tracks?.length) continue;
		const repeatCount = slide.repeats ? Math.max(1, slide.maxRepeats || 1) : 1;
		const span = (templateDuration(edit) || slide.minDuration || 0) * repeatCount;
		if (isSequence) {
			seqCursor += span;
		} else if (slide.overlayAnchor === "end") {
			endOverlays.push({
				span,
				fromEnd: Math.max(0, slide.fromEndSec ?? slide.minDuration ?? 5),
			});
		} else {
			const baseStart =
				slide.timingMode === "relative"
					? slide.startOffset ?? 0
					: slide.startTime ?? 0;
			overlayMax = Math.max(overlayMax, baseStart + span);
		}
	}
	const base = Math.max(seqCursor, overlayMax);
	let endExtend = 0;
	for (const e of endOverlays) endExtend = Math.max(endExtend, e.span - e.fromEnd);
	return base + Math.max(0, endExtend);
}

/** Resolve a clip `src` that may be a `{{ TOKEN }}` merge placeholder. */
function resolveClipSrc(edit: ShotstackEdit, src: string): string {
	const m = /^\s*\{\{\s*([A-Za-z0-9_]+)\s*\}\}\s*$/.exec(src);
	if (!m) return src;
	const key = m[1].toUpperCase();
	const entry = (edit.merge ?? []).find((e) => e.find?.toUpperCase() === key);
	return entry ? String(entry.replace ?? "") : "";
}

/** A resolved source-video clip in a combined edit. */
export interface PrimaryVideoClip {
	/** Resolved (merge-substituted) video URL. */
	src: string;
	/** Clip start on the combined timeline (seconds). */
	start: number;
	/** Clip length on the timeline (seconds). */
	length: number;
	/** Trim into the source video (seconds from its start). */
	trim: number;
}

/**
 * Find the "primary" source video in a combined edit: the longest video clip
 * whose `src` resolves to an http(s) URL. Used to pick which video to transcribe
 * for the caption track.
 */
export function findPrimaryVideoClip(edit: ShotstackEdit): PrimaryVideoClip | null {
	let best: PrimaryVideoClip | null = null;
	for (const track of edit.timeline?.tracks ?? []) {
		for (const clip of track.clips ?? []) {
			const asset = clip.asset as
				| { type?: string; src?: string; trim?: number }
				| undefined;
			if (asset?.type !== "video") continue;
			const rawSrc = typeof asset.src === "string" ? asset.src : "";
			const src = resolveClipSrc(edit, rawSrc);
			if (!src || !/^https?:\/\//i.test(src)) continue;
			const length = typeof clip.length === "number" ? clip.length : 0;
			const start = typeof clip.start === "number" ? clip.start : 0;
			const trim = typeof asset.trim === "number" ? asset.trim : 0;
			if (!best || length > best.length) best = { src, start, length, trim };
		}
	}
	return best;
}

/**
 * Rebase source-video-absolute word timings onto the combined timeline: shift by
 * the clip's start, subtract its trim, and drop words outside the played window.
 */
export function rebaseWordsToTimeline(
	words: CaptionWord[],
	clip: PrimaryVideoClip,
): CaptionWord[] {
	const out: CaptionWord[] = [];
	const windowEnd = clip.trim + (clip.length || Number.POSITIVE_INFINITY);
	for (const w of words) {
		if (w.end <= clip.trim || w.start >= windowEnd) continue;
		const start = Math.max(0, clip.start + (w.start - clip.trim));
		const end = Math.max(start, clip.start + (w.end - clip.trim));
		out.push({ text: w.text, start, end });
	}
	return out;
}

/**
 * Clone a caption track so its clips span the full combined duration: start at 0
 * and run for `duration` seconds. Keeps all other clip fields (asset styling,
 * offset/position) intact so the caption stays where the user placed it.
 */
function cloneCaptionTrackFullLength(
	track: ShotstackTrack,
	duration: number,
): ShotstackTrack {
	return {
		...track,
		clips: (track.clips ?? []).map((clip) => ({
			...clip,
			start: 0,
			length: duration,
		})),
	};
}

/**
 * Clone a presenter overlay track so its clips span the full combined duration
 * (start at 0, run for `duration`) and point at the row's baked presenter video.
 * The overlay clip's `src` is set directly (rather than via merge) so it works
 * even if the `{{ PRESENTER_OVERLAY }}` token didn't survive an editor round-trip.
 * Placement (offset/scale/fit) authored on the template is preserved.
 */
function clonePresenterTrackFullLength(
	track: ShotstackTrack,
	duration: number,
	src: string,
): ShotstackTrack {
	return {
		...track,
		clips: (track.clips ?? []).map((clip) => {
			const prevAsset =
				clip.asset && typeof clip.asset === "object"
					? (clip.asset as Record<string, unknown>)
					: {};
			// Only rewrite the presenter overlay clip itself — a video clip whose
			// src is still empty or the unresolved merge placeholder. This keeps the
			// user's per-ratio repositioning (offset/scale/fit on the clip) intact
			// while pointing the overlay at the baked avatar/talking-object video,
			// and leaves any other clips the template might contain untouched.
			const prevType = typeof prevAsset.type === "string" ? prevAsset.type : "";
			const prevSrc = typeof prevAsset.src === "string" ? prevAsset.src : "";
			const isOverlay =
				(prevType === "" || prevType === "video") &&
				(prevSrc === "" ||
					prevSrc.includes(PRESENTER_OVERLAY_MERGE_KEY) ||
					prevSrc === src);
			if (!isOverlay) return clip;
			return {
				...clip,
				asset: { ...prevAsset, type: "video", src },
				start: 0,
				length: duration,
			};
		}),
	};
}

/**
 * Clone a track, shifting clip starts by `offset` and — when a reframe transform
 * is supplied — applying that slide's fit/scale/nudge. `fit` only touches media
 * clips; `scale`/`offset` move the whole composition (all clips) together so a
 * template stays coherent when nudged to fit a different aspect ratio.
 */
function cloneTrack(
	track: ShotstackTrack,
	offset: number,
	transform: ResolvedTransform | null,
): ShotstackTrack {
	return {
		...track,
		clips: (track.clips ?? []).map((clip) => {
			const next: ShotstackClip = {
				...clip,
				start: (typeof clip.start === "number" ? clip.start : 0) + offset,
			};
			if (!transform) return next;

			const asset = clip.asset as { type?: string } | undefined;
			const isMedia =
				asset?.type === "video" || asset?.type === "image" || asset?.type === "luma";
			if (isMedia) next.fit = transform.fit;

			if (transform.scale !== 1) {
				const base = typeof clip.scale === "number" ? clip.scale : 1;
				next.scale = base * transform.scale;
			}
			if (transform.offsetX || transform.offsetY) {
				const o = (clip.offset as { x?: number; y?: number } | undefined) ?? {};
				next.offset = {
					x: (o.x ?? 0) + transform.offsetX,
					y: (o.y ?? 0) + transform.offsetY,
				};
			}
			return next;
		}),
	};
}

export interface CombineOptions {
	/** Output canvas size for this variant (from a target aspect ratio). */
	output?: { width: number; height: number };
	/**
	 * Reframe context for this variant. When present, each slide's fit/scale/nudge
	 * is resolved (per-ratio override → slide default → global) and applied to its
	 * clips. Omit to leave clips untouched (native, no reframing).
	 */
	reframe?: ReframeContext;
	/**
	 * Caption words (timeline-rebased seconds) for the full-length caption track.
	 * - `undefined` → leave the caption template's own metadata (its placeholder
	 *   caption) intact. Used by Preview so the caption is visible for positioning.
	 * - non-empty array → override the caption metadata with these real words
	 *   (generation with a transcript). The save-time SRT sync turns them into the
	 *   rendered caption.
	 * - empty array → no transcript available for this row; the caption track is
	 *   omitted so no placeholder/broken caption is generated.
	 */
	captionWords?: CaptionWord[];
	/**
	 * The row's baked AI-presenter overlay for the full-length presenter track.
	 * When present (and a presenter slide exists), the presenter template's
	 * overlay clip resolves to `src` (via the PRESENTER_OVERLAY merge) and is
	 * stretched to `duration` (or the combined content duration). Undefined
	 * leaves the presenter template's own placeholder (Preview / no bake).
	 */
	presenterClip?: { src: string; duration?: number };
	/**
	 * The pipeline's backdrop, already rasterised to this variant's output size
	 * and uploaded. Injected as a full-canvas track behind every other layer,
	 * spanning the whole composition.
	 *
	 * The `src` is resolved by the caller rather than here because rasterising
	 * needs a canvas and uploading needs credentials, and because one image
	 * serves every row at a given output size.
	 */
	background?: { src: string; presetId?: string };
	/**
	 * Legacy single clip-source footage (no clip band in the plan). When present
	 * AND the plan has no `kind: "clip"` slide, a full-frame background video
	 * spanning the composition is synthesized from `src`, sitting behind all
	 * content. `duration` sets the content-duration floor. Ignored when the plan
	 * has clip bands (use `clipSources` instead). Undefined = no footage (Preview).
	 */
	clipSource?: { src: string; duration?: number };
	/**
	 * Per-clip-band reframed footage, keyed by the clip slide's `id`. Each clip
	 * band on the sequence lane is filled with its entry's `src` and laid out for
	 * `duration` seconds (concatenated end-to-end with the other sequence slides).
	 * A band without an entry here renders as an empty gap of its `minDuration`
	 * (Preview / no footage yet).
	 */
	clipSources?: Record<string, { src: string; duration?: number }>;
}

/**
 * Combine the planner slides for a single CSV row into one ShotStack edit.
 *
 * @param slides    Planner slides (in any order; sorted here by track, then start).
 * @param editsById Map of templateId -> that template's ShotStack edit.
 * @param rowValues Map of merge-field key -> value for this CSV row.
 * @param options   Optional output size (aspect ratio) + clip fit mode.
 */
export function combineTemplatesForRow(
	slides: PlannerSlide[],
	templateEdits: Map<string, ShotstackEdit>,
	rowValues: Record<string, string>,
	options: CombineOptions = {},
): ShotstackEdit {
	const editsById = placedTemplates(templateEdits);
	// Track 0 = foreground; ShotStack renders track[0] on top, so sorting by
	// track ascending keeps planner "track 1" in front.
	const ordered = [...slides].sort((a, b) => {
		if (a.track !== b.track) return a.track - b.track;
		return (a.startTime ?? 0) - (b.startTime ?? 0);
	});

	const combinedTracks: ShotstackTrack[] = [];
	const mergeMap = new Map<string, string>(); // uppercase key -> replace
	// Every template laid in below is a copy: its clips keep their ids only while
	// no clip in the combined edit has them, so a repeated slide or a template
	// used twice gets ids (and extension data) of its own (lib/clip/copies.ts).
	const copies = createEditCopies();

	// Seed merge entries from the referenced templates so their own defaults
	// survive; row values override below.
	for (const edit of editsById.values()) {
		for (const m of edit.merge ?? []) {
			const key = normalizeMergeKey(m?.find);
			if (!key) continue;
			// A template's undo steps are that template's record, not this video's:
			// they would ride along to every render, and opening the video would
			// offer to undo the template's edits on clips that kept their ids.
			if (key === "EDIT_HISTORY") continue;
			// Caption and narration metadata name a track and clip by place in its
			// own template, which is not the place in this video. Every template
			// saves its captions on track 0, so they all claimed `__CFS_CAPTION_0_0`
			// and the last one won the pipeline caption. The caption template's
			// words and each content template's narration are put back at their
			// places in this video below.
			if (captionMetaPosition(m?.find) || narrationMetaPosition(m?.find)) continue;
			// A duplicate entry (older saves left them) with nothing to offer does
			// not blank the value a real one already gave.
			if (mergeMap.has(key) && !mergeValueIsReal(key, m.replace)) continue;
			mergeMap.set(key, m.replace ?? "");
		}
	}

	const ratioId = options.reframe?.ratioId;
	// The full-length caption + presenter overlays are handled separately (after
	// content) so they can be stretched to the combined duration and layered on
	// top. Everything else is either a SEQUENCE member (laid end-to-end on the
	// main lane — clip bands + sequence templates) or an OVERLAY (concurrent,
	// positioned at its own start). Legacy slides (no `placement`) are overlays.
	const captionSlides = ordered.filter((s) => s.kind === "caption");
	const presenterSlides = ordered.filter((s) => s.kind === "presenter");
	const isAutoOverlay = (s: PlannerSlide) =>
		s.kind === "caption" || s.kind === "presenter";
	// Clip bands are always sequence members; content slides opt in via placement.
	const sequenceSlides = ordered
		.filter(
			(s) =>
				!isAutoOverlay(s) && (s.kind === "clip" || s.placement === "sequence"),
		)
		.sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0));
	const overlaySlides = ordered.filter(
		(s) => !isAutoOverlay(s) && s.kind !== "clip" && s.placement !== "sequence",
	);
	const hasClipBand = ordered.some((s) => s.kind === "clip");

	// A content template's narration metadata names its clip by place in that
	// template. Each copy's entry is kept with the copied track itself and
	// written at the place that track ends up at, once every track is laid
	// (lib/narration/sync.ts reads it there and reuses the hosted audio).
	const narrationRefs: Array<{ track: ShotstackTrack; clipIndex: number; replace: string }> = [];
	const noteNarration = (edit: ShotstackEdit, copied: ShotstackTrack[]) => {
		for (const m of edit.merge ?? []) {
			const at = narrationMetaPosition(m?.find);
			const track = at ? copied[at.trackIndex] : undefined;
			if (!at || !track?.clips?.[at.clipIndex]) continue;
			narrationRefs.push({ track, clipIndex: at.clipIndex, replace: String(m.replace ?? "") });
		}
	};

	// Clone one content template's tracks at a timeline offset, honoring repeats
	// and the per-ratio reframe transform. Returns the tracks + the span consumed.
	const cloneContentSlide = (
		slide: PlannerSlide,
		offset: number,
	): { tracks: ShotstackTrack[]; span: number } => {
		const templateId = resolveSlideTemplateId(slide, ratioId);
		const edit = editsById.get(templateId);
		if (!edit?.timeline?.tracks?.length) {
			return { tracks: [], span: slide.minDuration || 0 };
		}
		// A dedicated ratio template is authored for that ratio, so skip the
		// automatic fit/scale/nudge transform; only transform the base fallback.
		const dedicated = hasDedicatedRatioTemplate(slide, ratioId);
		const transform =
			options.reframe && !dedicated
				? resolveSlideTransform(slide, options.reframe)
				: null;
		const repeatCount = slide.repeats ? Math.max(1, slide.maxRepeats || 1) : 1;
		const oneSpan = templateDuration(edit) || slide.minDuration || 0;
		const tracks: ShotstackTrack[] = [];
		for (let r = 0; r < repeatCount; r++) {
			const copied = copies.copyTracks(
				edit.timeline.tracks.map((track) => cloneTrack(track, offset + r * oneSpan, transform)),
			);
			noteNarration(edit, copied);
			tracks.push(...copied);
		}
		return { tracks, span: repeatCount * oneSpan };
	};

	// ── Sequence lane: clip bands + sequence templates, laid end-to-end ──
	// Rendered BELOW overlays (pushed after overlay tracks), so lower-thirds and
	// captions composite on top of the footage.
	const laneTracks: ShotstackTrack[] = [];
	const clipSources = options.clipSources ?? {};
	// All sequence clip bands share ONE video lane track so intro → clip → outro
	// render as a single continuous sequence. Putting each band on its own track
	// (stacked, time-offset video layers) makes the editor/export mis-handle the
	// composition — it collapses onto the top track and truncates to the first
	// band's length. A single lane track avoids that entirely.
	const clipLaneTrack: ShotstackTrack = { clips: [] };
	let cursor = 0;
	let firstClipStart: number | null = null;
	for (const slide of sequenceSlides) {
		if (slide.kind === "clip") {
			const cs = clipSources[slide.id];
			// A band with no footage (e.g. a failed pinned reframe) is skipped
			// entirely — no empty gap that would render as a black segment and
			// shift the rest of the sequence later.
			if (!cs?.src) continue;
			const clipDur =
				cs.duration && cs.duration > 0 ? cs.duration : slide.minDuration || 5;
			if (firstClipStart === null) firstClipStart = cursor;
			clipLaneTrack.clips.push({
				asset: { type: "video", src: cs.src },
				start: cursor,
				length: clipDur,
				fit: "contain",
			});
			cursor += clipDur;
		} else {
			const { tracks, span } = cloneContentSlide(slide, cursor);
			laneTracks.push(...tracks);
			cursor += span;
		}
	}
	if (clipLaneTrack.clips.length > 0) laneTracks.push(clipLaneTrack);

	// ── Overlay slides: concurrent, at their own start. When anchored to the
	// clip, shift by the first clip band's start so they ride over the footage. ──
	const overlayTracks: ShotstackTrack[] = [];
	// End-anchored overlays are positioned relative to the FINAL composition
	// length, so they're deferred until the base duration is known below.
	const endOverlaySlides: PlannerSlide[] = [];
	const clipAnchor = firstClipStart ?? 0;
	for (const slide of overlaySlides) {
		if (slide.overlayAnchor === "end") {
			endOverlaySlides.push(slide);
			continue;
		}
		const baseStart =
			(slide.timingMode === "relative"
				? slide.startOffset ?? 0
				: slide.startTime ?? 0) +
			(slide.overlayAnchor === "clip" ? clipAnchor : 0);
		const { tracks } = cloneContentSlide(slide, baseStart);
		overlayTracks.push(...tracks);
	}

	// Overlays first (higher in the stack), then the sequence lane behind them.
	combinedTracks.push(...overlayTracks, ...laneTracks);

	// Latest end time across a set of tracks.
	const maxEndOf = (tracks: ShotstackTrack[]): number => {
		let d = 0;
		for (const row of resolveClipTimings(tracks)) {
			for (const clip of row) d = Math.max(d, clip.start + clip.length);
		}
		return d;
	};

	// ── End-anchored overlays: an outro/CTA that begins `fromEndSec` seconds
	// before the composition ends and rides its tail. Positioned against the
	// base duration (sequence lane + normal overlays); a slide longer than
	// `fromEndSec` extends the composition into a proper tail. ──
	const baseDuration = maxEndOf(combinedTracks);
	const endOverlayTracks: ShotstackTrack[] = [];
	for (const slide of endOverlaySlides) {
		const fromEnd = Math.max(0, slide.fromEndSec ?? slide.minDuration ?? 5);
		const baseStart = Math.max(0, baseDuration - fromEnd);
		const { tracks } = cloneContentSlide(slide, baseStart);
		endOverlayTracks.push(...tracks);
	}
	// Layer end overlays with the other overlays (above the lane, below caption).
	combinedTracks.unshift(...endOverlayTracks);

	// Combined content duration — used to stretch the full-length presenter and
	// caption overlays across the whole composition (includes end overlays that
	// may extend past the base duration).
	let contentDuration = maxEndOf(combinedTracks);

	// Legacy single clip-source footage (back-compat: no clip band in the plan).
	// Synthesized as a clean full-frame background video spanning the whole
	// composition, behind all content. Skipped when the plan has clip bands.
	const clipSource = options.clipSource;
	if (clipSource?.src && !hasClipBand) {
		const clipDuration =
			clipSource.duration && clipSource.duration > 0
				? clipSource.duration
				: contentDuration || 5;
		contentDuration = Math.max(contentDuration, clipDuration);
		combinedTracks.push({
			clips: [
				{
					asset: { type: "video", src: clipSource.src },
					start: 0,
					length: clipDuration,
					fit: "contain",
				},
			],
		});
		mergeMap.set(CLIP_SRC_MERGE_KEY.toUpperCase(), clipSource.src);
	}

	// Full-length AI-presenter overlay: on its own dedicated track (never the
	// caption track). The presenter template already encodes the user's authored
	// placement/size, so it's cloned without reframe transforms; the overlay
	// clip's `src` resolves to the row's baked webm via the PRESENTER_OVERLAY
	// merge. Layered above content but below captions.
	const presenterClip = options.presenterClip;
	if (presenterSlides.length > 0 && presenterClip?.src) {
		const presenterTracks: ShotstackTrack[] = [];
		for (const slide of presenterSlides) {
			const edit = editsById.get(resolveSlideTemplateId(slide, ratioId));
			if (!edit?.timeline?.tracks?.length) continue;
			const duration =
				presenterClip.duration && presenterClip.duration > 0
					? Math.min(presenterClip.duration, contentDuration || presenterClip.duration)
					: contentDuration || templateDuration(edit) || 5;
			presenterTracks.push(
				...copies.copyTracks(
					edit.timeline.tracks.map((track) =>
						clonePresenterTrackFullLength(track, duration, presenterClip.src),
					),
				),
			);
		}
		combinedTracks.unshift(...presenterTracks);
		// Also fill the merge token (harmless if the src was set directly above).
		mergeMap.set(PRESENTER_OVERLAY_MERGE_KEY.toUpperCase(), presenterClip.src);
	}

	// Full-length caption track: stretch across the whole combined duration and
	// layer it in the foreground (ShotStack renders tracks[0] on top). Uses the
	// slide's dedicated per-ratio caption template when one exists so the
	// caption keeps the position the user set for this ratio.
	//
	// Caption text sourcing (see CombineOptions.captionWords):
	//   undefined      → keep the template's placeholder caption (Preview).
	//   non-empty words → include the track + override with the real transcript.
	//   empty words     → skip the track (no transcript for this row).
	const captionWords = options.captionWords;
	const includeCaptionTrack =
		captionSlides.length > 0 &&
		(captionWords === undefined || captionWords.length > 0);
	if (includeCaptionTrack) {
		const captionTracks: ShotstackTrack[] = [];
		for (const slide of captionSlides) {
			const edit = editsById.get(resolveSlideTemplateId(slide, ratioId));
			if (!edit?.timeline?.tracks?.length) continue;
			const duration = contentDuration || templateDuration(edit) || 5;
			// Its caption words, at the place its tracks take here: the caption
			// tracks go first, so its track t is track (tracks before it) + t.
			const offset = captionTracks.length;
			for (const m of edit.merge ?? []) {
				const at = captionMetaPosition(m?.find);
				if (at) mergeMap.set(captionMetaKey(offset + at.trackIndex, at.clipIndex), m.replace ?? "");
			}
			captionTracks.push(
				...copies.copyTracks(
					edit.timeline.tracks.map((track) => cloneCaptionTrackFullLength(track, duration)),
				),
			);
		}
		// Prepend so captions sit on top of the content + presenter tracks.
		combinedTracks.unshift(...captionTracks);
	}

	// ── Pipeline backdrop ───────────────────────────────────────────────────
	// Appended last, so it is the bottom ShotStack track and renders behind
	// everything. Any backdrop inherited from a source template is dropped first
	// rather than layered over, so re-generating a pipeline swaps the background
	// instead of stacking a new one on the old.
	const background = options.background;
	if (background?.src) {
		for (let i = combinedTracks.length - 1; i >= 0; i--) {
			const clips = combinedTracks[i].clips ?? [];
			if (clips.length > 0 && clips.every((c) => isBackgroundClip(c))) {
				combinedTracks.splice(i, 1);
			}
		}
		combinedTracks.push({
			clips: [
				withBackgroundClipMeta(
					{
						asset: { type: "image", src: background.src },
						start: 0,
						length: contentDuration || 5,
						fit: "cover",
					},
					{ presetId: background.presetId },
				) as ShotstackClip,
			],
		});
	}

	// Apply this row's values last so a filled cell wins over the template's
	// authored fallback. A blank cell means "nothing to override", so it must not
	// replace the fallback with an empty string and blank the clip.
	for (const [key, value] of Object.entries(rowValues)) {
		const norm = normalizeMergeKey(key);
		if (!norm) continue;
		const trimmed = typeof value === "string" ? value.trim() : "";
		if (!trimmed) continue;
		mergeMap.set(norm, trimmed);
	}

	for (const ref of narrationRefs) {
		const ti = combinedTracks.indexOf(ref.track);
		if (ti >= 0) mergeMap.set(narrationMetaKey(ti, ref.clipIndex), ref.replace);
	}

	const merge = Array.from(mergeMap.entries()).map(([find, replace]) => ({
		find,
		replace,
	}));

	const output: Record<string, unknown> = { format: "mp4" };
	if (options.output) {
		output.size = { width: options.output.width, height: options.output.height };
	}

	const combined: ShotstackEdit = {
		timeline: { tracks: combinedTracks },
		output,
		merge,
	};

	// Override the caption metadata with the real transcript for this row. The
	// caption track is prepended, so it is track 0 / clip 0 in the combined edit;
	// the save-time SRT sync reads these words to build the rendered caption.
	if (includeCaptionTrack && captionWords && captionWords.length > 0) {
		writeCaptionMeta(combined, 0, 0, { words: captionWords });
	}

	// The blob is one template's (mergeMap keeps one value per key); its entries
	// for a copied clip go under the copy's id too.
	copies.writeExtensions(combined);

	return combined;
}

/* ------------------------------------------------------------------ */
/*  Generate                                                           */
/* ------------------------------------------------------------------ */

export interface BulkGenerateContext {
	templatesApiBase: string;
	templatesApiQuery: string;
}

export interface RunBulkGenerateOptions {
	slides: PlannerSlide[];
	rows: Record<string, string>[];
	context: BulkGenerateContext;
	/** Base name for generated templates (e.g. the pipeline name). */
	baseName: string;
	/**
	 * Optional inclusive, 1-indexed row range to generate. Omit to generate all
	 * rows. `{ from: 3, to: 3 }` generates a single row; `{ from: 2, to: 5 }` a
	 * slice. Original row numbers are preserved in template names and progress.
	 */
	rowRange?: { from: number; to: number };
	/**
	 * Target aspect ratios. When one or more are provided, one combined template
	 * is produced per ratio per row. Omit/empty to produce one template per row
	 * at the templates' native size.
	 */
	ratios?: RatioOutput[];
	/**
	 * When true, per-slide reframe (fit/scale/nudge) is applied during combine,
	 * resolving each slide's mode against `forceZoomedOut`. When false/omitted,
	 * clips are left untouched (templates keep their native framing).
	 */
	reframeEnabled?: boolean;
	/** Global "Force Zoom Out" used to resolve a slide's "inherit" mode. */
	forceZoomedOut?: boolean;
	/**
	 * Resolve the pipeline's backdrop for an output size, returning the hosted
	 * PNG to lay behind every layer of each generated video.
	 *
	 * Injected by the caller (rasterising needs a canvas, uploading needs the
	 * session) and called once per output variant, not once per row.
	 */
	resolveBackground?: (
		width?: number,
		height?: number,
	) => Promise<{ src: string; presetId?: string } | null>;
	/**
	 * When true (and a caption slide is present), each row's primary source video
	 * is transcribed via `transcribeVideo` and the word timings drive the caption
	 * track. Without a transcript for a row, that row's caption track is omitted.
	 */
	captionsEnabled?: boolean;
	/**
	 * Transcribe a video URL into word-level timings (source-video seconds).
	 * Injected by the caller (browser Whisper); combine stays isomorphic. Results
	 * are cached per URL for the run so a video is transcribed once across ratios.
	 */
	transcribeVideo?: (url: string) => Promise<CaptionWord[]>;
	/** Status callback for the transcription phase (e.g. to drive a UI label). */
	onCaptionStatus?: (msg: string | null) => void;
	/**
	 * When true (and a presenter slide is present), each row's transcript drives a
	 * freshly baked AI-presenter overlay (via `bakePresenter`) that is composited
	 * onto the row's clips. Requires `transcribeVideo` (to get the transcript) and
	 * `bakePresenter` (to produce the overlay).
	 */
	presenterEnabled?: boolean;
	/**
	 * Bake an AI-presenter overlay for a row's transcript, returning the hosted
	 * webm URL + its duration (seconds). Injected by the caller (browser bake).
	 * Results are cached per transcript text for the run.
	 */
	bakePresenter?: (
		transcript: string,
	) => Promise<{ src: string; duration: number } | null>;
	/** Status callback for the presenter bake phase (e.g. to drive a UI label). */
	onPresenterStatus?: (msg: string | null) => void;
	/**
	 * Reframe a clip-band source window into per-ratio footage URLs. Injected by
	 * the caller (browser WebCodecs reframe). Required for clip bands in CSV mode;
	 * results are cached per source+window for the run. Returns null on failure
	 * (the band renders as a gap).
	 */
	reframeClip?: (args: {
		sourceUrl: string;
		startSec: number;
		endSec: number;
		/** Source identity, so reframe can read the vision index's text boxes. */
		provider?: string;
		fileId?: string;
	}) => Promise<{ urlsByRatio: Record<string, string>; durationSec: number } | null>;
	/** Status callback for the clip-band reframe phase (e.g. to drive a UI label). */
	onClipStatus?: (msg: string | null) => void;
	/**
	 * Invoked once per row when a caption transcript was produced for that row,
	 * surfacing the (timeline-rebased) word timings and joined text. Lets callers
	 * reuse the transcript (e.g. for social-copy generation) instead of paying to
	 * transcribe the rendered video again. Only fired when words are available.
	 */
	onRowTranscript?: (info: {
		rowIndex: number;
		words: CaptionWord[];
		text: string;
	}) => void;
	/** Progress callback: (completed, total, lastCreatedId?). */
	onProgress?: (completed: number, total: number, lastId?: string) => void;
	/**
	 * Hook invoked after each row's template is created. This is the seam where a
	 * future step could kick off video rendering/export for the row.
	 */
	onRowTemplateCreated?: (info: {
		rowIndex: number;
		ratioId?: string;
		templateId: string;
		name: string;
		row: Record<string, string>;
	}) => void | Promise<void>;
	/** Auto-tag created templates from source file identity. */
	source?: {
		provider?: string | null;
		fileId?: string | null;
		fileName?: string | null;
		sourceId?: string | null;
	} | null;
}

export interface RunBulkGenerateResult {
	createdIds: string[];
	errors: { rowIndex: number; message: string }[];
}

function buildUrl(ctx: BulkGenerateContext, path: string): string {
	const url = `${ctx.templatesApiBase}${path}`;
	if (!ctx.templatesApiQuery) return url;
	return url.includes("?") ? `${url}&${ctx.templatesApiQuery}` : `${url}?${ctx.templatesApiQuery}`;
}

/** Fetch a single template's ShotStack edit by id. */
async function fetchTemplateEdit(
	ctx: BulkGenerateContext,
	id: string,
): Promise<ShotstackEdit | null> {
	const res = await fetch(buildUrl(ctx, `/${id}`), { credentials: "include" });
	if (!res.ok) return null;
	const body = (await res.json().catch(() => null)) as { edit?: ShotstackEdit } | null;
	return body?.edit ?? null;
}

/** Every unique template id a set of slides references (base + per-ratio). */
export function collectSlideTemplateIds(slides: PlannerSlide[]): string[] {
	return Array.from(
		new Set(
			slides
				.flatMap((s) => [s.templateId, ...Object.values(s.ratioTemplates ?? {})])
				.filter(Boolean),
		),
	);
}

/**
 * Fetch fresh edits for every template referenced by the slides. Always hits the
 * API so edits saved in the editor (a separate tab) are picked up — the planner's
 * cached edit map would otherwise be stale.
 */
export async function prefetchSlideEdits(
	ctx: BulkGenerateContext,
	slides: PlannerSlide[],
): Promise<Map<string, ShotstackEdit>> {
	const editsById = new Map<string, ShotstackEdit>();
	for (const id of collectSlideTemplateIds(slides)) {
		const edit = await fetchTemplateEdit(ctx, id);
		if (edit) editsById.set(id, edit);
	}
	return editsById;
}

/**
 * For each CSV row: combine the planned templates, apply the row's merge values,
 * and POST a new template. Returns the created template ids and any per-row
 * errors. Does not render/export video.
 */
export async function runBulkGenerate(
	opts: RunBulkGenerateOptions,
): Promise<RunBulkGenerateResult> {
	const {
		slides,
		rows,
		context,
		baseName,
		rowRange,
		ratios,
		reframeEnabled,
		forceZoomedOut,
		captionsEnabled,
		transcribeVideo,
		onCaptionStatus,
		onRowTranscript,
		presenterEnabled,
		bakePresenter,
		onPresenterStatus,
		reframeClip,
		onClipStatus,
		onProgress,
		onRowTemplateCreated,
		resolveBackground,
		source,
	} = opts;
	const result: RunBulkGenerateResult = { createdIds: [], errors: [] };

	// One backdrop image per output size, shared by every row at that size.
	const backgroundByVariant = new Map<
		string,
		{ src: string; presetId?: string } | null
	>();

	// Clip bands in the plan, in sequence order. Each row resolves its footage
	// from the band's CSV columns (csvSrcKeys), falling back to its pinnedClip.
	const clipBandSlides = [...slides]
		.filter((s) => s.kind === "clip")
		.sort((a, b) => (a.startTime ?? 0) - (b.startTime ?? 0));
	const clipsActive = clipBandSlides.length > 0 && !!reframeClip;
	// Cache reframed footage per source+window so a band shared across rows /
	// ratios is only reframed once during the run.
	const reframeCache = new Map<
		string,
		{ urlsByRatio: Record<string, string>; durationSec: number }
	>();
	// Case-insensitive row lookup (CSV headers may differ in case from the keys).
	const rowGet = (row: Record<string, string>, key: string): string => {
		if (key in row) return row[key];
		const target = key.toUpperCase();
		for (const [k, v] of Object.entries(row)) {
			if (k.toUpperCase() === target) return v;
		}
		return "";
	};
	// Resolve a clip band's source window for a row: CSV columns win, else pinned.
	const resolveBandSource = (
		slide: PlannerSlide,
		bandIndex: number,
		row: Record<string, string>,
	): {
		sourceUrl: string;
		startSec: number;
		endSec: number;
		provider?: string;
		fileId?: string;
	} | null => {
		const keys = resolveClipCsvKeys(slide, bandIndex);
		const csvSrc = rowGet(row, keys.src).trim();
		if (csvSrc) {
			const start = Number.parseFloat(rowGet(row, keys.start)) || 0;
			const endRaw = Number.parseFloat(rowGet(row, keys.end));
			const end = Number.isFinite(endRaw) && endRaw > start ? endRaw : start;
			return { sourceUrl: csvSrc, startSec: start, endSec: end };
		}
		const pinned = slide.pinnedClip;
		if (pinned?.sourceUrl && pinned.endSec > pinned.startSec) {
			return {
				sourceUrl: pinned.sourceUrl,
				startSec: pinned.startSec,
				endSec: pinned.endSec,
				provider: pinned.provider,
				fileId: pinned.fileId,
			};
		}
		return null;
	};

	const hasCaptionSlide = slides.some((s) => s.kind === "caption");
	const captionsActive = !!(captionsEnabled && hasCaptionSlide && transcribeVideo);
	const hasPresenterSlide = slides.some((s) => s.kind === "presenter");
	const presenterActive = !!(
		presenterEnabled &&
		hasPresenterSlide &&
		transcribeVideo &&
		bakePresenter
	);
	// A transcript is needed for captions and/or the presenter (which speaks it).
	const needTranscript = captionsActive || presenterActive;
	// Cache transcripts per resolved video URL so a video shared across rows /
	// ratios is only transcribed once during the run.
	const transcriptCache = new Map<string, CaptionWord[]>();
	// Cache baked presenter overlays per transcript text so a shared transcript
	// is only baked once during the run.
	const presenterCache = new Map<string, { src: string; duration: number }>();

	// Resolve which rows to process (1-indexed inclusive range → 0-based indices).
	const from = Math.max(1, rowRange?.from ?? 1);
	const to = Math.min(rows.length, rowRange?.to ?? rows.length);
	const indices: number[] = [];
	for (let i = from - 1; i <= to - 1; i++) indices.push(i);

	// One variant per ratio per row (or a single native-size variant if none).
	const variants: (RatioOutput | null)[] = ratios && ratios.length > 0 ? ratios : [null];
	const total = indices.length * variants.length;

	// Fetch each referenced template's edit once — base templates plus any
	// dedicated per-ratio templates the slides point at.
	const editsById = await prefetchSlideEdits(context, slides);

	let done = 0;
	for (const i of indices) {
		const row = rows[i];

		// Row transcript (timeline-rebased) — shared by captions and the presenter.
		// Undefined when neither needs it (leaves any placeholder alone); [] when
		// needed but no transcript is available (row's caption track is omitted).
		let rowCaptionWords: CaptionWord[] | undefined;
		// Joined transcript text (used to drive + cache the presenter bake).
		let rowTranscriptText = "";
		if (needTranscript) {
			rowCaptionWords = [];
			try {
				// Build a native combine to locate this row's primary source video.
				const probe = combineTemplatesForRow(slides, editsById, row, {});
				const primary = findPrimaryVideoClip(probe);
				if (primary) {
					let words = transcriptCache.get(primary.src);
					if (!words) {
						onCaptionStatus?.(`Transcribing row ${i + 1}…`);
						words = await transcribeVideo!(primary.src);
						transcriptCache.set(primary.src, words);
					}
					rowCaptionWords = rebaseWordsToTimeline(words, primary);
				}
			} catch (err) {
				console.warn(`[BulkGenerate] Transcription failed for row ${i + 1}:`, err);
				rowCaptionWords = [];
			} finally {
				onCaptionStatus?.(null);
			}
			// Surface the transcript once per row so callers can reuse it (social
			// copy) without re-transcribing the rendered video.
			if (rowCaptionWords && rowCaptionWords.length > 0) {
				rowTranscriptText = rowCaptionWords
					.map((w) => w.text)
					.join(" ")
					.replace(/\s+/g, " ")
					.trim();
				onRowTranscript?.({ rowIndex: i, words: rowCaptionWords, text: rowTranscriptText });
			}
		}

		// Bake this row's AI-presenter overlay from its transcript (once per row;
		// cached by transcript text so shared transcripts aren't re-baked).
		let rowPresenterClip: { src: string; duration: number } | undefined;
		if (presenterActive && rowTranscriptText) {
			try {
				let baked = presenterCache.get(rowTranscriptText);
				if (!baked) {
					onPresenterStatus?.(`Generating presenter for row ${i + 1}…`);
					const res = await bakePresenter!(rowTranscriptText);
					if (res) {
						baked = res;
						presenterCache.set(rowTranscriptText, res);
					}
				}
				if (baked) rowPresenterClip = baked;
			} catch (err) {
				console.warn(`[BulkGenerate] Presenter bake failed for row ${i + 1}:`, err);
			} finally {
				onPresenterStatus?.(null);
			}
		}

		// Reframe this row's clip bands (once per band; cached by source+window so
		// footage shared across rows / ratios is only reframed once). Maps the
		// band's slide id → its per-ratio footage URLs + duration.
		const rowBandFootage = new Map<
			string,
			{ urlsByRatio: Record<string, string>; durationSec: number }
		>();
		if (clipsActive) {
			for (let bi = 0; bi < clipBandSlides.length; bi++) {
				const band = clipBandSlides[bi];
				const source = resolveBandSource(band, bi, row);
				if (!source) continue;
				const cacheKey = `${source.sourceUrl}#${source.startSec}-${source.endSec}`;
				try {
					let footage = reframeCache.get(cacheKey);
					if (!footage) {
						onClipStatus?.(`Reframing clip for row ${i + 1}…`);
						const res = await reframeClip!(source);
						if (res) {
							footage = res;
							reframeCache.set(cacheKey, res);
						}
					}
					if (footage) rowBandFootage.set(band.id, footage);
				} catch (err) {
					console.warn(
						`[BulkGenerate] Clip reframe failed for row ${i + 1} band ${bi + 1}:`,
						err,
					);
				} finally {
					onClipStatus?.(null);
				}
			}
		}

		for (const variant of variants) {
			const name = variant
				? `${baseName} — row ${i + 1} — ${variant.id}`
				: `${baseName} — row ${i + 1}`;
			done++;
			try {
				// Resolve each band's footage URL for this variant's ratio.
				let clipSources:
					| Record<string, { src: string; duration: number }>
					| undefined;
				if (rowBandFootage.size > 0) {
					clipSources = {};
					for (const [slideId, footage] of rowBandFootage) {
						const src = variant
							? footage.urlsByRatio[variant.id]
							: Object.values(footage.urlsByRatio)[0];
						if (src) clipSources[slideId] = { src, duration: footage.durationSec };
					}
				}
				const variantKey = variant?.id ?? "native";
				if (resolveBackground && !backgroundByVariant.has(variantKey)) {
					backgroundByVariant.set(
						variantKey,
						await resolveBackground(variant?.width, variant?.height),
					);
				}
				const combined = combineTemplatesForRow(slides, editsById, row, {
					output: variant ? { width: variant.width, height: variant.height } : undefined,
					reframe: reframeEnabled
						? { ratioId: variant?.id, forceZoomedOut }
						: undefined,
					captionWords: captionsActive ? rowCaptionWords : undefined,
					presenterClip: rowPresenterClip,
					clipSources,
					background: backgroundByVariant.get(variantKey) ?? undefined,
				});
				const res = await fetch(buildUrl(context, ""), {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ name, edit: combined, source: source ?? null }),
				});
				if (!res.ok) {
					const j = (await res.json().catch(() => ({}))) as { error?: string };
					throw new Error(j.error || `Create failed (${res.status})`);
				}
				const body = (await res.json().catch(() => null)) as { id?: string } | null;
				if (!body?.id) throw new Error("Create succeeded but server returned no id");
				result.createdIds.push(body.id);
				onProgress?.(done, total, body.id);
				await onRowTemplateCreated?.({
					rowIndex: i,
					ratioId: variant?.id,
					templateId: body.id,
					name,
					row,
				});
			} catch (err) {
				result.errors.push({
					rowIndex: i,
					message: err instanceof Error ? err.message : String(err),
				});
				onProgress?.(done, total);
			}
		}
	}

	return result;
}
