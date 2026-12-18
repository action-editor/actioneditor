/**
 * How long a ShotStack edit renders for, worked out from the edit itself.
 *
 * The production render route bills by the second on the operator's ShotStack
 * key, so the billable length must come from what ShotStack will actually
 * render, never from a number the caller declares. Pure: no router, no env.
 *
 * ShotStack's timing rules (https://shotstack.io/docs/guide/architecting-an-application/smart-clips/):
 *   - `start` is seconds from the start of the timeline, or "auto": right after
 *     the previous clip on the same track (0 for the first clip).
 *   - `length` is seconds, "end": the clip runs to the end of the timeline (the
 *     latest end of every other clip), or "auto": the asset's own length.
 *   - The video ends where the last clip ends. The soundtrack never extends it.
 *
 * "auto" length is the length of a source file (a video, an audio file) that
 * only ShotStack reads, so it cannot be known before the render: such edits are
 * refused here and the caller sets a number. Anything else that is not a
 * number (a merge-field placeholder, an alias) is refused for the same reason.
 * `output.range` is ignored, so an edit that renders only part of its timeline
 * is billed for the whole timeline (never less than it renders).
 */

/** Longest render the agent routes take, in seconds (1 hour). */
export const SHOTSTACK_MAX_RENDER_SECONDS = 3600;
/** Output resolutions the agent routes take (ShotStack's names). "4k" is refused. */
export const SHOTSTACK_ALLOWED_RESOLUTIONS = ["preview", "mobile", "sd", "hd", "1080"] as const;
/** Longest side of a custom `output.size`, in pixels (1080p either way round). */
export const SHOTSTACK_MAX_SIZE_SIDE = 1920;
/** Largest `output.size` area, in pixels (1920 × 1080). */
export const SHOTSTACK_MAX_SIZE_PIXELS = 1920 * 1080;
/** Highest `output.fps` taken. */
export const SHOTSTACK_MAX_FPS = 60;
/** Slack when comparing a declared duration with the computed one (float noise). */
const DECLARED_EPSILON_SECONDS = 0.001;

