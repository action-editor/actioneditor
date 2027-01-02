/**
 * The media stage: AI pictures and AI shots a storyboard asks for, started by
 * code after the user accepts the card. One job per shot, tracked by slide
 * index, so a finished job lands on its slide and Build starts when the last
 * one is in. Which engine runs is the tool's own routing (Qwen-Image on a
 * Comfy box for stills, Wan on Clore for video); this file
 * only picks the tool, remembers the job, and reads the result.
 */

import { extractAssetNames, normalizeAssetName, planNamedAssets, singleAssetName } from "../template/components/named-assets";
import type { SlidePlanItem } from "../template/components/slide-plan";
import { backgroundJobsFromDetails, type DirectorBackgroundJob } from "./background-jobs";
import { runDirectorMcpTool } from "./run-mcp-tool";

export type ShotMediaStatus = "queued" | "generating" | "ready" | "failed";

export interface ShotMediaState {
	status: ShotMediaStatus;
	kind: "image" | "video";
	/** The tool that ran, and the engine it reported once known. */
	tool: string;
	engine?: string;
	jobId?: string;
	url?: string;
	error?: string;
}

/** What each slide's AI media is doing, by slide index. Module state, like the draft itself. */
const shotStates = new Map<number, ShotMediaState>();
/** Job id → slide index and media kind, so a finished job finds its slide. */
const shotJobs = new Map<string, { index: number; kind: "image" | "video" }>();
/** Build was asked for while shots were still generating. */
let buildWhenReady = false;
/**
 * Named assets already made this deck, normalized name → URL. "[Coin 1]" is
 * generated once, on the first slide that names it, and every later slide
 * that names it gets the same file (lib/template/components/named-assets.ts).
 */
const namedAssetUrls = new Map<string, string>();

export function rememberShotJob(jobId: string, index: number, kind: "image" | "video"): void {
	shotJobs.set(jobId, { index, kind });
}

/** Whether a slide of the open plan still waits for what this job makes. */
export const isShotJob = (jobId: string): boolean => shotJobs.has(jobId);

export function takeShotJob(jobId: string): { index: number; kind: "image" | "video" } | undefined {
	const shot = shotJobs.get(jobId);
	if (shot) shotJobs.delete(jobId);
	return shot;
}

export function shotMediaStates(): Record<number, ShotMediaState> {
	return Object.fromEntries(shotStates);
}

export function resetShotMedia(): void {
	shotStates.clear();
	shotJobs.clear();
	buildWhenReady = false;
	namedAssetUrls.clear();
}

/** Whether pictures or shots of the open plan are being made right now. */
export const shotsOnTheWay = (): boolean => [...shotStates.values()].some(({ status }) => status === "generating" || status === "queued");

/**
 * The plan is put away, and what is made for it goes with it: the next plan starts without. The function this returns
 * puts it back. Build is pressed anew then.
 */
export function putShotsAway(): () => void {
	const [states, jobs, assets] = [[...shotStates], [...shotJobs], [...namedAssetUrls]];
	resetShotMedia();
	return () => {
		resetShotMedia();
		for (const [index, state] of states) shotStates.set(index, state);
		for (const [jobId, shot] of jobs) shotJobs.set(jobId, shot);
		for (const [name, url] of assets) namedAssetUrls.set(name, url);
	};
}

export function setBuildWhenReady(value: boolean): void {
	buildWhenReady = value;
}

export function shouldBuildWhenReady(): boolean {
	return buildWhenReady;
}

/** Slides that want AI media and do not have it yet. */
export function aiShotsPending(slides: SlidePlanItem[]): Array<{ index: number; kind: "image" | "video"; slide: SlidePlanItem }> {
	const out: Array<{ index: number; kind: "image" | "video"; slide: SlidePlanItem }> = [];
	slides.forEach((slide, index) => {
		if (slide.videoFrom === "ai" && !slide.videoUrl) out.push({ index, kind: "video", slide });
		else if (slide.imageFrom === "ai" && !slide.mediaUrl && slide.format !== "ai_video") out.push({ index, kind: "image", slide });
	});
	return out;
}

/** Slides that need a file the user has to pick (not AI). */
export function filePending(slides: SlidePlanItem[]): Array<{ index: number; kind: "image" | "video" }> {
	const out: Array<{ index: number; kind: "image" | "video" }> = [];
	slides.forEach((slide, index) => {
		if (slide.videoFrom === "source" && !slide.videoUrl) out.push({ index, kind: "video" });
		else if (slide.imageFrom === "source" && !slide.mediaUrl) out.push({ index, kind: "image" });
	});
	return out;
}

