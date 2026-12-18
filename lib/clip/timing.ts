/**
 * clip-timing.ts — variable-length clip policy and the marker that survives the
 * ShotStack round-trip.
 *
 * A template authored for bulk generation does not know how long it is: the
 * middle footage comes from a merge row. So a clip stores a *policy* ("my length
 * is whatever the source is", "sit 5s from the end") and the concrete
 * `start`/`length` numbers are re-derived whenever a duration becomes known —
 * at preview with a loaded row, and at generate.
 *
 * ShotStack has no notion of any of this, so the policy rides on the clip as an
 * `openreelTiming` marker (same pattern as `openreelBackground`) and the
 * resolved numbers stay in `start`/`length` so every existing renderer, exporter
 * and preview path keeps working unchanged.
 *
 * Kept free of DOM/canvas imports so the server-side converter, the browser
 * generate path, and the editor ruler can all read it.
 */

/** Where a clip's length comes from. */
export type ClipLengthPolicy =
	/** Authored `length` is the length (today's behavior). */
	| "fixed"
	/** Length comes from the resolved media — the indeterminate `//` span. */
	| "source"
	/** Length is the whole resolved composition. */
	| "fill";

/** What a clip's start is measured from. */
export type ClipStartAnchor =
	/** Offset from composition start (today's behavior). */
	| "start"
	/** Glued to the tail: `fromEndSec` before the composition ends. */
	| "end"
	/** Offset from the end of the `afterClipId` source clip. */
	| "after";

export interface ClipTimingPolicy {
	length: ClipLengthPolicy;
	anchor: ClipStartAnchor;
	/** When anchor is "end": how many seconds before the end this clip sits. */
	fromEndSec?: number;
	/** When anchor is "after": the `length: "source"` clip this follows. */
	afterClipId?: string;
}

/** Property carried on the ShotStack clip (not the asset). */
export const TIMING_CLIP_META_KEY = "openreelTiming";

/** The default policy — indistinguishable from a clip with no marker at all. */
export const DEFAULT_CLIP_TIMING: ClipTimingPolicy = {
	length: "fixed",
	anchor: "start",
};

type ClipLike = Record<string, unknown>;

const LENGTH_POLICIES: ClipLengthPolicy[] = ["fixed", "source", "fill"];
const ANCHORS: ClipStartAnchor[] = ["start", "end", "after"];

/**
 * Coerce arbitrary JSON into a valid policy, dropping fields that do not apply
 * to the chosen anchor so a stale `fromEndSec` cannot resurrect itself when a
 * clip is dragged back to the head.
 */
export function normalizeClipTiming(raw: unknown): ClipTimingPolicy | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const length = LENGTH_POLICIES.includes(rec.length as ClipLengthPolicy)
		? (rec.length as ClipLengthPolicy)
		: "fixed";
	const anchor = ANCHORS.includes(rec.anchor as ClipStartAnchor)
		? (rec.anchor as ClipStartAnchor)
		: "start";
	const out: ClipTimingPolicy = { length, anchor };
	if (anchor === "end") {
		const n = Number(rec.fromEndSec);
		out.fromEndSec = Number.isFinite(n) && n >= 0 ? n : 0;
	}
	if (anchor === "after") {
		const id = rec.afterClipId;
		if (typeof id === "string" && id) out.afterClipId = id;
	}
	return out;
}

/** True when this policy is the same as having no policy at all. */
export function isDefaultClipTiming(timing: ClipTimingPolicy | null | undefined): boolean {
	if (!timing) return true;
	return timing.length === "fixed" && timing.anchor === "start";
}

/** Read the marker off a ShotStack clip, or null when it carries no policy. */
export function readClipTiming(
	clip: ClipLike | null | undefined,
): ClipTimingPolicy | null {
	if (!clip || typeof clip !== "object") return null;
	return normalizeClipTiming(clip[TIMING_CLIP_META_KEY]);
}

