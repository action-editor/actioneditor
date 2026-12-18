import {
	assertScriptWordCap,
	countScriptWords,
	maxScriptWords,
	SCRIPT_WORDS_PER_SEC,
	WAN_MOTION_SEC,
} from "../avatar/script-words";

export type SceneBackend = "auto" | "wan" | "t2v";

/** Motion cap for one hop. Longer speech is trimmed to the clip; we never loop picture. */
export function motionMaxSec(backend?: string | null): number {
	return WAN_MOTION_SEC;
}

export function clampClipDuration(
	sec: unknown,
	backend?: string | null,
): number {
	const max = motionMaxSec(backend);
	const v = Number(sec);
	if (!Number.isFinite(v)) return max;
	return Math.min(max, Math.max(1, Math.round(v * 10) / 10));
}

export function estimateSpeechSec(script: string | null | undefined): number {
	const words = countScriptWords(script);
	if (words <= 0) return 0;
	return Math.round((words / SCRIPT_WORDS_PER_SEC) * 10) / 10;
}

/**
 * Storyboard hop length. A line fills the clip (Wan 1–5s). No line: use the
 * motion duration so empty scenes can pad before/after a talking hop.
 */
export function clipDurationForLine(
	script: string | null | undefined,
	fallbackSec?: unknown,
	backend?: string | null,
): number {
	const speech = estimateSpeechSec(script);
	if (speech > 0) return clampClipDuration(speech, backend);
	return clampClipDuration(fallbackSec, backend);
}

/** Quiet seconds before the line. Leaves room for the estimated line. */
export function clampSpeechStart(
	clipSec: number,
	startSec: unknown,
	script?: string | null,
): number {
	const clip = Math.max(1, Number(clipSec) || 1);
	const need = Math.min(clip, Math.max(0.25, estimateSpeechSec(script)));
	const maxStart = Math.max(0, Math.round((clip - need) * 10) / 10);
	const start = Number(startSec);
	if (!Number.isFinite(start) || start <= 0) return 0;
	return Math.min(Math.round(start * 10) / 10, maxStart);
}

export function speechWindowSec(clipSec: number, speechStartSec: number): number {
	return Math.max(0.25, clipSec - speechStartSec);
}

export function describeSpeechPlacement(opts: {
	clipSec: number;
	speechStartSec: number;
	script?: string | null;
}): string {
	const speech = estimateSpeechSec(opts.script);
	if (speech <= 0) {
		return `${opts.clipSec}s motion, no line`;
	}
	const after = Math.max(
		0,
		Math.round((opts.clipSec - opts.speechStartSec - speech) * 10) / 10,
	);
	return `${opts.speechStartSec}s quiet → ~${speech}s line → ${after}s quiet`;
}

export function assertScriptFitsPlacement(opts: {
	script?: string | null;
	clipSec: number;
	speechStartSec: number;
}): void {
	if (!opts.script?.trim()) return;
	assertScriptWordCap(opts.script, speechWindowSec(opts.clipSec, opts.speechStartSec));
}

export function placementWordCap(clipSec: number, speechStartSec: number): number {
	return maxScriptWords(speechWindowSec(clipSec, speechStartSec));
}