/** The Wan size a storyboard shot is made in: the first slot's ratio. */
export function shotRatio(ratios: string[]): "9:16" | "16:9" | "1:1" {
	const first = ratios[0] ?? "9:16";
	if (first === "1:1" || first === "4:5") return "1:1";
	return first === "16:9" ? "16:9" : "9:16";
}

function shapeFor(slide: SlidePlanItem, ratios: string[]): "portrait" | "square" | "landscape" {
	if (slide.format === "text_and_image" || slide.format === "video_and_image") return "square";
	const first = ratios[0] ?? "9:16";
	if (first === "1:1" || first === "4:5") return "square";
	return first === "16:9" ? "landscape" : "portrait";
}

/** The prompt an AI shot renders from: its own, else its words. */
/**
 * The look every AI shot gets when the user names none, so one video's
 * pictures match each other: one lighting, one palette, no baked-in words.
 */
export const HOUSE_VISUAL_STYLE =
	"clean editorial photograph, soft natural light, shallow depth of field, one cohesive muted palette, no text, no watermark, no logo";

export function shotPrompt(slide: SlidePlanItem, kind: "image" | "video", visualStyle?: string): string {
	const own = kind === "video" ? slide.videoPrompt : slide.imagePrompt;
	const base = (own ?? "").trim() || [slide.title, ...slide.lines].filter(Boolean).join(". ");
	return styledPrompt(base, visualStyle);
}

/** A prompt with the deck's visual style on the end, once. */
export function styledPrompt(base: string, visualStyle?: string): string {
	const style = (visualStyle ?? "").trim() || HOUSE_VISUAL_STYLE;
	return base.toLowerCase().includes(style.toLowerCase()) ? base : `${base}. ${style}`;
}

/**
 * The one bracketed name a slide's picture is of, normalized; null when the
 * visual names none, or several (a composition is its own picture).
 */
export function namedAssetOf(slide: Pick<SlidePlanItem, "imagePrompt">): string | null {
	const name = singleAssetName(slide.imagePrompt);
	return name ? normalizeAssetName(name) || null : null;
}

function wantsAiImage(slide: SlidePlanItem): boolean {
	return slide.imageFrom === "ai" && slide.format !== "ai_video" && !(slide.videoFrom === "ai" && !slide.videoUrl);
}

export interface AssetShotPlan {
	/** Slide index → the one generation that makes its asset: the asset's prompt, cut out when it is a prop. */
	generate: Map<number, { name: string; prompt: string; removeBackground: boolean }>;
	/** Slide index → the slide whose picture it shares once that one lands. */
	waitFor: Map<number, number>;
	/** Slides filled now from an asset that already has a file. */
	reused: Array<{ index: number; url: string }>;
}

/**
 * Which of the wanted image shots make a named asset, which wait for one, and
 * which reuse one that exists. `known` is the deck's registry plus every slide
 * that already holds a picture for its name (a file the user picked counts).
 */
export function planAssetShots(
	slides: SlidePlanItem[],
	wanted: number[],
	registry: ReadonlyMap<string, string> = namedAssetUrls,
): AssetShotPlan {
	const known = new Map(registry);
	slides.forEach((slide) => {
		const key = namedAssetOf(slide);
		if (key && slide.mediaUrl && !known.has(key)) known.set(key, slide.mediaUrl);
	});
	const assets = planNamedAssets(slides.map((s) => ({ visual: s.imagePrompt, title: s.title })));
	const byKey = new Map(assets.map((a) => [normalizeAssetName(a.name), a] as const));
	const plan: AssetShotPlan = { generate: new Map(), waitFor: new Map(), reused: [] };
	const maker = new Map<string, number>();
	for (const index of [...wanted].sort((a, b) => a - b)) {
		const slide = slides[index];
		if (!slide || !wantsAiImage(slide)) continue;
		const key = namedAssetOf(slide);
		if (!key) continue;
		const url = known.get(key);
		if (url) {
			plan.reused.push({ index, url });
			continue;
		}
		const first = maker.get(key);
		if (first !== undefined) {
			plan.waitFor.set(index, first);
			continue;
		}
		const asset = byKey.get(key);
		maker.set(key, index);
		plan.generate.set(index, {
			name: asset?.name ?? extractAssetNames(slide.imagePrompt)[0] ?? key,
			prompt: asset?.prompt ?? (slide.imagePrompt ?? "").trim(),
			removeBackground: asset?.removeBackground ?? false,
		});
	}
	return plan;
}

/**
 * A picture landed on `index`: when the slide is of one named asset, remember
 * the file and put it on every other AI-image slide that names the same
 * asset. Returns the slides filled.
 */