/**
 * Stamp the marker onto a ShotStack clip, returning a new object.
 *
 * A default policy writes no marker at all (and strips an existing one) so
 * templates that never touch variable timing round-trip byte-identical.
 *
 * `clipId` is written as the clip's `id` because `afterClipId` references it and
 * the importer only preserves an id that is already on the ShotStack clip.
 */
export function withClipTiming<T extends ClipLike>(
	clip: T,
	timing: ClipTimingPolicy | null | undefined,
	clipId?: string,
): T {
	const normalized = timing ? normalizeClipTiming(timing) : null;
	if (!normalized || isDefaultClipTiming(normalized)) {
		if (!(TIMING_CLIP_META_KEY in clip)) return clip;
		const { [TIMING_CLIP_META_KEY]: _drop, ...rest } = clip;
		return rest as T;
	}
	return {
		...clip,
		[TIMING_CLIP_META_KEY]: normalized,
		...(clipId ? { id: clipId } : {}),
	};
}

/* ------------------------------------------------------------------ */
/*  Bands                                                              */
/* ------------------------------------------------------------------ */

/**
 * One clip as far as timing is concerned. Deliberately minimal so the editor
 * (OpenReel clips) and generate (ShotStack clips) feed the same solver.
 */
export interface TimedClipInput {
	id: string;
	/** Clips on the same track play in sequence; different tracks overlap. */
	trackKey: string;
	/** Authored start — an absolute offset, or a band-relative one when anchored. */
	start: number;
	/** Authored length, used as the fallback for a source clip we cannot measure. */
	length: number;
	timing?: ClipTimingPolicy | null;
	/** Measured duration of the resolved media, when known. */
	sourceDuration?: number;
}

export type TimingBandKind = "start" | "source" | "after" | "end";

export interface TimingBand {
	kind: TimingBandKind;
	/** For "source" and "after": the source clip that owns this band. */
	sourceClipId?: string;
	/** Absolute offset of the band in the resolved composition. */
	offset: number;
	duration: number;
	/** True when a source clip in this band has no measured duration yet. */
	indeterminate: boolean;
}

export interface ResolvedClipTime {
	start: number;
	length: number;
}

export interface ResolvedTiming {
	/** Composition duration = sum of band durations. */
	duration: number;
	clips: Record<string, ResolvedClipTime>;
	bands: TimingBand[];
	/** True when at least one source clip still has no measured duration. */
	indeterminate: boolean;
}

/** Longest sequential run per track, since separate tracks overlap. */
function bandDuration(
	clips: Array<{ trackKey: string; duration: number }>,
): number {
	const perTrack = new Map<string, number>();
	for (const c of clips) {
		perTrack.set(c.trackKey, (perTrack.get(c.trackKey) ?? 0) + c.duration);
	}
	let max = 0;
	for (const total of perTrack.values()) max = Math.max(max, total);
	return max;
}

/**
 * Resolve every clip's absolute `start`/`length` from its policy.
 *
 * The composition is a sequence of bands:
 *
 *   [start] // [source] [after] // [source] [after] ... [end]
 *
 * Each `length: "source"` clip opens a gutter. Adjacent source clips (nothing
 * anchored after the earlier one) share a gutter and overlap; a gutter followed
 * by `anchor: "after"` clips closes and the next source clip opens a new one.
 * `fill` clips span the resolved composition and add nothing to it.
 */
