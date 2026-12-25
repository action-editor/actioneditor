/**
 * queue_qc_render in this tab, or in the 9B editor's Chrome on a box
 * (lib/fleet/editor-vision-fallback.ts), when no vision box is up: the nudity check over a
 * 1 fps-ish grid of stills, the layout review by the small picture model on
 * opening / mid / end, and the beats with PP-OCR for brand text.
 * The sampling, the prompt, the rules and the result shape are the box's
 * (lib/render/qc.ts mirrors workers/ai-image-video/src/qc-job.mjs), so queue_approve
 * reads both the same way; `where: "browser"` says which answered. Stills
 * are not uploaded here (`imageUrl: null`), as with a tab describe.
 *
 * Before any model, the file itself (lib/render/gate.ts): black for most of
 * the video, silent when sound was due, or shorter than its clip fails the
 * check as an issue, and the 2.6 GB layout model is not loaded for it. A
 * black file skips the nudity check too, since there is nothing to look at. The
 * 2026-11-08 QA clip, black from end to end, took ~7 min to come back with
 * "text cutoff" and the black frame only in a note.
 *
 * With QC_QUICK_ARG set (the check queued by itself after a render, on a person's machine with no
 * graphics card) it stops there: the file and nudity, no picture model, and the verdict says `quick`.
 */

import {
	beatQuestion,
	beatSampleTimes,
	beatWindows,
	brandTextVerdict,
	LAYOUT_SCHEMA,
	LAYOUT_SYSTEM,
	layoutIssues,
	layoutNeedsOcr,
	layoutTimes,
	parseLayout,
	QC_QUICK_ARG,
	type QcBeatWindow,
	type QcLayout,
	type QcOcrRead,
	qcSampleTimes,
} from "@/lib/render/qc";
import type { NudenetVerdict } from "@/lib/vision/nudenet-policy";
import { qcExpectationsFromArgs, renderGateVerdict } from "@/lib/render/gate";
import { browserBuild, fetchMedia, frameToJpeg, type PictureAsk, tabRefusal, withPictureModel } from "./browser-understand";
import type { McpProgress } from "./mcp-relay-client";

interface QcFrameRow {
	time: number;
	imageUrl: null;
	nudity: NudenetVerdict & { skipped?: string | null };
	layout: QcLayout | null;
	/** What PP-OCR read on a reviewed still the layout model flagged for text. */
	ocrText?: string[];
}

interface BeatResult {
	id: string;
	label: string;
	startSec: number;
	endSec: number;
	onScreen: boolean | null;
	text: string | null;
	issues: string[];
}

function parseTimes(raw: unknown): number[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t >= 0);
}