export function recordNamedAsset(slides: SlidePlanItem[], index: number, url: string): number[] {
	const slide = slides[index];
	if (!slide || !url) return [];
	const key = namedAssetOf(slide);
	if (!key) return [];
	namedAssetUrls.set(key, url);
	const filled: number[] = [];
	slides.forEach((other, j) => {
		if (j === index || other.mediaUrl || !wantsAiImage(other)) return;
		if (namedAssetOf(other) !== key) return;
		other.mediaUrl = url;
		const previous = shotStates.get(j);
		shotStates.set(j, {
			status: "ready",
			kind: "image",
			tool: previous?.tool ?? "named-asset",
			url,
			engine: `the same picture as slide ${index + 1}`,
		});
		filled.push(j);
	});
	return filled;
}

export interface MediaStageResult {
	started: number;
	skipped: Array<{ index: number; reason: string }>;
	backgroundJobs: DirectorBackgroundJob[];
	details: string[];
	/** Slides filled from a named asset that already had a file: no job ran. */
	reused: number[];
	/** Slides whose named asset another slide is generating: they fill when it lands. */
	sharing: Array<{ index: number; withSlide: number }>;
}

/**
 * Start a job for every AI shot that has none. A shot with a running job is
 * left alone unless `indexes` names it (Regenerate).
 */
export async function startMediaStage(opts: {
	slides: SlidePlanItem[];
	ratios: string[];
	pipelineId?: string | null;
	visualStyle?: string;
	indexes?: number[];
	onStatus?: (text: string) => void;
}): Promise<MediaStageResult> {
	const wanted = aiShotsPending(opts.slides).filter(
		(shot) => !opts.indexes || opts.indexes.includes(shot.index),
	);
	const result: MediaStageResult = { started: 0, skipped: [], backgroundJobs: [], details: [], reused: [], sharing: [] };
	// Named assets: one generation per name, the rest of the slides share it.
	const assets = planAssetShots(
		opts.slides,
		wanted.filter((shot) => shot.kind === "image").map((shot) => shot.index),
	);
	for (const { index, url } of assets.reused) {
		const slide = opts.slides[index];
		if (!slide) continue;
		slide.mediaUrl = url;
		shotStates.set(index, { status: "ready", kind: "image", tool: "named-asset", url, engine: "the same picture" });
		result.reused.push(index);
	}
	for (const shot of wanted) {
		if (result.reused.includes(shot.index)) continue;
		const sharedWith = assets.waitFor.get(shot.index);
		if (sharedWith !== undefined) {
			shotStates.set(shot.index, {
				status: "queued",
				kind: "image",
				tool: "named-asset",
				engine: `the same picture as slide ${sharedWith + 1}`,
			});
			result.sharing.push({ index: shot.index, withSlide: sharedWith });
			continue;
		}
		const current = shotStates.get(shot.index);
		const regenerate = opts.indexes?.includes(shot.index) ?? false;
		if (current && (current.status === "queued" || current.status === "generating") && !regenerate) continue;
		const asset = shot.kind === "image" ? assets.generate.get(shot.index) : undefined;
		const prompt = asset ? styledPrompt(asset.prompt, opts.visualStyle) : shotPrompt(shot.slide, shot.kind, opts.visualStyle);
		if (!prompt) {
			result.skipped.push({ index: shot.index, reason: `Slide ${shot.index + 1} has no prompt.` });
			continue;
		}
		opts.onStatus?.(`Starting ${shot.kind === "image" ? "a picture" : "a shot"} for slide ${shot.index + 1}…`);
		let tool: string;
		let args: Record<string, unknown>;
		if (shot.kind === "image") {
			tool = "editor_generate_image";
			args = {
				prompt,
				count: 1,
				shape: shapeFor(shot.slide, opts.ratios),
				requireFace: false,
				// A prop or character is cut out so every slide shows the same thing on its own plate.
				...(asset?.removeBackground ? { removeBackground: true } : {}),
			};
		} else if (opts.pipelineId) {
			tool = "pipeline_generate_ai_content";
			args = {
				pipelineId: opts.pipelineId,
				motionPrompt: prompt,
				durationSec: 5,
				// The shot is made in the first slot's shape, so a 9:16 build gets a
				// tall shot instead of a 16:9 strip letterboxed in the middle.
				ratio: shotRatio(opts.ratios),

				...(shot.slide.spoken?.trim() ? { script: shot.slide.spoken.trim().split(/\s+/).slice(0, 12).join(" ") } : {}),
			};
		} else {
			result.skipped.push({ index: shot.index, reason: `Slide ${shot.index + 1}'s AI shot needs a pipeline (choose one up top).` });
			continue;
		}
		const run = await runDirectorMcpTool(tool, args);
		result.details.push(run.detail);
		if (!run.ok) {
			shotStates.set(shot.index, { status: "failed", kind: shot.kind, tool, error: run.summary });
			result.skipped.push({ index: shot.index, reason: run.summary });
			continue;
		}
		const jobs = backgroundJobsFromDetails([run.detail]);
		const url = /"url"\s*:\s*"(https?:\/\/[^"]+)"/.exec(run.detail)?.[1];
		if (jobs.length === 0 && url) {
			// Finished inline (a local engine with the model already warm).
			shotStates.set(shot.index, { status: "ready", kind: shot.kind, tool, url, engine: engineFromDetail(run.detail) });
			result.started += 1;
			if (shot.kind === "image") {
				shot.slide.mediaUrl = url;
				for (const j of recordNamedAsset(opts.slides, shot.index, url)) result.sharing.push({ index: j, withSlide: shot.index });
			}
			continue;
		}
		const job = jobs[0];
		if (!job) {
			shotStates.set(shot.index, { status: "failed", kind: shot.kind, tool, error: run.summary });
			result.skipped.push({ index: shot.index, reason: run.summary });
			continue;
		}
		rememberShotJob(job.jobId, shot.index, shot.kind);
		shotStates.set(shot.index, { status: "generating", kind: shot.kind, tool: job.tool || tool, jobId: job.jobId, engine: engineFromDetail(run.detail) });
		result.backgroundJobs.push({ jobId: job.jobId, tool: job.tool || tool });
		result.started += 1;
	}
	return result;
}