export function resolveClipTimings(
	inputs: TimedClipInput[],
): ResolvedTiming {
	const timingOf = (c: TimedClipInput): ClipTimingPolicy =>
		normalizeClipTiming(c.timing) ?? DEFAULT_CLIP_TIMING;

	const sourceClips = inputs
		.filter((c) => timingOf(c).length === "source")
		.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));

	const afterByTarget = new Map<string, TimedClipInput[]>();
	const orphanedAfter: TimedClipInput[] = [];
	const sourceIds = new Set(sourceClips.map((c) => c.id));
	for (const c of inputs) {
		const t = timingOf(c);
		if (t.anchor !== "after") continue;
		// A dangling reference (the source clip was deleted) degrades to a plain
		// start-anchored clip rather than inventing a band.
		if (!t.afterClipId || !sourceIds.has(t.afterClipId)) {
			orphanedAfter.push(c);
			continue;
		}
		const list = afterByTarget.get(t.afterClipId) ?? [];
		list.push(c);
		afterByTarget.set(t.afterClipId, list);
	}

	const isHeadClip = (c: TimedClipInput): boolean => {
		const t = timingOf(c);
		if (t.length === "source" || t.length === "fill") return false;
		if (t.anchor === "end") return false;
		if (t.anchor === "after") return orphanedAfter.includes(c);
		return true;
	};
	const headClips = inputs.filter(isHeadClip);
	const endClips = inputs.filter((c) => timingOf(c).anchor === "end");
	const fillClips = inputs.filter((c) => timingOf(c).length === "fill");

	const sourceDurationOf = (c: TimedClipInput): { value: number; known: boolean } => {
		const measured = c.sourceDuration;
		if (typeof measured === "number" && Number.isFinite(measured) && measured > 0) {
			return { value: measured, known: true };
		}
		return { value: Math.max(0, c.length), known: false };
	};

	const clips: Record<string, ResolvedClipTime> = {};
	const bands: TimingBand[] = [];

	// ── Head band: authored starts are already absolute ──
	const headDuration = headClips.reduce(
		(max, c) => Math.max(max, c.start + c.length),
		0,
	);
	bands.push({
		kind: "start",
		offset: 0,
		duration: headDuration,
		indeterminate: false,
	});
	for (const c of headClips) {
		clips[c.id] = { start: c.start, length: c.length };
	}

	// ── Gutters: group adjacent source clips, then their after-band ──
	let cursor = headDuration;
	let anyIndeterminate = false;
	let gutter: TimedClipInput[] = [];

	const flushGutter = (afterClips: TimedClipInput[]) => {
		if (gutter.length === 0 && afterClips.length === 0) return;

		const measured = gutter.map((c) => ({
			clip: c,
			...sourceDurationOf(c),
		}));
		const indeterminate = measured.some((m) => !m.known);
		if (indeterminate) anyIndeterminate = true;

		const gutterDuration = bandDuration(
			measured.map((m) => ({ trackKey: m.clip.trackKey, duration: m.value })),
		);
		bands.push({
			kind: "source",
			sourceClipId: gutter[0]?.id,
			offset: cursor,
			duration: gutterDuration,
			indeterminate,
		});

		// Sequential within a track, concurrent across tracks.
		const trackCursor = new Map<string, number>();
		for (const m of measured) {
			const key = m.clip.trackKey;
			const localStart = trackCursor.get(key) ?? 0;
			clips[m.clip.id] = { start: cursor + localStart, length: m.value };
			trackCursor.set(key, localStart + m.value);
		}
		cursor += gutterDuration;

		if (afterClips.length > 0) {
			const afterDuration = afterClips.reduce(
				(max, c) => Math.max(max, c.start + c.length),
				0,
			);
			bands.push({
				kind: "after",
				sourceClipId: gutter[gutter.length - 1]?.id,
				offset: cursor,
				duration: afterDuration,
				indeterminate: false,
			});
			for (const c of afterClips) {
				clips[c.id] = { start: cursor + c.start, length: c.length };
			}
			cursor += afterDuration;
		}

		gutter = [];
	};

	for (const src of sourceClips) {
		gutter.push(src);
		const following = afterByTarget.get(src.id) ?? [];
		if (following.length > 0) flushGutter(following);
	}
	flushGutter([]);

	// ── End band: `fromEndSec` is measured back from the composition end ──
	const endDuration = endClips.reduce(
		(max, c) => Math.max(max, timingOf(c).fromEndSec ?? 0),
		0,
	);
	if (endClips.length > 0) {
		bands.push({
			kind: "end",
			offset: cursor,
			duration: endDuration,
			indeterminate: false,
		});
	}

	const duration = cursor + endDuration;

	for (const c of endClips) {
		const fromEnd = timingOf(c).fromEndSec ?? 0;
		clips[c.id] = {
			start: Math.max(0, duration - fromEnd),
			length: c.length,
		};
	}
	for (const c of fillClips) {
		clips[c.id] = { start: 0, length: duration };
	}
	for (const c of orphanedAfter) {
		if (!clips[c.id]) clips[c.id] = { start: c.start, length: c.length };
	}

	return { duration, clips, bands, indeterminate: anyIndeterminate };
}

