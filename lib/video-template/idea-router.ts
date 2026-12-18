/**
 * video-template/idea-router.ts — Generate N distinct "ideas" for one topic.
 *
 * Given the enabled modes (plain slides, SVG-rich, whiteboard, avatar, talking
 * object), produce up to `settings.ideaCount` variations and render each into
 * its own Review item. Source ingest + RAG run once; each idea re-themes,
 * re-plans, builds, exports, and finalizes via {@link buildOneIdea}. The whole
 * batch runs under a single generation lock so renders stay strictly serial.
 */

import { withGenerationLock } from "../editor/generation-queue";
import { resetRun } from "../render/export-strategy";
import {
	buildOneIdea,
	prepareSourceContent,
	type GenerateVideoTemplateOptions,
	type GenerateVideoTemplateResult,
} from "./generate-video-template";
import type { VideoTemplateSettings, VideoTemplateProgress } from "./types";

function dimsForRatio(ratio: string): { width: number; height: number } {
	switch (ratio) {
		case "1:1": return { width: 1080, height: 1080 };
		case "16:9": return { width: 1920, height: 1080 };
		case "4:5": return { width: 1080, height: 1350 };
		case "4:3": return { width: 1440, height: 1080 };
		case "21:9": return { width: 2520, height: 1080 };
		default: return { width: 1080, height: 1920 };
	}
}

export interface IdeaMix {
	label: string;
	settings: VideoTemplateSettings;
}

/**
 * Plan up to `n` idea variations from the base settings. Only modes the user
 * enabled are mixed in; the first idea always honors the base settings as-is so
 * batches are a superset of the single-idea behavior.
 */
export function planIdeaMixes(base: VideoTemplateSettings, n: number): IdeaMix[] {
	const count = Math.max(1, Math.min(8, Math.floor(n || 1)));
	const off = (s: Partial<VideoTemplateSettings>): VideoTemplateSettings => ({
		...base,
		svgGraphicsEnabled: false,
		whiteboardEnabled: false,
		avatarEnabled: false,
		talkingObjectEnabled: false,
		...s,
	});

	// Candidate flavors, gated on what the user enabled.
	const candidates: IdeaMix[] = [];
	candidates.push({ label: "Clean slides", settings: off({}) });
	if (base.svgGraphicsEnabled)
		candidates.push({ label: "SVG-rich", settings: off({ svgGraphicsEnabled: true }) });
	if (base.whiteboardEnabled)
		candidates.push({
			label: "Whiteboard",
			settings: off({ whiteboardEnabled: true, svgGraphicsEnabled: true }),
		});
	if (base.avatarEnabled)
		candidates.push({ label: "Avatar presenter", settings: off({ avatarEnabled: true }) });
	if (base.talkingObjectEnabled)
		candidates.push({ label: "Talking object", settings: off({ talkingObjectEnabled: true }) });

	// Always lead with the user's exact base settings as idea #1.
	const mixes: IdeaMix[] = [{ label: "Recommended", settings: { ...base } }];
	let i = 0;
	while (mixes.length < count && candidates.length > 0) {
		mixes.push(candidates[i % candidates.length]);
		i++;
		// Avoid infinite loop when candidates < needed: allow repeats but stop
		// once we've cycled enough to fill the quota.
		if (i > count * candidates.length) break;
	}
	return mixes.slice(0, count);
}

/**
 * Render N idea variations into separate Review items. Returns one result per
 * idea (failures included so the caller can surface partial success).
 */
export async function runIdeaBatch(
	opts: GenerateVideoTemplateOptions,
): Promise<GenerateVideoTemplateResult[]> {
	const { onProgress, settings } = opts;
	const topic = opts.topic.trim() || "Untitled Video";
	const mixes = planIdeaMixes(settings, settings.ideaCount ?? 1);
	// Feature C: when multiple Reframe target ratios are selected, emit each idea
	// in every ratio (layout-engine zones re-resolve per ratio's dimensions).
	const ratios =
		opts.reframeTargetRatios && opts.reframeTargetRatios.length > 0
			? opts.reframeTargetRatios
			: [settings.aspectRatio || "9:16"];
	const multiRatio = ratios.length > 1;

	// Build the full (idea × ratio) work list.
	const jobs: Array<{ mix: IdeaMix; ratio: string }> = [];
	for (const mix of mixes) for (const ratio of ratios) jobs.push({ mix, ratio });
	const N = jobs.length;

	resetRun();

	return withGenerationLock(
		async (): Promise<GenerateVideoTemplateResult[]> => {
			const { content, rag } = await prepareSourceContent(opts, topic, 2);
			const results: GenerateVideoTemplateResult[] = [];

			for (let idx = 0; idx < N; idx++) {
				const { mix, ratio } = jobs[idx];
				const { width, height } = dimsForRatio(ratio);
				const label = multiRatio ? `${mix.label} ${ratio}` : mix.label;
				const band = 100 / N;
				const lo = idx * band;
				// Map idea-local 0..100 into this idea's slice of the overall bar.
				const mapProgress = (info: VideoTemplateProgress): VideoTemplateProgress => ({
					...info,
					progress: Math.round(lo + (Math.max(0, Math.min(100, info.progress)) / 100) * band),
					message: `Idea ${idx + 1}/${N} (${label}): ${info.message}`,
				});

				onProgress(
					mapProgress({ phase: "planning", progress: 0, message: "Starting idea…" }),
				);

				const result = await buildOneIdea({
					opts,
					settings: mix.settings,
					topic,
					content,
					rag,
					aspectRatio: ratio,
					width,
					height,
					ideaLabel: label,
					mapProgress,
				});
				results.push(result);

				if (opts.signal?.aborted) break;
				// Reset export run state between ideas so each gets a clean pass.
				resetRun();
			}

			const okCount = results.filter((r) => r.ok).length;
			onProgress({
				phase: okCount > 0 ? "done" : "error",
				progress: 100,
				message: `Generated ${okCount}/${N} ideas`,
				error: okCount > 0 ? undefined : "All ideas failed",
			});
			return results;
		},
		{
			onWaiting: () =>
				onProgress({
					phase: "initializing",
					progress: 0,
					message: "Waiting for another generation to finish…",
				}),
		},
	);
}
