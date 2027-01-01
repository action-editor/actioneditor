/**
 * The render gate: is a finished video file what the timeline said it would be?
 *
 * Generate (packages/actioneditor-editor/editor/generate/use-generate-run.ts) probes
 * every export before it uploads it or adds it to the review queue, and
 * queue_qc_render (packages/actioneditor-editor/services/browser-qc.ts, and the box's
 * workers/ai-image-video/src/qc-job.mjs) runs the same checks before it loads any vision
 * model. A render that comes out black, silent or the wrong length fails here,
 * cheaply, instead of reaching the review queue as a good video and then a
 * 2.6 GB layout model that can only describe a black frame.
 *
 * The 2026-11-08 QA render this exists for: a 40.6 s clip idea came back as a
 * 13.07 s, 182 KB file, every frame black, audio RMS 0, while the run reported
 * ok and queued it. The footage slot of its composed template was never bound
 * (lib/bulk-generate/run-merge.ts ensureFootageSlot), so the timeline had a
 * video clip with no source.
 *
 * Pure: the probes that feed it (lib/render/probe.ts in a tab, ffmpeg on the
 * box) measure, this decides. A measurement that could not be taken is
 * `null` and never fails a check: a probe limitation reporting a false
 * failure is what the reframe black-guard had to be walked back from on
 * headless Salad.
 */

import type { FootageGap } from "@/lib/clip/timing";

/** Mean luma (0–255) below which a sampled frame counts as black. Same as reframe-clip.ts. */
export const BLACK_FRAME_MEAN_LUMA = 12;
/**
 * Brightest pixel (0–255, on the 64×64 sample) below which a frame shows
 * nothing at all. A text card on black has bright strokes; a frame with no
 * picture and no text does not.
 */
export const BLANK_FRAME_MAX_LUMA = 24;
/** Share of sampled frames that must be black for the render to fail. */
export const BLACK_RENDER_FRACTION = 0.75;
/** Peak sample magnitude (0–1) below which an audio track is silent: −60 dBFS. */
export const SILENT_PEAK = 0.001;

export interface FrameLuma {
	time: number;
	/** Mean Rec. 601 luma, 0–255. */
	mean: number;
	/** Brightest pixel's luma, 0–255. */
	max: number;
}

export interface AudioLevel {
	/** False when the file has no audio track at all. */
	hasTrack: boolean;
	/** Peak sample magnitude 0–1, null when the track could not be decoded. */
	peak: number | null;
	/** RMS over the decoded samples 0–1, null when the track could not be decoded. */
	rms: number | null;
}

export interface RenderProbe {
	/** The file's own duration, from its container. Null when unreadable. */
	durationSec: number | null;
	frames: FrameLuma[];
	/** Null when the audio could not be examined at all. */
	audio: AudioLevel | null;
}

export interface RenderExpectations {
	/** The timeline's duration when it was exported. */
	timelineSec?: number | null;
	/** The clip idea's span (end − start in the source). */
	clipSpanSec?: number | null;
	/**
	 * How long the timeline plays that footage, when the template trims it to a
	 * fixed slot on purpose. The span check holds the file to the shorter of the
	 * two, so a deliberate 8 s cut of a 40 s idea is not a failure.
	 */
	footageSec?: number | null;
	/** Footage (a clip) was meant to be on screen: black is judged on mean luma. */
	expectsFootage?: boolean;
	/** The render was meant to have sound (footage audio, narration, music). */
	expectsAudio?: boolean;
}

export type RenderGateCode = "black" | "silent" | "no_audio" | "too_short" | "length_mismatch";

export interface RenderGateIssue {
	code: RenderGateCode;
	message: string;
}

export interface RenderGateVerdict {
	pass: boolean;
	issues: RenderGateIssue[];
	/** The measured file duration, null when the probe could not read it. */
	durationSec: number | null;
	/** Share of sampled frames that were black, null when no frame was sampled. */
	blackFraction: number | null;
}

/** Mean and brightest luma of RGBA pixels (a canvas `getImageData` buffer). */
export function lumaStats(rgba: ArrayLike<number>): { mean: number; max: number } {
	let sum = 0;
	let max = 0;
	let n = 0;
	for (let i = 0; i + 2 < rgba.length; i += 4) {
		const y = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
		sum += y;
		if (y > max) max = y;
		n++;
	}
	return n === 0 ? { mean: 0, max: 0 } : { mean: sum / n, max };
}

