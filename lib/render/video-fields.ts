/**
 * rendered-video-fields.ts — what a video render reports about the file it made.
 *
 * template_render_video and editor_export_video reported the size they asked
 * for: a "4k" render of a four-minute timeline came back `width: 3840,
 * height: 2160, quality: "4k"` with a 1920×1080 file, because the export
 * engine held it to its ceiling (export-size.ts) and told no one. These fields
 * come from the file, read back by lib/render/probe.ts, or from the engine's
 * account of what it encoded when the file cannot be read; and a file smaller
 * or slower than asked says so, and why.
 */

import {
	qualityIdForSize,
	videoReducedNotice,
} from "@/packages/actioneditor-core/src/export/export-size";
import type { FailedExportAttempt, FallbackExportResult } from "./export-strategy";

export type RenderedVideoSource = Pick<
	FallbackExportResult,
	| "effectiveWidth"
	| "effectiveHeight"
	| "effectiveFrameRate"
	| "requested"
	| "capped"
	| "capReasons"
	| "scale"
	| "attempts"
	| "videoDurationSec"
	| "written"
	| "audioEdit"
> &
	Partial<Pick<FallbackExportResult, "output" | "copyJoinSkipped">>;

export interface RenderedVideoFields {
	width: number;
	height: number;
	frameRate: number;
	/** The picture's length, seconds. */
	durationSec: number;
	/** The written short side as a quality id: 2160 is "4k", 1080 is "1080p", 1426 is "1426p". */
	quality: string;
	requestedQuality?: string;
	/** Where the numbers above were read: the file, or the encoder's account when the file could not be opened. */
	measuredFrom: "file" | "encoder";
	/** The encoder ceiling made the file smaller or slower than asked. */
	capped?: true;
	/** What was asked: the quality id, or WxH for explicit pixels. */
	cappedFrom?: string;
	cappedReason?: string;
	requestedWidth?: number;
	requestedHeight?: number;
	requestedFrameRate?: number;
	/** One sentence for a person when the file is not what was asked. */
	notice?: string;
	/** The file is smaller than asked: the larger size failed (see attempts), or the machine is too weak for it. */
	downgraded?: true;
	scale?: number;
	attempts?: FailedExportAttempt[];
	/**
	 * A fast export ran: how much of the picture was copied from the source
	 * files and how much was drawn and encoded, in seconds, and the joins
	 * between those stretches. The size, codec and frame rate are the footage's.
	 */
	fastExport?: {
		copiedSec: number;
		encodedSec: number;
		joins: number;
		/** Of encodedSec, the seconds taken from chunks an earlier export saved. */
		reusedSec?: number;
		/** Seconds of sound copied from the source rather than mixed again. */
		soundCopiedSec?: number;
	};
	/** A fast export was asked for and the normal export ran instead: why. */
	fastExportSkipped?: string;
	/** The file's length when its audio runs on past the picture. */
	fileDurationSec?: number;
	durationNote?: string;
}

/** Quality ids that name a pixel size, as opposed to "keep the canvas". */
function namesASize(quality: string | null | undefined): quality is string {
	return !!quality && quality !== "project" && quality !== "auto";
}

function round3(n: number): number {
	return Math.round(n * 1000) / 1000;
}

/**
 * The size, rate, length and quality a render tool returns, from the file
 * actually written, plus the cap, downgrade and audio-tail notes that apply.
 * `requestedQuality` is the quality id the size came from (null for explicit
 * width/height).
 */
export function renderedVideoFields(
	exported: RenderedVideoSource,
	opts: { requestedQuality?: string | null } = {},
): RenderedVideoFields {
	const written = exported.written;
	const fromFile = !!(written?.width && written.height);
	const width = fromFile && written?.width ? written.width : exported.effectiveWidth;
	const height = fromFile && written?.height ? written.height : exported.effectiveHeight;
	const frameRate = written?.frameRate ?? exported.effectiveFrameRate;
	const durationSec = round3(written?.durationSec ?? exported.videoDurationSec);
	const requestedQuality = opts.requestedQuality || undefined;
	const requested = exported.requested;

	const fields: RenderedVideoFields = {
		width,
		height,
		frameRate,
		durationSec,
		quality: qualityIdForSize(width, height),
		...(requestedQuality ? { requestedQuality } : {}),
		measuredFrom: fromFile ? "file" : "encoder",
	};

	const reasons = [...exported.capReasons];
	if (exported.capped) {
		fields.capped = true;
		fields.cappedFrom = namesASize(requestedQuality)
			? requestedQuality
			: `${requested.width}x${requested.height}`;
		fields.cappedReason = exported.capReasons.join("; ");
		fields.requestedWidth = requested.width;
		fields.requestedHeight = requested.height;
		fields.requestedFrameRate = requested.frameRate;
	}
	if (exported.scale < 1) {
		fields.downgraded = true;
		fields.scale = exported.scale;
		fields.attempts = exported.attempts;
		// Tried and failed (attempts), or never tried: a weak machine starts smaller (pickInitialStrategy).
		reasons.push("the larger size was too much for the machine, so it was stepped down");
	}
	const copied = exported.output?.copyJoin;
	if (copied) {
		fields.fastExport = {
			copiedSec: round3(copied.copiedSec),
			encodedSec: round3(copied.renderedSec),
			joins: copied.joins,
			...(copied.reusedSec ? { reusedSec: round3(copied.reusedSec) } : {}),
			...(copied.audio?.copiedSec ? { soundCopiedSec: round3(copied.audio.copiedSec) } : {}),
		};
		reasons.push("the fast export keeps the source video's size and frame rate");
	} else if (exported.copyJoinSkipped) {
		fields.fastExportSkipped = exported.copyJoinSkipped;
	}
	const notice = videoReducedNotice(requested, { width, height, frameRate }, reasons);
	if (notice) fields.notice = notice;

	// The audio's end. An MP4/MOV given an edit list ends with its picture
	// (mp4-audio-edit-list.ts); otherwise the file runs as long as its audio.
	const edit = exported.audioEdit;
	if (edit && "codec" in edit) {
		if (edit.delaySource === "unknown") {
			fields.durationNote =
				"This browser's AAC encoder delay could not be measured, so the audio may start about 0.05 s late.";
		}
	} else if (written?.fileDurationSec != null) {
		const tail = written.fileDurationSec - durationSec;
		if (tail > 0.001) {
			fields.fileDurationSec = round3(written.fileDurationSec);
			const why = edit && "skipped" in edit ? edit.skipped : "WebM has no edit list to end it";
			fields.durationNote = `The audio runs ${tail.toFixed(3)} s past the picture (${why}). Trim the audio to durationSec when joining parts.`;
		}
	}
	return fields;
}
