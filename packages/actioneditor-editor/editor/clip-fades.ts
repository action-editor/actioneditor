/**
 * Entry and exit animations on one clip, as keyframes: the one place that
 * writes them and the one place that reads them back.
 *
 * Three generators used to do this and disagreed. The Inspector wrote a fade as
 * `kf-entry-opacity-*` with the length and easing the user chose; the MCP's
 * editor_set_transition and template_author each carried a copy that wrote
 * `kf-entry-op-*` at a fixed min(0.8 s, half the clip), ignored the `duration`
 * the caller passed, and applied one preset to both ends. This module is what
 * all three call now, plus editor_add_media's fadeIn/fadeOut.
 *
 * Ids matter: everything recognises an entry or exit keyframe by its
 * `kf-entry-` / `kf-exit-` prefix (the Inspector's read-back, the timeline's
 * trim handles, the replace-on-apply filters). A fade is written with the
 * Inspector's ids; clips saved with the older `kf-entry-op-*` ids still read
 * back as fades, because only the prefix and the property are looked at.
 *
 * Pure: no store, no React. Times are seconds from the clip's own start.
 */

export interface FadeKeyframe {
	id: string;
	time: number;
	property: string;
	value: number;
	easing: string;
}

/** Anything with an id, a time and a property: a core Keyframe fits. */
interface KeyframeLike {
	id: string;
	time: number;
	property: string;
	value: unknown;
	easing?: string;
}

export const ENTRY_PREFIX = "kf-entry-";
export const EXIT_PREFIX = "kf-exit-";
export const DEFAULT_ENTRY_EASING = "ease-out";
export const DEFAULT_EXIT_EASING = "ease-in";
/** The length a preset takes when the caller names none. */
export const DEFAULT_TRANSITION_SECONDS = 0.8;

export const isEntryKeyframe = (kf: { id: string }) =>
	kf.id.startsWith(ENTRY_PREFIX);
export const isExitKeyframe = (kf: { id: string }) =>
	kf.id.startsWith(EXIT_PREFIX);