/** Peak and RMS of float samples (−1…1). */
export function sampleLevels(samples: ArrayLike<number>): { peak: number; rms: number; count: number } {
	let peak = 0;
	let sq = 0;
	for (let i = 0; i < samples.length; i++) {
		const v = Math.abs(samples[i]);
		if (v > peak) peak = v;
		sq += v * v;
	}
	return { peak, rms: samples.length ? Math.sqrt(sq / samples.length) : 0, count: samples.length };
}

/** Fold per-chunk levels into one: the louder peak, the sample-weighted RMS. */
export function mergeLevels(
	a: { peak: number; rms: number; count: number },
	b: { peak: number; rms: number; count: number },
): { peak: number; rms: number; count: number } {
	const count = a.count + b.count;
	if (count === 0) return { peak: 0, rms: 0, count: 0 };
	return {
		peak: Math.max(a.peak, b.peak),
		rms: Math.sqrt((a.rms * a.rms * a.count + b.rms * b.rms * b.count) / count),
		count,
	};
}

/** Where the gate samples frames: eight points spread over the file, clear of the very edges. */
export function renderGateSampleTimes(durationSec: number, count = 8): number[] {
	const dur = Number(durationSec);
	if (!Number.isFinite(dur) || dur <= 0) return [0];
	const n = Math.max(1, Math.floor(count));
	const out: number[] = [];
	for (let i = 0; i < n; i++) {
		const t = ((i + 0.5) / n) * dur;
		out.push(Math.round(Math.min(Math.max(0, dur - 0.05), t) * 100) / 100);
	}
	return [...new Set(out)];
}

/** Seconds a duration may be off by: a second, or 5 % of a long one. */
export function durationTolerance(expectedSec: number): number {
	return Math.max(1, Math.abs(expectedSec) * 0.05);
}

function fmt(sec: number): string {
	return `${(Math.round(sec * 10) / 10).toFixed(1)} s`;
}

function positive(n: unknown): number | null {
	const v = Number(n);
	return Number.isFinite(v) && v > 0 ? v : null;
}

/** A frame shows nothing: dark on average when footage was due, nothing bright at all otherwise. */
export function frameIsBlack(frame: FrameLuma, expectsFootage: boolean): boolean {
	if (expectsFootage) return frame.mean < BLACK_FRAME_MEAN_LUMA;
	return frame.max < BLANK_FRAME_MAX_LUMA;
}

export function blackIssue(
	frames: FrameLuma[],
	expectsFootage: boolean,
): { issue: RenderGateIssue | null; fraction: number | null } {
	const known = frames.filter((f) => Number.isFinite(f.mean) && Number.isFinite(f.max));
	if (known.length === 0) return { issue: null, fraction: null };
	const black = known.filter((f) => frameIsBlack(f, expectsFootage)).length;
	const fraction = black / known.length;
	if (fraction < BLACK_RENDER_FRACTION) return { issue: null, fraction };
	const message =
		black === known.length
			? `render came out black for the whole video (${black} of ${known.length} sampled frames)`
			: `render is black for most of the video (${black} of ${known.length} sampled frames)`;
	return { issue: { code: "black", message }, fraction };
}

export function audioIssue(audio: AudioLevel | null, expectsAudio: boolean): RenderGateIssue | null {
	if (!expectsAudio || !audio) return null;
	if (!audio.hasTrack) return { code: "no_audio", message: "render has no sound (the file has no audio track)" };
	if (audio.peak != null && audio.peak < SILENT_PEAK) {
		return { code: "silent", message: "render has no sound (the audio track is silent)" };
	}
	return null;
}

export function durationIssues(durationSec: number | null, expected: RenderExpectations): RenderGateIssue[] {
	const file = positive(durationSec);
	if (file == null) return [];
	const issues: RenderGateIssue[] = [];
	const timeline = positive(expected.timelineSec);
	if (timeline != null && Math.abs(file - timeline) > durationTolerance(timeline)) {
		issues.push({
			code: "length_mismatch",
			message: `render is ${fmt(file)}, the timeline is ${fmt(timeline)}`,
		});
	}
	const span = positive(expected.clipSpanSec);
	if (span != null) {
		const slot = positive(expected.footageSec);
		const want = slot != null ? Math.min(span, slot) : span;
		if (file < want - durationTolerance(want)) {
			issues.push({
				code: "too_short",
				message: `render is ${fmt(file)}, expected ${fmt(want)}${want === span ? " (the clip's span)" : ""}`,
			});
		}
	}
	return issues;
}

