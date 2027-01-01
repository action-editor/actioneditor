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

import { spliceClipMeta } from "@/lib/caption/srt";
import { readClipState } from "@/lib/clip/state-sideband";
import { isBackgroundClip } from "@/lib/editor/background-track";
import { OPENREEL_EXT_MERGE_KEY, parseExtensions } from "@/lib/editor/extensions";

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
	/** Authored start: where the template has the clip. One that follows footage may count from the footage's end instead (`afterFootage`). */
	start: number;
	/** Authored length, used as the fallback for a source clip we cannot measure. */
	length: number;
	timing?: ClipTimingPolicy | null;
	/** Measured duration of the resolved media, when known: the length of a source clip, and all a clip of another length has to play (`endWithFootage`). */
	sourceDuration?: number;
	/** The backdrop: as long as the video, so it says nothing about where the rest goes. */
	backdrop?: boolean;
}

/** Clips laid in a row where the template has one: the stretches of a joined clip, the shots of a scene. */
export interface FootageRun {
	/** In play order, the first under the template clip's own id. */
	ids: readonly string[];
	/** Where the template has that clip. */
	start: number;
	length: number;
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

/** Placed closer than this, two edges are one. */
export const EDGE_SEC = 0.05;
/** A clip that starts within this much of the footage's end, and goes on past it, comes after it: scenes cross-fade. */
export const AFTER_FOOTAGE_SLACK_SEC = 1;

/** A stretch of footage: where the template has it, and where this row's footage puts it. */
export interface Stretch {
	from: number;
	to: number;
	newFrom: number;
	newTo: number;
}

const roundMs = (n: number) => Math.round(n * 1000) / 1000;

interface StretchAt {
	stretch: Stretch;
	after: boolean;
}

/** The stretch a clip from `at` to `end` starts over, else the one that ended last before it. */
export function stretchAt(stretches: readonly Stretch[], at: number, end: number): StretchAt | null {
	let over: Stretch | null = null;
	let ended: Stretch | null = null;
	for (const s of stretches) {
		if (s.from > at + EDGE_SEC) continue;
		const slack = end > s.to + EDGE_SEC ? Math.min(AFTER_FOOTAGE_SLACK_SEC, (s.to - s.from) / 4) : EDGE_SEC;
		if (at < s.to - slack || at <= s.from + EDGE_SEC) over = s;
		else if (!ended || s.to >= ended.to) ended = s;
	}
	if (over) return { stretch: over, after: false };
	return ended ? { stretch: ended, after: true } : null;
}

/** Where a clip that starts at `start` goes with that stretch: as far from its start, or from its end. */
export function startWith(at: StretchAt | null, start: number): number {
	if (!at) return start;
	return at.after ? at.stretch.newTo + (start - at.stretch.to) : at.stretch.newFrom + (start - at.stretch.from);
}

/**
 * A clip with a time of its own, once the footage under it has another length.
 * What lies over the footage keeps its distance from the footage's start, what
 * follows it keeps its distance from the end. Over footage that is now shorter a
 * clip stops where the footage does; one that closed it (a call to action over
 * the last seconds) still closes it; one the footage no longer reaches has no
 * length, and is not shown.
 */
function placeAround(clip: TimedClipInput, stretches: readonly Stretch[]): ResolvedClipTime {
	const end = clip.start + clip.length;
	const at = stretchAt(stretches, clip.start, end);
	const floor = at ? at.stretch.newFrom : 0;
	const start = Math.max(floor, startWith(at, clip.start));

	let last: Stretch | null = null;
	for (const s of stretches) {
		if (s.from < end - EDGE_SEC && (!last || s.to >= last.to)) last = s;
	}
	const closes = !!last && end >= last.to - EDGE_SEC;
	const limit = last ? last.newTo + Math.max(0, end - last.to) : end;
	const shown = Math.min(start + clip.length, limit) - start;
	if (shown >= clip.length / 2) return { start: roundMs(start), length: roundMs(shown) };
	if (closes) {
		const from = Math.max(floor, limit - clip.length);
		return { start: roundMs(from), length: roundMs(limit - from) };
	}
	return { start: roundMs(start), length: shown >= 0.1 ? roundMs(shown) : 0 };
}

/**
 * How long after its footage ends a clip that follows it starts. Drawn after the
 * footage, as the editor has it, that is the time between them there; a start
 * from before the footage's end is already counted from that end.
 */
function afterFootage(clip: TimedClipInput, footageEnd: number, footageLength: number): number {
	const drawnAfter = footageLength > 0 && clip.start >= footageEnd - Math.min(AFTER_FOOTAGE_SLACK_SEC, footageLength / 4);
	return drawnAfter ? clip.start - footageEnd : clip.start;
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
 * What a source-length clip plays: its media's length, or its own until that is measured. A second
 * cut of a clip that starts past a shorter file's end plays nothing: 0 is a length, not an unknown.
 */
const sourceLength = (c: TimedClipInput): { value: number; known: boolean } => {
	const measured = c.sourceDuration;
	if (typeof measured === "number" && Number.isFinite(measured) && measured >= 0) return { value: measured, known: true };
	return { value: Math.max(0, c.length), known: false };
};

/**
 * Resolve every clip's absolute `start`/`length` from its policy (`layOut`).
 * The clips of a run are laid out as the one clip the template has, so whatever
 * is over or after that clip goes where it goes for a single clip as long.
 */
export function resolveClipTimings(inputs: readonly TimedClipInput[], runs: readonly FootageRun[] = []): ResolvedTiming {
	const byId = new Map(inputs.map((c) => [c.id, c]));
	const present = runs.map((run) => ({ ...run, clips: run.ids.flatMap((id) => byId.get(id) ?? []) })).filter((run) => run.clips.length > 0);
	if (present.length === 0) return layOut(inputs);

	const runOf = new Map(present.flatMap((run) => run.clips.map((c) => [c.id, run] as const)));
	const resolved = layOut(
		inputs.flatMap((c) => {
			const run = runOf.get(c.id);
			if (run && run.clips[0] !== c) return [];
			const follows = c.timing?.anchor === "after" ? runOf.get(c.timing.afterClipId ?? "") : undefined;
			const timing = c.timing && follows && follows !== run ? { ...c.timing, afterClipId: follows.clips[0].id } : c.timing;
			if (!run) return [{ ...c, timing }];
			return [
				{
					...c,
					start: run.start,
					length: run.length,
					timing: timing?.length === "source" ? timing : { length: "source" as const, anchor: "start" as const },
					sourceDuration: run.clips.reduce((sum, piece) => sum + sourceLength(piece).value, 0),
				},
			];
		}),
	);
	for (const run of present) {
		let at = resolved.clips[run.clips[0].id].start;
		for (const piece of run.clips) {
			const length = sourceLength(piece).value;
			resolved.clips[piece.id] = { start: roundMs(at), length };
			at += length;
		}
	}
	return { ...resolved, indeterminate: resolved.indeterminate || present.some((run) => run.clips.some((piece) => !sourceLength(piece).known)) };
}

/**
 * The composition is a sequence of bands:
 *
 *   [start] // [source] [after] // [source] [after] ... [end]
 *
 * Each `length: "source"` clip opens a gutter. Adjacent source clips (nothing
 * anchored after the earlier one) share a gutter and overlap; a gutter followed
 * by `anchor: "after"` clips closes and the next source clip opens a new one.
 * `fill` clips span the resolved composition and add nothing to it.
 *
 * That is the layout when what has a time of its own ends before the footage
 * begins (an intro). In a template that has clips over its footage, or fixed
 * ones after it, the footage stays where the template has it (`placeAround`):
 * a title drawn over the opening is over the opening of every video. It used to
 * count as an intro, so the footage waited, on black, until it was gone.
 *
 * With no source clip at all, the template is as long as its Background.
 */
function layOut(inputs: readonly TimedClipInput[]): ResolvedTiming {
	const hasFootage = inputs.some((c) => !c.backdrop && normalizeClipTiming(c.timing)?.length === "source");
	const timingOf = (c: TimedClipInput): ClipTimingPolicy =>
		c.backdrop && hasFootage ? { length: "fill", anchor: "start" } : (normalizeClipTiming(c.timing) ?? DEFAULT_CLIP_TIMING);

	const sourceIds = new Set(inputs.filter((c) => timingOf(c).length === "source").map((c) => c.id));
	/** The source clip this one says it follows. A deleted one is nobody. */
	const targetOf = (c: TimedClipInput): string | undefined => {
		const t = timingOf(c);
		if (t.anchor !== "after" || !t.afterClipId || t.afterClipId === c.id) return undefined;
		return sourceIds.has(t.afterClipId) ? t.afterClipId : undefined;
	};

	const afterByTarget = new Map<string, TimedClipInput[]>();
	const nextByTarget = new Map<string, TimedClipInput[]>();
	const orphanedAfter: TimedClipInput[] = [];
	for (const c of inputs) {
		if (timingOf(c).anchor !== "after") continue;
		const target = targetOf(c);
		// A dangling reference (the source clip was deleted) degrades to a plain
		// start-anchored clip rather than inventing a band.
		if (!target) {
			if (!sourceIds.has(c.id)) orphanedAfter.push(c);
			continue;
		}
		// Footage after footage is the next stretch, not part of the first one's
		// after-band: counted as both, a row of AI shots had black between them.
		const map = sourceIds.has(c.id) ? nextByTarget : afterByTarget;
		map.set(target, [...(map.get(target) ?? []), c]);
	}

	/** The clips that follow this footage, each starting from its end. */
	const followersOf = (src: TimedClipInput, end: number) =>
		(afterByTarget.get(src.id) ?? []).map((c) => ({ ...c, start: afterFootage(c, end, src.length) }));

	const byStart = (a: TimedClipInput, b: TimedClipInput) => a.start - b.start || a.id.localeCompare(b.id);
	const sourceClips: TimedClipInput[] = [];
	const visited = new Set<TimedClipInput>();
	const visit = (c: TimedClipInput) => {
		if (visited.has(c)) return;
		visited.add(c);
		sourceClips.push(c);
		for (const next of (nextByTarget.get(c.id) ?? []).sort(byStart)) visit(next);
	};
	const sources = inputs.filter((c) => sourceIds.has(c.id)).sort(byStart);
	for (const c of sources) if (!targetOf(c)) visit(c);
	for (const c of sources) visit(c);

	const isHeadClip = (c: TimedClipInput): boolean => {
		const t = timingOf(c);
		if (t.length === "source" || t.length === "fill") return false;
		if (t.anchor === "end") return false;
		if (t.anchor === "after") return orphanedAfter.includes(c);
		return true;
	};
	const headClips = inputs.filter(isHeadClip);
	const endClips = inputs.filter((c) => timingOf(c).anchor === "end" && timingOf(c).length !== "source");
	const fillClips = inputs.filter((c) => timingOf(c).length === "fill");

	const clips: Record<string, ResolvedClipTime> = {};
	const bands: TimingBand[] = [];
	const anyIndeterminate = sourceClips.some((c) => !sourceLength(c).known);

	const headDuration = headClips.reduce(
		(max, c) => Math.max(max, c.start + c.length),
		0,
	);

	// ── Does the template show the footage among its fixed clips? ──
	// A source clip with no length has no place of its own yet.
	const opener = sourceClips[0];
	const placed = !!opener && sourceClips.every((c) => c.length > 0 || !!targetOf(c));
	const drawnOver = (under: readonly TimedClipInput[], c: TimedClipInput) =>
		under.some((s) => s.length > 0 && s.trackKey !== c.trackKey && Math.min(s.start + s.length, c.start + c.length) - Math.max(s.start, c.start) > c.length / 2);
	const amongFixed = placed && headDuration > opener.start + EDGE_SEC;

	let cursor = 0;
	if (amongFixed) {
		const stretches: Stretch[] = [];
		const stretchOf = new Map<string, Stretch>();
		let floor = 0;
		for (const src of sourceClips) {
			const { value, known } = sourceLength(src);
			const target = targetOf(src);
			const before = target ? stretchOf.get(target) : undefined;
			const from = before ? before.to : src.start;
			let newFrom = before ? before.newTo : startWith(stretchAt(stretches, src.start, src.start + src.length), src.start);
			newFrom = Math.max(newFrom, before || stretches.length === 0 || from >= stretches[stretches.length - 1].to - EDGE_SEC ? floor : 0);
			const stretch: Stretch = { from, to: from + src.length, newFrom, newTo: newFrom + value };
			stretches.push(stretch);
			stretchOf.set(src.id, stretch);
			clips[src.id] = { start: roundMs(newFrom), length: value };
			bands.push({ kind: "source", sourceClipId: src.id, offset: roundMs(newFrom), duration: value, indeterminate: !known });
			cursor = Math.max(cursor, stretch.newTo);
			const following = followersOf(src, stretch.to);
			if (following.length > 0) {
				const afterDuration = following.reduce((max, c) => Math.max(max, c.start + c.length), 0);
				bands.push({ kind: "after", sourceClipId: src.id, offset: roundMs(stretch.newTo), duration: afterDuration, indeterminate: false });
				for (const c of following) clips[c.id] = { start: roundMs(stretch.newTo + c.start), length: c.length };
				floor = stretch.newTo + afterDuration;
				cursor = Math.max(cursor, floor);
			}
		}
		for (const c of headClips) {
			const at = placeAround(c, stretches);
			clips[c.id] = at;
			if (at.length > 0) cursor = Math.max(cursor, at.start + at.length);
		}
		// While a length is still unknown the ruler reads the fixed clips' own clock,
		// then the gutter.
		const lead = anyIndeterminate ? headDuration : stretches[0].newFrom;
		bands.unshift({ kind: "start", offset: 0, duration: roundMs(lead), indeterminate: false });
	} else {
		// ── Head band: authored starts are already absolute ──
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
		cursor = headDuration;
		let gutter: TimedClipInput[] = [];

		const flushGutter = (afterClips: TimedClipInput[]) => {
			if (gutter.length === 0 && afterClips.length === 0) return;

			const measured = gutter.map((c) => ({
				clip: c,
				...sourceLength(c),
			}));
			const gutterDuration = bandDuration(
				measured.map((m) => ({ trackKey: m.clip.trackKey, duration: m.value })),
			);
			bands.push({
				kind: "source",
				sourceClipId: gutter[0]?.id,
				offset: cursor,
				duration: gutterDuration,
				indeterminate: measured.some((m) => !m.known),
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
					clips[c.id] = { start: roundMs(cursor + c.start), length: c.length };
				}
				cursor += afterDuration;
			}

			gutter = [];
		};

		for (const src of sourceClips) {
			if (targetOf(src)) flushGutter([]);
			gutter.push(src);
			const following = followersOf(src, src.start + src.length);
			if (following.length > 0) flushGutter(following);
		}
		flushGutter([]);
	}

	// ── End band: `fromEndSec` is measured back from the composition end ──
	// One the template has over its footage stays over it, and adds no time; so
	// does one inside a template that is as long as its Background.
	const spans = placed ? sourceClips : hasFootage ? [] : inputs.filter((c) => c.backdrop);
	const closing = endClips.filter((c) => !drawnOver(spans, c));
	const endDuration = closing.reduce(
		(max, c) => Math.max(max, timingOf(c).fromEndSec ?? 0),
		0,
	);
	if (closing.length > 0) {
		bands.push({
			kind: "end",
			offset: cursor,
			duration: endDuration,
			indeterminate: false,
		});
	}

	const duration = roundMs(cursor + endDuration);

	for (const c of endClips) {
		const fromEnd = timingOf(c).fromEndSec ?? 0;
		clips[c.id] = {
			start: roundMs(Math.max(0, duration - fromEnd)),
			length: c.length,
		};
	}
	for (const c of fillClips) {
		clips[c.id] = { start: 0, length: duration };
	}
	for (const c of inputs) if (c.backdrop) clips[c.id] = { start: 0, length: duration };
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
/*  Footage that is over before its place                              */
/* ------------------------------------------------------------------ */

/** What a clip has for a place this long: all of it, or what its file holds when that is less. */
const playedOf = (c: TimedClipInput, length: number): number =>
	typeof c.sourceDuration === "number" && c.sourceDuration >= 0 ? Math.min(length, c.sourceDuration) : length;

const runsOut = (c: TimedClipInput, length: number): boolean => playedOf(c, length) < length - EDGE_SEC;

/**
 * A clip whose file is over before its place is leaves the rest of the place empty: black, or its
 * last picture standing still. When nothing else goes on after it the video ends with it, as with a
 * source-length clip: `clips` is shortened in place and the new end returned. Otherwise nothing
 * changes (null): a title, a sound or an end card is never cut off. `otherEnd` is where the last of
 * what is not among the inputs ends.
 */
export function endWithFootage(inputs: readonly TimedClipInput[], clips: Record<string, ResolvedClipTime>, otherEnd = 0): number | null {
	let footageEnd = 0;
	let restEnd = otherEnd;
	for (const c of inputs) {
		const at = clips[c.id];
		// A backdrop or a fill clip is as long as the rest, whatever that is.
		if (!at || at.length <= 0 || c.backdrop || normalizeClipTiming(c.timing)?.length === "fill") continue;
		if (!runsOut(c, at.length)) restEnd = Math.max(restEnd, at.start + at.length);
		else if (playedOf(c, at.length) > 0) footageEnd = Math.max(footageEnd, at.start + playedOf(c, at.length));
	}
	if (footageEnd === 0 || restEnd > footageEnd + EDGE_SEC) return null;
	const end = roundMs(Math.max(footageEnd, restEnd));
	for (const at of Object.values(clips)) at.length = Math.max(0, Math.min(at.length, roundMs(end - at.start)));
	return end;
}

/** A stretch of the video where a clip has its place and nothing left to show. */
export interface FootageGap {
	fromSec: number;
	toSec: number;
}

/** A shorter one is a few frames, and not worth a word. */
const MIN_GAP_SEC = 0.3;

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
	 * Measured duration (seconds) of a clip's resolved media, keyed by the clip's
	 * id (`timedClipId`): of every `length: "source"` clip, and of one with another
	 * length that a row filled, which may be shorter than its place. Probing media
	 * is async and environment-specific, so callers measure first and pass the
	 * answers in.
	 */
	sourceDurations?: Record<string, number>;
	/** Fallback lookup by resolved `asset.src` when the clip has no id. */
	durationForSrc?: (src: string) => number | undefined;
	/** The clips that stand where the template has one (run-merge.ts, merge-ai-place.ts). */
	runs?: readonly FootageRun[];
	/** Something the edit does not hold yet (a voice) may go on after the footage, so the video does not end with it. */
	keepsLength?: boolean;
	/** It was saved as it was laid out (a row's own template, with the shots of the row's AI scene): every clip keeps its time. */
	laidOut?: boolean;
}

export interface ResolveEditTimingResult {
	/** Composition duration after resolution. */
	duration: number;
	/** True when a source clip could not be measured (its authored length stood in). */
	indeterminate: boolean;
	bands: TimingBand[];
	/** How many clips carried a non-default policy. */
	timedClipCount: number;
	/** Clips left out: they lay over a part of the footage this shorter one does not have. */
	hidden: number;
	/** Where footage was over before its place in the template, and something else goes on. */
	footageGaps: FootageGap[];
}

/** The id a clip's timing goes by: its own, or its place for one saved without. */
export function timedClipId(clip: ClipLike, trackIndex: number, clipIndex: number): string {
	return typeof clip.id === "string" && clip.id ? clip.id : `__t${trackIndex}c${clipIndex}`;
}

/** A clip on a track, as `resolveEditTiming` read it. */
interface EditClip {
	clip: ClipLike;
	trackIndex: number;
	input: TimedClipInput;
}

/**
 * What an edit says outside a clip's own times, for `endWithFootage`: where the last of what is not
 * on a track ends, and the clips whose file does not simply run from start to end (a speed ramp, a
 * freeze, one played in reverse), so its length does not say when their picture is over.
 */
function besideTheTracks(edit: EditLike, onTracks: readonly EditClip[]): { endSec: number; uneven: Set<string> } {
	const entry = Array.isArray(edit.merge) ? edit.merge.find((m) => m?.find === OPENREEL_EXT_MERGE_KEY) : undefined;
	const ext = typeof entry?.replace === "string" ? parseExtensions(entry.replace) : null;
	const own = [ext?.lottieClips, ext?.stickerClips, ext?.pluginClips, ext?.sceneClips, ext?.particles, ext?.adjustmentLayers, ext?.nestedSequences?.instances];
	const times = own.flatMap((list) => (list ?? []) as Array<{ startTime?: number; duration?: number }>);
	const uneven = (ext?.speed ?? []).filter((s) => s.reverse || s.keyframes?.length || s.freezeFrames?.length).map((s) => s.clipId);
	// A soundtrack plays as long as the video does, ShotStack's "auto" and "end" are no numbers, and
	// two clips under one id have one time between them here.
	const unknown =
		!!(edit.timeline as { soundtrack?: { src?: string } } | undefined)?.soundtrack?.src ||
		onTracks.some(({ clip }) => !Number.isFinite(Number(clip.start)) || !Number.isFinite(Number(clip.length))) ||
		new Set(onTracks.map(({ input }) => input.id)).size < onTracks.length;
	return {
		endSec: unknown ? Number.POSITIVE_INFINITY : Math.max(0, ...times.map((c) => (Number(c.startTime) || 0) + (Number(c.duration) || 0))),
		uneven: new Set([...uneven, ...onTracks.filter(({ clip }) => readClipState(clip)?.reversed).map(({ input }) => input.id)]),
	};
}

/** A picture over the whole frame: what is behind it is not seen. */
function fillsFrame(clip: ClipLike): boolean {
	const asset = (clip.asset ?? {}) as Record<string, unknown>;
	const offset = (clip.offset ?? {}) as { x?: number; y?: number };
	const below = (v: unknown) => typeof v === "number" && v < 1;
	return (
		(asset.type === "video" || asset.type === "image") &&
		clip.fit !== "none" &&
		!(clip.openreelZone || asset.chromaKey || asset.left || asset.top || offset.x || offset.y || below(clip.scale) || below(clip.opacity))
	);
}

/** Where a video has its place and nothing left to show, less what a picture in front of it covers. */
function emptyPlaces(onTracks: readonly EditClip[], clips: Record<string, ResolvedClipTime>): FootageGap[] {
	const open: FootageGap[] = [];
	for (const { clip, trackIndex, input } of onTracks) {
		const at = clips[input.id];
		if (!at || input.backdrop || (clip.asset as { type?: string } | undefined)?.type !== "video" || !runsOut(input, at.length)) continue;
		let left: FootageGap[] = [{ fromSec: at.start + playedOf(input, at.length), toSec: at.start + at.length }];
		for (const other of onTracks) {
			const over = clips[other.input.id];
			// The first track is in front, and so is what comes later on the same one.
			const inFront = other.trackIndex < trackIndex || (other.trackIndex === trackIndex && over?.start > at.start);
			if (!over || !inFront || !fillsFrame(other.clip)) continue;
			const overEnd = over.start + playedOf(other.input, over.length);
			left = left.flatMap((g) => [
				{ fromSec: g.fromSec, toSec: Math.min(g.toSec, over.start) },
				{ fromSec: Math.max(g.fromSec, overEnd), toSec: g.toSec },
			]).filter((g) => g.toSec > g.fromSec);
		}
		open.push(...left);
	}
	const gaps: FootageGap[] = [];
	for (const g of open.sort((a, b) => a.fromSec - b.fromSec)) {
		const last = gaps[gaps.length - 1];
		if (last && g.fromSec <= last.toSec + EDGE_SEC) last.toSec = Math.max(last.toSec, g.toSec);
		else gaps.push({ ...g });
	}
	return gaps.map((g) => ({ fromSec: roundMs(g.fromSec), toSec: roundMs(g.toSec) })).filter((g) => g.toSec - g.fromSec >= MIN_GAP_SEC);
}

/**
 * Rewrite a ShotStack edit's `start`/`length` in place from each clip's
 * `openreelTiming` policy, so a template authored against `//` gutters renders
 * as a concrete 0→T composition.
 *
 * An edit with no markers at all is untouched, so this is safe to call
 * unconditionally before every render; unless a clip in it is measured and
 * shorter than its place, with nothing after it: then the edit ends with that
 * clip (`endWithFootage`).
 */
export function resolveEditTiming(
	edit: EditLike,
	opts: ResolveEditTimingOptions = {},
): ResolveEditTimingResult {
	const tracks = edit.timeline?.tracks ?? [];
	const inputs: TimedClipInput[] = [];
	const refs: EditClip[] = [];

	tracks.forEach((track, trackIndex) => {
		const clips = track?.clips ?? [];
		clips.forEach((clip, clipIndex) => {
			if (!clip || typeof clip !== "object") return;
			const timing = readClipTiming(clip);
			const id = timedClipId(clip, trackIndex, clipIndex);
			const asset = clip.asset as Record<string, unknown> | undefined;
			const src = typeof asset?.src === "string" ? asset.src : "";
			const measured =
				opts.sourceDurations?.[id] ??
				(src ? opts.durationForSrc?.(src) : undefined);
			const input = {
				id,
				trackKey: String(trackIndex),
				start: Number(clip.start) || 0,
				length: Number(clip.length) || 0,
				timing,
				sourceDuration: measured,
				backdrop: isBackgroundClip(clip),
			};
			inputs.push(input);
			refs.push({ clip, trackIndex, input });
		});
	});

	const timedClipCount = inputs.filter(
		(c) => !isDefaultClipTiming(normalizeClipTiming(c.timing)),
	).length;

	const resolved: ResolvedTiming =
		timedClipCount > 0 && !opts.laidOut
			? resolveClipTimings(inputs, opts.runs)
			: {
					duration: inputs.reduce((max, c) => Math.max(max, c.start + c.length), 0),
					clips: Object.fromEntries(inputs.map((c) => [c.id, { start: c.start, length: c.length }])),
					bands: [],
					indeterminate: false,
				};

	let end: number | null = null;
	let footageGaps: FootageGap[] = [];
	if (inputs.some((c) => runsOut(c, resolved.clips[c.id]?.length ?? 0))) {
		const beside = besideTheTracks(edit, refs);
		for (const c of inputs) if (beside.uneven.has(c.id)) c.sourceDuration = undefined;
		end = endWithFootage(inputs, resolved.clips, opts.keepsLength ? Number.POSITIVE_INFINITY : beside.endSec);
		footageGaps = emptyPlaces(refs, resolved.clips);
	}
	if (timedClipCount === 0 && end === null) {
		return { duration: resolved.duration, indeterminate: false, bands: [], timedClipCount: 0, hidden: 0, footageGaps };
	}

	let hidden = 0;
	for (const { clip, trackIndex, input } of refs) {
		const hit = resolved.clips[input.id];
		if (!hit) continue;
		if (hit.length <= 0 && (Number(clip.length) || 0) > 0) {
			const clips = [...(tracks[trackIndex].clips ?? [])];
			const at = clips.indexOf(clip);
			clips.splice(at, 1);
			tracks[trackIndex].clips = clips;
			spliceClipMeta(edit, trackIndex, at, 1, 0);
			hidden++;
			continue;
		}
		clip.start = hit.start;
		clip.length = hit.length;
	}

	return {
		duration: end ?? resolved.duration,
		indeterminate: resolved.indeterminate,
		bands: resolved.bands,
		timedClipCount,
		hidden,
		footageGaps,
	};
}
