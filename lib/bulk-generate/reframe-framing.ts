/**
 * How one size of a clip's footage was framed, and why: the answer to "why is
 * this video the whole picture with bars?" that a run's result carries.
 *
 * Pure, so the rule that picks between following the subject and showing the
 * whole picture is in one place and can be tested (reframe-clip.ts calls it).
 */

import type { ReframeResult } from "@actioneditor/core/ai/auto-reframe-engine";
import type { ShotSummary } from "@actioneditor/core/ai/reframe-shots";

export type FramingLayout =
	/** The clip at its own shape: reframe is off, or no target sizes are set. */
	| "source"
	/** A window that follows the subject, cutting with the camera. */
	| "followed"
	/** The whole picture for the whole clip, on a filled background. */
	| "whole";

export type FramingReason =
	| "reframe-off"
	| "forced"
	| "analysis-failed"
	| "jitter"
	| "text-clipped";

export interface ReframeFraming {
	ratio: string;
	layout: FramingLayout;
	/** Why the whole picture shows, or why the clip kept its shape. Absent when the subject was followed. */
	reason?: FramingReason;
	/** The analysis error, when that is the reason. */
	detail?: string;
	shots?: ShotSummary;
	faceDetector?: string;
	faceShare?: number;
	jitterScore?: number;
	textClippedRatio?: number;
}

export function chooseFraming(opts: {
	ratio: string;
	reframeEnabled: boolean;
	forceZoomedOut: boolean;
	result: ReframeResult | null;
	jitterThreshold: number;
	textClippedLimit: number;
	analysisError?: string;
}): { useZoomedOut: boolean; framing: ReframeFraming } {
	const { ratio, result } = opts;
	if (ratio === "source" || !opts.reframeEnabled) {
		return { useZoomedOut: false, framing: { ratio, layout: "source", reason: "reframe-off" } };
	}
	const measured = result
		? {
				shots: result.shots,
				faceDetector: result.faceDetector,
				faceShare: result.faceShare,
				jitterScore: result.jitterScore,
				textClippedRatio: result.textClippedRatio,
			}
		: {};
	const whole = (reason: FramingReason, detail?: string) => ({
		useZoomedOut: true,
		framing: { ratio, layout: "whole" as const, reason, ...(detail ? { detail } : {}), ...measured },
	});
	if (opts.forceZoomedOut) return whole("forced");
	if (!result) return whole("analysis-failed", opts.analysisError);
	if (result.jittery && (result.jitterScore ?? 0) >= opts.jitterThreshold) return whole("jitter");
	if (result.textSource === "index" && (result.textClippedRatio ?? 0) >= opts.textClippedLimit) return whole("text-clipped");
	return { useZoomedOut: false, framing: { ratio, layout: "followed", ...measured } };
}

const pct = (n: number | undefined) => `${Math.round((n ?? 0) * 100)}%`;

/** One plain sentence for a run's result. */
export function describeFraming(f: ReframeFraming): string {
	if (f.layout === "source") return `${f.ratio}: kept the footage's own shape (reframe is off).`;
	const found =
		f.faceShare != null ? ` A face was found on ${pct(f.faceShare)} of the frames looked at (${f.faceDetector ?? "no face finder"}).` : "";
	if (f.layout === "whole") {
		const why =
			f.reason === "forced"
				? "the pipeline's Always show the whole picture setting is on"
				: f.reason === "analysis-failed"
					? `the footage could not be analysed${f.detail ? ` (${f.detail})` : ""}`
					: f.reason === "jitter"
						? `the window moved too much to watch (jitter ${(f.jitterScore ?? 0).toFixed(2)})`
						: `on-screen text would be cut off on ${pct(f.textClippedRatio)} of the clip`;
		return `${f.ratio}: shows the whole picture for the whole clip, because ${why}.${found}`;
	}
	const s = f.shots;
	if (!s) return `${f.ratio}: follows the subject.${found}`;
	const parts: string[] = [];
	if (s.face) parts.push(`${s.face} on one person`);
	if (s.people) parts.push(`${s.people} holding two people`);
	if (s.whole) parts.push(`${s.whole} showing the whole picture (two people who do not fit and no word on who is talking, people the face finder could not see, or a speaker who is only a thumbnail)`);
	if (s.center) parts.push(`${s.center} on the centre (nobody found)`);
	const talking = s.talking
		? ` ${s.talking} of them framed on whoever is talking, from the file's index.`
		: " The file has no who-is-talking data, so each shot was framed from the faces found.";
	const closer = s.closer
		? ` ${s.closer} moved in closer on someone far from the camera.`
		: "";
	return `${f.ratio}: ${s.shots} shot${s.shots === 1 ? "" : "s"}: ${parts.join(", ")}.${talking}${closer}${found}`;
}