/** The verdict on one finished render. */
export function renderGateVerdict(probe: RenderProbe, expected: RenderExpectations = {}): RenderGateVerdict {
	const issues: RenderGateIssue[] = [];
	const black = blackIssue(probe.frames ?? [], expected.expectsFootage === true);
	if (black.issue) issues.push(black.issue);
	const sound = audioIssue(probe.audio, expected.expectsAudio === true);
	if (sound) issues.push(sound);
	issues.push(...durationIssues(probe.durationSec, expected));
	return {
		pass: issues.length === 0,
		issues,
		durationSec: positive(probe.durationSec),
		blackFraction: black.fraction,
	};
}

/** One line for an error list: "render came out black …; render has no sound …". */
export function renderGateMessage(verdict: RenderGateVerdict): string {
	return verdict.issues.map((i) => i.message).join("; ");
}

/**
 * What QC should hold a queue item's file to, from what generate recorded on
 * it (`social_meta.render_check`, or the clip's `gen_start_sec`/`gen_end_sec`).
 */
export function qcExpectationsFromSocialMeta(meta: unknown): RenderExpectations {
	const m = meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
	const check = m.render_check && typeof m.render_check === "object" ? (m.render_check as Record<string, unknown>) : {};
	const start = Number(m.gen_start_sec);
	const end = Number(m.gen_end_sec);
	const span = Number.isFinite(start) && Number.isFinite(end) && end > start ? end - start : null;
	const fromClip = span != null || (m.source_ref != null && typeof m.source_ref === "object");
	return {
		timelineSec: positive(check.timelineSec),
		clipSpanSec: positive(check.clipSpanSec) ?? span,
		footageSec: positive(check.footageSec),
		expectsFootage: typeof check.expectsFootage === "boolean" ? check.expectsFootage : fromClip,
		expectsAudio: typeof check.expectsAudio === "boolean" ? check.expectsAudio : fromClip,
	};
}

/** Where a review item's video has no footage: generate recorded it (`social_meta.render_check.footageGaps`). */
export function footageGapsFromSocialMeta(meta: unknown): FootageGap[] {
	return readFootageGaps((meta as { render_check?: { footageGaps?: unknown } } | null | undefined)?.render_check?.footageGaps);
}

/** The stretches in a list from outside: the ones that are stretches, 20 at most. */
export function readFootageGaps(raw: unknown): FootageGap[] {
	if (!Array.isArray(raw)) return [];
	return raw.slice(0, 20).flatMap((g) => {
		const fromSec = Number(g?.fromSec);
		const toSec = Number(g?.toSec);
		return Number.isFinite(fromSec) && Number.isFinite(toSec) && toSec > fromSec ? [{ fromSec, toSec }] : [];
	});
}

/** A review item's stored text once its video was made again: what was said of the earlier one's footage goes. */
export function withoutFootageGaps(meta: Record<string, unknown>): Record<string, unknown> {
	const { footageGaps: _earlier, ...check } = (meta.render_check ?? {}) as Record<string, unknown>;
	return { ...meta, render_check: check };
}

/** The stretches as "3.0–6.0, 13.0–16.0"; `number` writes one in the reader's way. */
export function footageGapSpans(gaps: readonly FootageGap[], number: (sec: number) => string = (sec) => sec.toFixed(1)): string {
	return gaps.map((g) => `${number(g.fromSec)}–${number(g.toSec)}`).join(", ");
}

/** The same for an AI app, and for the error of a video that was not kept (`kept` false), with the way out. The cards say it in the reader's language (FootageGapNotice). */
export function footageGapWarning(gaps: readonly FootageGap[], kept = true): string {
	return [
		`No footage at ${footageGapSpans(gaps)} s: the clip is over before its place in the template is, and the video goes on.`,
		...(kept ? ["The picture there is empty or stands still: tell the user before this video is approved or posted."] : []),
		`To make each video as long as its clip, set the length of the template's footage clip to Source (Length & position in the editor; editor_set_project { op: "setTiming", clipId, length: "source" }), save the template and run again, or choose a longer clip.`,
	].join(" ");
}

/** The expectations a QC job carries in its args (set by the server from the queue row). */
export function qcExpectationsFromArgs(args: Record<string, unknown>): RenderExpectations {
	const raw = args.expect && typeof args.expect === "object" ? (args.expect as Record<string, unknown>) : {};
	return {
		timelineSec: positive(raw.timelineSec),
		clipSpanSec: positive(raw.clipSpanSec),
		footageSec: positive(raw.footageSec),
		expectsFootage: raw.expectsFootage === true,
		expectsAudio: raw.expectsAudio === true,
	};
}