export type DurationResult = { ok: true; seconds: number } | { ok: false; problems: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Seconds of video the edit renders, or why that cannot be known before the
 * render. Rounded to the millisecond.
 */
export function renderDurationSeconds(edit: Record<string, unknown>): DurationResult {
	const problems: string[] = [];
	const timeline = isRecord(edit.timeline) ? edit.timeline : undefined;
	const tracks = Array.isArray(timeline?.tracks) ? (timeline.tracks as unknown[]) : [];

	let fixedEnd = 0;
	/** Starts of clips that run to the end: the timeline is at least that long. */
	let endClipStart = 0;
	let sawClip = false;
	let sawFixedLength = false;

	tracks.forEach((track, ti) => {
		const clips = isRecord(track) && Array.isArray(track.clips) ? (track.clips as unknown[]) : [];
		/** End of the previous clip on this track; null after a clip that runs to the end. */
		let previousEnd: number | null = 0;
		clips.forEach((clip, ci) => {
			const where = `edit.timeline.tracks[${ti}].clips[${ci}]`;
			if (!isRecord(clip)) {
				problems.push(`${where} must be an object`);
				previousEnd = null;
				return;
			}
			sawClip = true;
			let start: number | null = null;
			if (clip.start === "auto") {
				if (previousEnd === null) {
					problems.push(`${where}.start "auto" cannot follow a clip whose length is "end" or unknown`);
				} else {
					start = previousEnd;
				}
			} else if (isFiniteNonNegative(clip.start)) {
				start = clip.start;
			} else {
				problems.push(`${where}.start must be a number of seconds or "auto"`);
			}

			if (clip.length === "end") {
				if (start !== null) endClipStart = Math.max(endClipStart, start);
				previousEnd = null;
				return;
			}
			if (clip.length === "auto") {
				problems.push(
					`${where}.length "auto" depends on the source file and cannot be priced before the render: set a number of seconds`,
				);
				previousEnd = null;
				return;
			}
			if (typeof clip.length !== "number" || !Number.isFinite(clip.length) || clip.length <= 0) {
				problems.push(`${where}.length must be a positive number of seconds or "end"`);
				previousEnd = null;
				return;
			}
			sawFixedLength = true;
			if (start === null) {
				previousEnd = null;
				return;
			}
			const end = start + clip.length;
			previousEnd = end;
			fixedEnd = Math.max(fixedEnd, end);
		});
	});

	if (problems.length > 0) return { ok: false, problems };
	if (!sawClip) return { ok: false, problems: ["edit.timeline.tracks needs at least one clip"] };
	if (!sawFixedLength) {
		return {
			ok: false,
			problems: ['edit.timeline needs at least one clip with a numeric length (a length of "end" alone has no end)'],
		};
	}
	const seconds = Math.round(Math.max(fixedEnd, endClipStart) * 1000) / 1000;
	if (!(seconds > 0)) return { ok: false, problems: ["edit.timeline renders no video (its length is 0)"] };
	return { ok: true, seconds };
}

/** What in `edit.output` goes past the documented limits (resolution, size, fps). */
export function outputLimitProblems(edit: Record<string, unknown>): string[] {
	const output = isRecord(edit.output) ? edit.output : undefined;
	if (!output) return [];
	const problems: string[] = [];
	const allowed = SHOTSTACK_ALLOWED_RESOLUTIONS as readonly string[];
	for (const key of ["resolution", "scaleTo"] as const) {
		const value = output[key];
		if (value === undefined) continue;
		if (typeof value !== "string" || !allowed.includes(value.trim())) {
			problems.push(`edit.output.${key} must be one of ${allowed.join(", ")}`);
		}
	}
	if (output.size !== undefined) {
		const size = isRecord(output.size) ? output.size : undefined;
		const width = size?.width;
		const height = size?.height;
		if (
			typeof width !== "number" ||
			typeof height !== "number" ||
			!Number.isFinite(width) ||
			!Number.isFinite(height) ||
			width <= 0 ||
			height <= 0
		) {
			problems.push("edit.output.size needs a positive width and height");
		} else if (
			width > SHOTSTACK_MAX_SIZE_SIDE ||
			height > SHOTSTACK_MAX_SIZE_SIDE ||
			width * height > SHOTSTACK_MAX_SIZE_PIXELS
		) {
			problems.push(
				`edit.output.size is limited to ${SHOTSTACK_MAX_SIZE_SIDE}px a side and ${SHOTSTACK_MAX_SIZE_PIXELS} pixels (1080p)`,
			);
		}
	}
	if (output.fps !== undefined) {
		if (typeof output.fps !== "number" || !Number.isFinite(output.fps) || output.fps <= 0 || output.fps > SHOTSTACK_MAX_FPS) {
			problems.push(`edit.output.fps must be a number up to ${SHOTSTACK_MAX_FPS}`);
		}
	}
	return problems;
}

/**
 * Everything the agent routes refuse about an edit's length and output before
 * any payment: an unknowable or too-long duration, a declared duration shorter
 * than the real one, and output past the limits.
 */
export function renderLimitProblems(edit: Record<string, unknown>, declaredSeconds?: number): string[] {
	const problems = outputLimitProblems(edit);
	const duration = renderDurationSeconds(edit);
	if (!duration.ok) return [...problems, ...duration.problems];
	if (duration.seconds > SHOTSTACK_MAX_RENDER_SECONDS) {
		problems.push(
			`edit renders ${duration.seconds}s; the limit is ${SHOTSTACK_MAX_RENDER_SECONDS}s`,
		);
	}
	if (declaredSeconds !== undefined && declaredSeconds + DECLARED_EPSILON_SECONDS < duration.seconds) {
		problems.push(
			`duration_seconds (${declaredSeconds}) is shorter than the edit's timeline (${duration.seconds}s)`,
		);
	}
	return problems;
}

/** The billable seconds of an edit that passed `renderLimitProblems`. Throws otherwise. */
export function billableRenderSeconds(edit: Record<string, unknown>): number {
	const duration = renderDurationSeconds(edit);
	if (!duration.ok) throw new Error(duration.problems.join("; "));
	if (duration.seconds > SHOTSTACK_MAX_RENDER_SECONDS) {
		throw new Error(`edit renders ${duration.seconds}s; the limit is ${SHOTSTACK_MAX_RENDER_SECONDS}s`);
	}
	return duration.seconds;
}