function finite(n: unknown, fallback: number): number {
	return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

/**
 * A picture fade can take at most half the clip, so a fade in and a fade out
 * never overlap (the Inspector's Duration input has the same ceiling).
 */
export function clampPictureFade(seconds: unknown, clipDuration: number): number {
	const max = Math.max(0, finite(clipDuration, 0) / 2);
	return Math.max(0, Math.min(max, finite(seconds, 0)));
}

/** A sound fade longer than the clip would never reach full level. */
export function clampSoundFade(seconds: unknown, clipDuration: number): number {
	return Math.max(
		0,
		Math.min(Math.max(0, finite(clipDuration, 0)), finite(seconds, 0)),
	);
}

/**
 * Opacity keyframes for a fade in and/or a fade out. The fade runs to and from
 * the clip's own opacity, not 1, so a half-transparent overlay stays so. A side
 * left out, or given 0, writes nothing. The fade out ends exactly on the clip's
 * last instant.
 */
export function fadeKeyframes(opts: {
	duration: number;
	opacity?: number;
	fadeIn?: number;
	fadeOut?: number;
	easingIn?: string;
	easingOut?: string;
}): FadeKeyframe[] {
	const duration = Math.max(0, finite(opts.duration, 0));
	const opacity = finite(opts.opacity, 1);
	const kfs: FadeKeyframe[] = [];
	const fadeIn = clampPictureFade(opts.fadeIn, duration);
	const fadeOut = clampPictureFade(opts.fadeOut, duration);
	if (fadeIn > 0) {
		const easing = opts.easingIn || DEFAULT_ENTRY_EASING;
		kfs.push(
			{ id: "kf-entry-opacity-0", time: 0, property: "opacity", value: 0, easing },
			{ id: "kf-entry-opacity-1", time: fadeIn, property: "opacity", value: opacity, easing },
		);
	}
	if (fadeOut > 0) {
		const easing = opts.easingOut || DEFAULT_EXIT_EASING;
		kfs.push(
			{ id: "kf-exit-opacity-0", time: duration - fadeOut, property: "opacity", value: opacity, easing },
			{ id: "kf-exit-opacity-1", time: duration, property: "opacity", value: 0, easing },
		);
	}
	return kfs;
}

/**
 * A clip's keyframes with its picture fades set. Only the side that is named is
 * replaced: `fadeIn` drops every entry keyframe and writes the fade (0 just
 * drops them), and leaves the exit side and every other keyframe as they were.
 */
export function withClipFades<K extends KeyframeLike>(
	existing: readonly K[] | undefined,
	opts: {
		duration: number;
		opacity?: number;
		fadeIn?: number;
		fadeOut?: number;
		easingIn?: string;
		easingOut?: string;
	},
): Array<K | FadeKeyframe> {
	const kept = (existing ?? []).filter(
		(kf) =>
			!(opts.fadeIn !== undefined && isEntryKeyframe(kf)) &&
			!(opts.fadeOut !== undefined && isExitKeyframe(kf)),
	);
	return [...kept, ...fadeKeyframes(opts)];
}

/** The picture fades a clip carries now, in seconds (0 when it has none). */
export function readClipFades(clip: {
	duration: number;
	keyframes?: readonly KeyframeLike[];
}): { fadeIn: number; fadeOut: number } {
	const opacity = (clip.keyframes ?? []).filter((k) => k.property === "opacity");
	const entry = opacity.filter(isEntryKeyframe);
	const exit = opacity.filter(isExitKeyframe);
	const fadeIn = entry.length ? Math.max(...entry.map((k) => k.time)) : 0;
	const fadeOut = exit.length
		? Math.max(0, clip.duration - Math.min(...exit.map((k) => k.time)))
		: 0;
	return { fadeIn, fadeOut };
}

// ── media presets (video / image clips, canvas pixels from the centre) ───────

export const MEDIA_TRANSITIONS: ReadonlySet<string> = new Set([
	"fade",
	"slide-left",
	"slide-right",
	"slide-up",
	"slide-down",
	"zoom-in",
	"zoom-out",
]);

/**
 * Entry and exit keyframes for a media clip. Each side takes its own preset and
 * its own length; a side with no preset writes nothing. A slide travels a whole
 * canvas dimension so the clip starts or ends fully off-screen. A length that is
 * not given is min(0.8 s, half the clip); one that is given is held to half the
 * clip.
 */
export function mediaTransitionKeyframes(opts: {
	entry?: string | null;
	exit?: string | null;
	/** Clip length (s). */
	duration: number;
	entryDuration?: number;
	exitDuration?: number;
	entryEasing?: string;
	exitEasing?: string;
	baseXpx: number;
	baseYpx: number;
	baseScale: number;
	opacity: number;
	width: number;
	height: number;
}): FadeKeyframe[] {
	const { duration, baseXpx, baseYpx, baseScale, opacity, width, height } = opts;
	const lengthOf = (asked: number | undefined) =>
		clampPictureFade(
			asked !== undefined && Number.isFinite(asked) && asked > 0
				? asked
				: DEFAULT_TRANSITION_SECONDS,
			duration,
		);
	const ox = width * 1.1;
	const oy = height * 1.1;
	const kfs: FadeKeyframe[] = [];
	const push = (
		id: string,
		time: number,
		property: string,
		value: number,
		easing: string,
	) => kfs.push({ id, time, property, value, easing });

	const entry = opts.entry && MEDIA_TRANSITIONS.has(opts.entry) ? opts.entry : null;
	if (entry) {
		const d = lengthOf(opts.entryDuration);
		const eo = opts.entryEasing || DEFAULT_ENTRY_EASING;
		if (entry === "fade") {
			kfs.push(...fadeKeyframes({ duration, opacity, fadeIn: d, easingIn: eo }));
		} else if (entry === "slide-left") {
			push("kf-entry-px-0", 0, "position.x", -ox, eo);
			push("kf-entry-px-1", d, "position.x", baseXpx, eo);
		} else if (entry === "slide-right") {
			push("kf-entry-px-0", 0, "position.x", ox, eo);
			push("kf-entry-px-1", d, "position.x", baseXpx, eo);
		} else if (entry === "slide-up") {
			push("kf-entry-py-0", 0, "position.y", -oy, eo);
			push("kf-entry-py-1", d, "position.y", baseYpx, eo);
		} else if (entry === "slide-down") {
			push("kf-entry-py-0", 0, "position.y", oy, eo);
			push("kf-entry-py-1", d, "position.y", baseYpx, eo);
		} else {
			const from = entry === "zoom-in" ? 0.3 : 1.8;
			push("kf-entry-sx-0", 0, "scale.x", from, eo);
			push("kf-entry-sy-0", 0, "scale.y", from, eo);
			push("kf-entry-sx-1", d, "scale.x", baseScale, eo);
			push("kf-entry-sy-1", d, "scale.y", baseScale, eo);
			kfs.push(...fadeKeyframes({ duration, opacity, fadeIn: d, easingIn: eo }));
		}
	}

	const exit = opts.exit && MEDIA_TRANSITIONS.has(opts.exit) ? opts.exit : null;
	if (exit) {
		const d = lengthOf(opts.exitDuration);
		const ei = opts.exitEasing || DEFAULT_EXIT_EASING;
		const t0 = Math.max(0, duration - d);
		if (exit === "fade") {
			kfs.push(...fadeKeyframes({ duration, opacity, fadeOut: d, easingOut: ei }));
		} else if (exit === "slide-left") {
			push("kf-exit-px-0", t0, "position.x", baseXpx, ei);
			push("kf-exit-px-1", duration, "position.x", -ox, ei);
		} else if (exit === "slide-right") {
			push("kf-exit-px-0", t0, "position.x", baseXpx, ei);
			push("kf-exit-px-1", duration, "position.x", ox, ei);
		} else if (exit === "slide-up") {
			push("kf-exit-py-0", t0, "position.y", baseYpx, ei);
			push("kf-exit-py-1", duration, "position.y", -oy, ei);
		} else if (exit === "slide-down") {
			push("kf-exit-py-0", t0, "position.y", baseYpx, ei);
			push("kf-exit-py-1", duration, "position.y", oy, ei);
		} else {
			const to = exit === "zoom-in" ? 1.8 : 0.3;
			push("kf-exit-sx-0", t0, "scale.x", baseScale, ei);
			push("kf-exit-sy-0", t0, "scale.y", baseScale, ei);
			push("kf-exit-sx-1", duration, "scale.x", to, ei);
			push("kf-exit-sy-1", duration, "scale.y", to, ei);
			kfs.push(...fadeKeyframes({ duration, opacity, fadeOut: d, easingOut: ei }));
		}
	}
	return kfs;
}

// ── reading a clip's entry / exit animation back (the Inspector's panel) ─────

export type TransitionPreset =
	| "none"
	| "fade"
	| "slide-left"
	| "slide-right"
	| "slide-up"
	| "slide-down"
	| "zoom-in"
	| "zoom-out"
	| "rotate"
	| "blur"
	| "iris-circle"
	| "iris-rectangle"
	| "iris-diamond"
	| "iris-star";

export interface DetectedTransition<E extends string = string> {
	preset: TransitionPreset;
	duration: number;
	easing: E;
}

/**
 * What entry and exit animation a clip's keyframes amount to, whoever wrote
 * them. Moved here from the Inspector so the generators above are tested
 * against the reader that shows their result to the user.
 */
export function detectCurrentTransitions<E extends string = string>(clip: {
	duration: number;
	transform: { position: { x: number; y: number } };
	keyframes?: readonly KeyframeLike[];
}): { entry: DetectedTransition<E>; exit: DetectedTransition<E> } {
	const entry: DetectedTransition<E> = {
		preset: "none",
		duration: 0.5,
		easing: DEFAULT_ENTRY_EASING as E,
	};
	const exit: DetectedTransition<E> = {
		preset: "none",
		duration: 0.5,
		easing: DEFAULT_EXIT_EASING as E,
	};

	const keyframes = clip.keyframes || [];
	const entryKfs = keyframes.filter(isEntryKeyframe);
	const exitKfs = keyframes.filter(isExitKeyframe);

	if (entryKfs.length > 0) {
		const opacityKf = entryKfs.find((kf) => kf.property === "opacity");
		const posXKf = entryKfs.find((kf) => kf.property === "position.x");
		const posYKf = entryKfs.find((kf) => kf.property === "position.y");
		const scaleKf = entryKfs.find((kf) => kf.property === "scale.x");
		const rotKf = entryKfs.find((kf) => kf.property === "rotation");
		const blurKf = entryKfs.find((kf) => kf.property === "blur");

		if (blurKf) entry.preset = "blur";
		else if (rotKf) entry.preset = "rotate";
		else if (scaleKf && Number(scaleKf.value) === 0) entry.preset = "iris-circle";
		else if (scaleKf && Number(scaleKf.value) < 1) entry.preset = "zoom-in";
		else if (scaleKf && Number(scaleKf.value) > 1) entry.preset = "zoom-out";
		else if (posXKf && Number(posXKf.value) < clip.transform.position.x)
			entry.preset = "slide-left";
		else if (posXKf && Number(posXKf.value) > clip.transform.position.x)
			entry.preset = "slide-right";
		else if (posYKf && Number(posYKf.value) < clip.transform.position.y)
			entry.preset = "slide-up";
		else if (posYKf && Number(posYKf.value) > clip.transform.position.y)
			entry.preset = "slide-down";
		else if (opacityKf) entry.preset = "fade";

		const maxTime = Math.max(...entryKfs.map((kf) => kf.time));
		if (maxTime > 0) entry.duration = maxTime;
		const firstKf = entryKfs[0];
		if (firstKf?.easing) entry.easing = firstKf.easing as E;
	}

	if (exitKfs.length > 0) {
		// The end keyframe is matched within a frame of the clip's end: a length
		// that came through a save, or a trim, need not be bit-identical.
		const atEnd = (kf: KeyframeLike) => Math.abs(kf.time - clip.duration) < 1e-3;
		const opacityKf = exitKfs.find((kf) => kf.property === "opacity" && atEnd(kf));
		const posXKf = exitKfs.find((kf) => kf.property === "position.x" && atEnd(kf));
		const posYKf = exitKfs.find((kf) => kf.property === "position.y" && atEnd(kf));
		const scaleKf = exitKfs.find((kf) => kf.property === "scale.x" && atEnd(kf));
		const rotKf = exitKfs.find((kf) => kf.property === "rotation" && atEnd(kf));
		const blurKf = exitKfs.find((kf) => kf.property === "blur" && atEnd(kf));

		if (blurKf) exit.preset = "blur";
		else if (rotKf) exit.preset = "rotate";
		else if (scaleKf && Number(scaleKf.value) === 0) exit.preset = "iris-circle";
		else if (scaleKf && Number(scaleKf.value) > 1) exit.preset = "zoom-in";
		else if (scaleKf && Number(scaleKf.value) < 1) exit.preset = "zoom-out";
		else if (posXKf && Number(posXKf.value) < clip.transform.position.x)
			exit.preset = "slide-left";
		else if (posXKf && Number(posXKf.value) > clip.transform.position.x)
			exit.preset = "slide-right";
		else if (posYKf && Number(posYKf.value) < clip.transform.position.y)
			exit.preset = "slide-up";
		else if (posYKf && Number(posYKf.value) > clip.transform.position.y)
			exit.preset = "slide-down";
		else if (opacityKf) exit.preset = "fade";

		const minTime = Math.min(
			...exitKfs.filter((kf) => kf.id.includes("-0")).map((kf) => kf.time),
		);
		if (minTime < clip.duration) exit.duration = clip.duration - minTime;
		const firstKf = exitKfs[0];
		if (firstKf?.easing) exit.easing = firstKf.easing as E;
	}

	return { entry, exit };
}