/** The QC job in this tab. Same args as the box's (videoUrl, times, beats, brandTerms, question, strict). */
export async function qcRenderInTab(
	args: Record<string, unknown>,
	onProgress: McpProgress,
	/** The job's cancel: stops between frames and inside the picture model. */
	signal?: AbortSignal,
): Promise<unknown> {
	const videoUrl = typeof args.videoUrl === "string" && args.videoUrl.trim() ? args.videoUrl.trim() : typeof args.trimmed_video_url === "string" ? args.trimmed_video_url.trim() : "";
	if (!videoUrl) throw new Error("videoUrl is required");
	const queueItemId = typeof args.queueItemId === "string" ? args.queueItemId : null;
	const question = typeof args.question === "string" ? args.question.trim() : "";
	const brandTerms = Array.isArray(args.brandTerms) ? (args.brandTerms as unknown[]).map(String).filter(Boolean) : [];
	const level = args.strict === true ? "strict" : "default";
	const quick = args[QC_QUICK_ARG] === true;

	onProgress({ phase: "download", message: "Reading the video", progress: 5 });
	const { openVideo } = await import("./browser-vision-index/client");
	const { detectNudenetInTab } = await import("./browser-nudenet/client");
	const blob = await fetchMedia(videoUrl);
	const source = await openVideo(blob);
	try {
		// The cheap checks on the file, before any model is fetched.
		onProgress({ phase: "check", message: "Checking the file for black, silence and length", progress: 7 });
		const { probeRenderedVideo } = await import("@/lib/render/probe");
		const probe = await probeRenderedVideo(blob);
		const render = renderGateVerdict(
			{ ...probe, durationSec: probe.durationSec ?? (source.durationSec > 0 ? source.durationSec : null) },
			qcExpectationsFromArgs(args),
		);
		const renderBlack = render.issues.some((i) => i.code === "black");
		const durationSec = render.durationSec ?? source.durationSec;
		const beats = beatWindows(args.beats, durationSec);
		const requested = parseTimes(args.times);
		const times = requested.length
			? requested
			: [...new Set([...qcSampleTimes(durationSec), ...beatSampleTimes(beats, durationSec)].map((t) => Number(t.toFixed(2))))].sort((a, b) => a - b);
		const reviewTimes = layoutTimes(times, durationSec);

		const frames: QcFrameRow[] = [];
		const issues: string[] = render.issues.map((i) => i.message);
		let nsfw = false;
		let nudity = false;
		const jpegAt = new Map<string, ArrayBuffer>();
		const stillAt = async (t: number): Promise<ImageData> => source.frameAt(t);

		// A black file has nothing for the nudity check to look at.
		for (let i = 0; i < (renderBlack ? 0 : times.length); i++) {
			if (signal?.aborted) throw new Error("Stopped");
			const t = times[i];
			onProgress({ phase: "frames", message: `Checking still ${i + 1} of ${times.length}`, progress: 10 + Math.round((i / Math.max(1, times.length)) * 30) });
			const still = await stillAt(t);
			const bitmap = await createImageBitmap(still);
			let nude: QcFrameRow["nudity"];
			try {
				nude = await detectNudenetInTab(bitmap, { level });
			} finally {
				bitmap.close();
			}
			if (reviewTimes.includes(t)) jpegAt.set(t.toFixed(2), await frameToJpeg(still));
			if (nude.nsfw) nsfw = true;
			if (nude.kind === "nudity") {
				nudity = true;
				issues.push(`t=${t.toFixed(2)}: ${nude.issues.join(", ")}`);
			}
			frames.push({ time: t, imageUrl: null, nudity: nude, layout: null });
		}

		// The layout review needs the picture model; without room for it the
		// stills still passed the nudity gate, as on a box whose projector is
		// not down yet (visionReady false).
		// A file that failed the cheap checks has already failed: the picture
		// model adds nothing to a black or silent render, so it is not fetched.
		const vision = !quick && !nudity && render.pass && (await tabRefusal()) === null;
		let onScreenOk = true;
		const beatResults: BeatResult[] = [];
		const needsOcr = beats.some((b) => b.onScreenAny.length || (brandTerms.length && /\bbrand\b|say|shown|name|logo/i.test(b.label)));
		let ocrReady = false;
		const reviewed: Array<{ t: number; layout: QcLayout; row: QcFrameRow | undefined }> = [];
		const notes: string[] = [];
		if (vision) {
			await withPictureModel(
				onProgress,
				"layout QC",
				async (ask) => {
				const review = async (t: number, extra: string, prompt: string): Promise<QcLayout> => {
					const key = t.toFixed(2);
					const jpeg = jpegAt.get(key) ?? (await frameToJpeg(await stillAt(t)));
					jpegAt.set(key, jpeg);
					const request: PictureAsk = { system: LAYOUT_SYSTEM, prompt: `${prompt}${extra}`, images: [jpeg], schema: LAYOUT_SCHEMA, maxTokens: 320 };
					return parseLayout(await ask(request));
				};
				onProgress({ phase: "understand", message: "Reviewing the layout", progress: 45 });
				for (const t of reviewTimes) {
					const extra = question ? ` Also: ${question} Include onScreen:boolean.` : "";
					const layout = await review(t, extra, `Frame at ${t.toFixed(2)}s of a rendered social clip. JSON only.`);
					const row = frames.find((f) => f.time === t) ?? frames[0]; // review times are entries of `times`
					if (row) row.layout = layout;
					reviewed.push({ t, layout, row });
				}
				for (const beat of beats) {
					const mid = (beat.startSec + beat.endSec) / 2;
					const at = `t=${beat.startSec.toFixed(1)}–${beat.endSec.toFixed(1)} (${beat.label})`;
					const result: BeatResult = { id: beat.id, label: beat.label, startSec: beat.startSec, endSec: beat.endSec, onScreen: null, text: null, issues: [] };
					const beatAsk = beatQuestion(beat);
					if (beatAsk) {
						onProgress({ phase: "understand", message: `Checking the "${beat.label}" beat`, progress: 60 });
						const layout = await review(mid, ` Also: ${beatAsk}`, `Frame at ${mid.toFixed(2)}s, inside the "${beat.label}" beat of a campaign clip. JSON only.`);
						result.onScreen = layout.onScreen ?? null;
						if (layout.onScreen === false) {
							result.issues.push(`${at}: ${beat.visualAny.length ? `${beat.visualAny.join(" or ")} not seen` : "required text not on screen"}`);
						}
					}
					beatResults.push(result);
				}
			},
				signal,
			);
		} else {
			for (const beat of beats) {
				beatResults.push({ id: beat.id, label: beat.label, startSec: beat.startSec, endSec: beat.endSec, onScreen: null, text: null, issues: [] });
			}
		}

		// A text flag from the layout model is checked against PP-OCR once the
		// picture model is released: a cutoff needs a line at the frame edge,
		// a safe-area flag a line in the UI bands. OCR that cannot load leaves
		// the model's named text as the evidence.
		for (const { t, layout, row } of reviewed) {
			let ocr: QcOcrRead | null = null;
			if (layoutNeedsOcr(layout)) {
				try {
					if (signal?.aborted) throw new Error("Stopped");
					const { readStillText } = await import("./browser-vision-index/client");
					const still = await stillAt(t);
					const lines = await readStillText(still);
					ocr = { lines, width: still.width, height: still.height };
					if (row) row.ocrText = lines.map((l) => l.text);
				} catch (e) {
					if (signal?.aborted) throw e;
					ocr = null;
				}
			}
			const found = layoutIssues(layout, t, question, ocr);
			if (found.onScreenMissing) onScreenOk = false;
			issues.push(...found.issues);
			notes.push(...found.notes);
		}

		// Brand text: PP-OCR reads the beat's stills, so "FOLDHOME on screen by
		// 8 s, spelled right" is a text match with a timestamp.
		if (!nudity && render.pass && needsOcr) {
			const { readStillText } = await import("./browser-vision-index/client");
			onProgress({ phase: "understand", message: "Reading on-screen text", progress: 75 });
			ocrReady = true;
			for (const beat of beats) {
				const result = beatResults.find((r) => r.id === beat.id);
				if (!result) continue;
				const wanted = beat.onScreenAny;
				if (!(wanted.length || (brandTerms.length && /\bbrand\b|say|shown|name|logo/i.test(beat.label)))) continue;
				const at = `t=${beat.startSec.toFixed(1)}–${beat.endSec.toFixed(1)} (${beat.label})`;
				const mid = (beat.startSec + beat.endSec) / 2;
				const sampleAt = [beat.startSec + 0.1, mid, beat.endSec - 0.1].filter((t) => t >= 0 && t <= durationSec);
				let verdict: ReturnType<typeof brandTextVerdict> = { status: "missing", lines: [] };
				for (const t of sampleAt) {
					if (signal?.aborted) throw new Error("Stopped");
					const lines = await readStillText(await stillAt(t));
					verdict = brandTextVerdict(lines, wanted, wanted.length ? [] : brandTerms);
					if (verdict.status === "found") break;
				}
				result.text = verdict.status;
				if (verdict.status === "missing") {
					result.issues.push(`${at}: "${(wanted[0] ?? brandTerms[0]) ?? ""}" not on screen before ${beat.endSec.toFixed(1)}s`);
					onScreenOk = false;
				} else if (verdict.status === "misspelled") {
					result.issues.push(`${at}: "${verdict.term}" read as "${verdict.read}" — misspelled`);
					onScreenOk = false;
				}
			}
		}
		for (const r of beatResults) issues.push(...r.issues);

		const pass = !nudity && issues.length === 0;
		return {
			ok: true,
			...(queueItemId ? { queueItemId } : {}),
			durationSec,
			frames,
			...(beats.length ? { beats: beatResults } : {}),
			verdict: {
				pass,
				nsfw,
				kind: nudity ? "nudity" : null,
				issues,
				// Findings that do not fail the check: a cropped face, a text flag OCR did not bear out.
				...(notes.length ? { notes } : {}),
				visionReady: vision,
				...(quick ? { quick: true } : {}),
				nudenetReady: true,
				onScreenOk,
				...(beats.length ? { beatsChecked: beatResults.length, ocrReady } : {}),
				render: {
					pass: render.pass,
					issues: render.issues,
					durationSec: render.durationSec,
					blackFraction: render.blackFraction,
					hasAudioTrack: probe.audio ? probe.audio.hasTrack : null,
					audioPeak: probe.audio?.peak ?? null,
					...(render.pass ? {} : { skipped: renderBlack ? "nudenet, layout" : "layout" }),
				},
			},
			where: "browser",
			build: browserBuild(),
		};
	} finally {
		source.dispose();
	}
}

/** Pure: the beats a QC in the tab will check, for a caller sizing the work. */
export function qcBeatsFor(args: Record<string, unknown>, durationSec: number): QcBeatWindow[] {
	return beatWindows(args.beats, durationSec);
}