/** A readable engine name from a tool's note, when it says. */
export function engineFromDetail(detail: string): string | undefined {
	if (/comfy|qwen-?image/i.test(detail)) return "Qwen-Image on a box";
	if (/\bwan\b/i.test(detail)) return "Wan on a box";
	if (/geometric/i.test(detail)) return "parallax in your tab";
	return undefined;
}

/** Mark a slide's media done or failed, from the job note. */
export function finishShot(index: number, outcome: { url?: string; error?: string; detail?: string }): void {
	const current = shotStates.get(index);
	if (!current) return;
	if (outcome.error) {
		shotStates.set(index, { ...current, status: "failed", error: outcome.error });
		return;
	}
	shotStates.set(index, {
		...current,
		status: "ready",
		url: outcome.url,
		engine: engineFromDetail(outcome.detail ?? "") ?? current.engine,
	});
}

/** Forget a slide's media (Use a file instead, or the slide was removed). */
export function clearShot(index: number): void {
	shotStates.delete(index);
	for (const [jobId, shot] of shotJobs) if (shot.index === index) shotJobs.delete(jobId);
}

/** Slides moved or were removed on the card: keep states with their slides. */
export function remapShotStates(order: number[]): void {
	const next = new Map<number, ShotMediaState>();
	order.forEach((from, to) => {
		const state = shotStates.get(from);
		if (state) next.set(to, state);
	});
	shotStates.clear();
	for (const [k, v] of next) shotStates.set(k, v);
	for (const [jobId, shot] of shotJobs) {
		const to = order.indexOf(shot.index);
		if (to === -1) shotJobs.delete(jobId);
		else shotJobs.set(jobId, { ...shot, index: to });
	}
}

/** Storyline scenes for a storyboard whose shots are all AI talking scenes. */
export function storylineScenesFromSlides(slides: SlidePlanItem[]): Array<Record<string, unknown>> {
	return slides.map((slide, i) => {
		const script = (slide.spoken ?? [slide.title, ...slide.lines].filter(Boolean).join(". ")).trim();
		return {
			sortOrder: i,
			motionPrompt: shotPrompt(slide, "video"),
			durationSec: 5,
			...(script ? { script, lines: [{ script }] } : {}),
		};
	});
}

/** Every shot is an AI video (a talking storyline), none a slide. */
export function isTalkingStoryboard(slides: SlidePlanItem[]): boolean {
	return slides.length > 0 && slides.every((s) => s.videoFrom === "ai" || s.format === "ai_video");
}

/**
 * The card moved, edited, or removed slides: follow each slide's state by
 * object identity (an edited slide is a new object at the same index).
 */
export function remapShotStatesBySlides(prev: SlidePlanItem[], next: SlidePlanItem[]): void {
	if (prev.length === next.length && next.every((slide, i) => prev[i] === slide)) return;
	remapShotStates(
		next.map((slide, i) => {
			const j = prev.indexOf(slide);
			return j === -1 ? i : j;
		}),
	);
}