/** True when any clip carries a policy that needs a `//` gutter or an end band. */
export function hasElasticTiming(inputs: TimedClipInput[]): boolean {
	return inputs.some((c) => {
		const t = normalizeClipTiming(c.timing);
		if (!t) return false;
		return t.length === "source" || t.anchor === "end" || t.anchor === "after";
	});
}

/* ------------------------------------------------------------------ */
/*  ShotStack edit resolution                                          */
/* ------------------------------------------------------------------ */

/**
 * Structural subset of a ShotStack edit. Declared locally rather than imported
 * so `lib/template/converter.ts` can depend on this module without a cycle.
 */
interface EditLike {
	timeline?: { tracks?: Array<{ clips?: ClipLike[] }> };
	[key: string]: unknown;
}

export interface ResolveEditTimingOptions {
	/**
	 * Measured duration (seconds) of a `length: "source"` clip's resolved media,
	 * keyed by the clip's `id`. Probing media is async and environment-specific,
	 * so callers measure first and pass the answers in.
	 */
	sourceDurations?: Record<string, number>;
	/** Fallback lookup by resolved `asset.src` when the clip has no id. */
	durationForSrc?: (src: string) => number | undefined;
}

export interface ResolveEditTimingResult {
	/** Composition duration after resolution. */
	duration: number;
	/** True when a source clip could not be measured (its authored length stood in). */
	indeterminate: boolean;
	bands: TimingBand[];
	/** How many clips carried a non-default policy. */
	timedClipCount: number;
}

/**
 * Rewrite a ShotStack edit's `start`/`length` in place from each clip's
 * `openreelTiming` policy, so a template authored against `//` gutters renders
 * as a concrete 0→T composition.
 *
 * A clip with no marker is left exactly as authored. An edit with no markers at
 * all is untouched, so this is safe to call unconditionally before every render.
 */
export function resolveEditTiming(
	edit: EditLike,
	opts: ResolveEditTimingOptions = {},
): ResolveEditTimingResult {
	const tracks = edit.timeline?.tracks ?? [];
	const inputs: TimedClipInput[] = [];
	const refs: Array<{ clip: ClipLike; id: string }> = [];

	tracks.forEach((track, trackIndex) => {
		const clips = track?.clips ?? [];
		clips.forEach((clip, clipIndex) => {
			if (!clip || typeof clip !== "object") return;
			const timing = readClipTiming(clip);
			const rawId = clip.id;
			const id =
				typeof rawId === "string" && rawId
					? rawId
					: `__t${trackIndex}c${clipIndex}`;
			const asset = clip.asset as Record<string, unknown> | undefined;
			const src = typeof asset?.src === "string" ? asset.src : "";
			const measured =
				opts.sourceDurations?.[id] ??
				(src ? opts.durationForSrc?.(src) : undefined);
			inputs.push({
				id,
				trackKey: String(trackIndex),
				start: Number(clip.start) || 0,
				length: Number(clip.length) || 0,
				timing,
				sourceDuration: measured,
			});
			refs.push({ clip, id });
		});
	});

	const timedClipCount = inputs.filter(
		(c) => !isDefaultClipTiming(normalizeClipTiming(c.timing)),
	).length;

	if (timedClipCount === 0) {
		const duration = inputs.reduce(
			(max, c) => Math.max(max, c.start + c.length),
			0,
		);
		return { duration, indeterminate: false, bands: [], timedClipCount: 0 };
	}

	const resolved = resolveClipTimings(inputs);
	for (const { clip, id } of refs) {
		const hit = resolved.clips[id];
		if (!hit) continue;
		clip.start = hit.start;
		clip.length = hit.length;
	}

	return {
		duration: resolved.duration,
		indeterminate: resolved.indeterminate,
		bands: resolved.bands,
		timedClipCount,
	};
}
