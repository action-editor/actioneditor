/**
 * Replay a finished Clore Comfy still or scene at a new size.
 *
 * The normal generate path is not involved: this clones the stored seed,
 * quality, prompt, and stills, and changes only the canvas.
 */

import { insertSegment, updateSegment } from "@/lib/ai-content/generations";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { McpToolError, type SupabaseService } from "@/lib/mcp/types";
import { LANDS_ON_CLIP_ARG } from "@/lib/mcp/workflow";
import { withoutWorkflowStamps } from "@/lib/mcp/workflow-args";

const SCENE_MAX_LONG = 832;
const SCENE_MAX_SHORT = 480;

const VIDEO_PRESETS: Record<string, { width: number; height: number }> = {
	"16:9": { width: 832, height: 480 },
	"9:16": { width: 480, height: 832 },
	"1:1": { width: 480, height: 480 },
};

const IMAGE_SHAPES: Record<string, { width: number; height: number }> = {
	portrait: { width: 768, height: 1344 },
	landscape: { width: 1344, height: 768 },
	square: { width: 1024, height: 1024 },
};

const QUALITY = new Set(["draft", "standard", "final", "fast", "full"]);

export type GenerationRecipe = {
	kind?: string;
	seed?: number;
	width?: number;
	height?: number;
	ratio?: string;
	shape?: string;
	steps?: number;
	cfg?: number;
	denoise?: number;
	scheduler?: string;
	quality?: string;
	fps?: number;
	durationSec?: number;
	workflow?: string;
	prompt?: string;
	image?: string;
	images?: string[];
	endImage?: string;
	bed?: string;
	replayOf?: string;
};

export type ReplayCanvas = {
	width?: number;
	height?: number;
	ratio?: string;
	shape?: string;
};

export type ReplaySource = {
	tool: "editor_generate_image" | "editor_compose_image" | "editor_animate_scene";
	args: Record<string, unknown>;
	recipe: GenerationRecipe;
	replayOf: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	return value as Record<string, unknown>;
}

function positiveInt(value: unknown): number | null {
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return null;
	return Math.floor(n);
}

export function recipeFromUnknown(value: unknown): GenerationRecipe | null {
	const row = asRecord(value);
	if (!row) return null;
	const nested = asRecord(row.generationRecipe);
	const source = nested ?? row;
	const seed = positiveInt(source.seed ?? row.seed);
	if (!seed) return null;
	const images = Array.isArray(source.images)
		? source.images.filter((u): u is string => typeof u === "string" && u.trim() !== "")
		: undefined;
	return {
		kind: typeof source.kind === "string" ? source.kind : undefined,
		seed,
		width: positiveInt(source.width) ?? undefined,
		height: positiveInt(source.height) ?? undefined,
		ratio: typeof source.ratio === "string" ? source.ratio : undefined,
		shape: typeof source.shape === "string" ? source.shape : undefined,
		steps: positiveInt(source.steps) ?? undefined,
		cfg: Number.isFinite(Number(source.cfg)) ? Number(source.cfg) : undefined,
		scheduler: typeof source.scheduler === "string" ? source.scheduler : undefined,
		quality: typeof source.quality === "string" ? source.quality : undefined,
		fps: positiveInt(source.fps) ?? undefined,
		durationSec: Number.isFinite(Number(source.durationSec))
			? Number(source.durationSec)
			: undefined,
		workflow: typeof source.workflow === "string" ? source.workflow : undefined,
		prompt: typeof source.prompt === "string" ? source.prompt : undefined,
		image: typeof source.image === "string" ? source.image : undefined,
		images,
		endImage: typeof source.endImage === "string" ? source.endImage : undefined,
		bed: typeof source.bed === "string" ? source.bed : undefined,
	};
}

function snap16(n: number): number {
	return Math.max(16, Math.floor(n / 16) * 16);
}

export function clampScenePixels(width: number, height: number): {
	width: number;
	height: number;
	clamped: boolean;
} {
	const w0 = Math.max(1, width);
	const h0 = Math.max(1, height);
	const scale = Math.min(
		SCENE_MAX_LONG / Math.max(w0, h0),
		SCENE_MAX_SHORT / Math.min(w0, h0),
		1,
	);
	const widthOut = snap16(w0 * scale);
	const heightOut = snap16(h0 * scale);
	return {
		width: widthOut,
		height: heightOut,
		clamped: widthOut !== w0 || heightOut !== h0,
	};
}

function videoTool(source: ReplaySource): boolean {
	return source.tool === "editor_animate_scene";
}

function resolveCanvas(source: ReplaySource, canvas: ReplayCanvas): {
	width: number;
	height: number;
	clamped: boolean;
	shape?: string;
} {
	if (videoTool(source)) {
		const ratio = String(canvas.ratio ?? "")
			.trim()
			.replace(/\s+/g, "")
			.replace("/", ":");
		const preset = VIDEO_PRESETS[ratio];
		if (preset) return { ...preset, clamped: false };
		const w = Number(canvas.width);
		const h = Number(canvas.height);
		if (Number.isFinite(w) && w >= 16 && Number.isFinite(h) && h >= 16) {
			return clampScenePixels(w, h);
		}
		throw new McpToolError(
			"Pass ratio (16:9, 9:16, or 1:1) or width and height for a video replay.",
			400,
		);
	}
	const shape = String(canvas.shape ?? "").trim().toLowerCase();
	const shaped = IMAGE_SHAPES[shape];
	if (shaped && canvas.width == null && canvas.height == null) {
		return { ...shaped, clamped: false, shape };
	}
	const w = Number(canvas.width);
	const h = Number(canvas.height);
	if (Number.isFinite(w) && w >= 16 && Number.isFinite(h) && h >= 16) {
		const width = snap16(w);
		const height = snap16(h);
		return {
			width,
			height,
			clamped: width !== w || height !== h,
			shape: width === height ? "square" : height > width ? "portrait" : "landscape",
		};
	}
	throw new McpToolError(
		"Pass shape (portrait, square, or landscape) or width and height for an image replay.",
		400,
	);
}

/**
 * Pinned job args. Steps, cfg, and scheduler are not copied — the worker
 * still derives those from quality and the box. Nor are a HighLevel workflow's
 * stamps: they were for that step's job, and a replay is the person's own.
 */
export function buildReplayArgs(
	source: ReplaySource,
	canvas: ReplayCanvas,
): { args: Record<string, unknown>; width: number; height: number; clamped: boolean } {
	const seed = positiveInt(source.recipe.seed);
	if (!seed) throw new McpToolError("This generation has no seed to replay.", 400);
	const size = resolveCanvas(source, canvas);
	const args: Record<string, unknown> = { ...withoutWorkflowStamps(source.args) };
	delete args.steps;
	delete args.cfg;
	delete args.scheduler;
	delete args.__aiContentSegmentId;
	delete args[LANDS_ON_CLIP_ARG];
	delete args.__deviceId;
	delete args.__sessionId;
	delete args.__wakeTemplateId;
	delete args.__instanceId;
	delete args.ratio;
	delete args.orientation;
	args.seed = seed;
	args.width = size.width;
	args.height = size.height;
	args.preferContainer = true;
	args.replayOf = source.replayOf;
	if (source.recipe.scheduler) args.__recordedScheduler = source.recipe.scheduler;
	const quality = source.recipe.quality?.trim().toLowerCase();
	if (quality && QUALITY.has(quality)) args.quality = quality;
	else delete args.quality;
	if (source.recipe.prompt) {
		if (videoTool(source)) args.motionPrompt = source.recipe.prompt;
		else args.prompt = source.recipe.prompt;
	}
	if (source.recipe.image) args.image = source.recipe.image;
	if (source.recipe.images?.length) args.images = source.recipe.images;
	if (source.recipe.endImage) args.endImage = source.recipe.endImage;
	if (source.recipe.bed) args.bed = source.recipe.bed;
	if (typeof args.backgroundImage === "string" && args.backgroundImage.trim()) {
		args.reframePlate = true;
	}
	if (videoTool(source)) {
		delete args.shape;
		delete args.provider;
	} else {
		args.provider = "comfy";
		args.count = 1;
		if (size.shape) args.shape = size.shape;
	}
	return { args, width: size.width, height: size.height, clamped: size.clamped };
}

function toolForRecipe(
	recipe: GenerationRecipe,
	fallbackTool: string | null,
): ReplaySource["tool"] {
	const kind = recipe.kind ?? "";
	if (kind === "txt2img") return "editor_generate_image";
	if (
		kind === "compose" ||
		recipe.workflow === "flux2_klein_edit" ||
		// Recipes saved before klein replaced Qwen still replay as compose.
		recipe.workflow === "qwen_image_edit" ||
		recipe.workflow === "qwen_image_21"
	) {
		return "editor_compose_image";
	}
	// "hunyuan15" is a recipe saved before HunyuanVideo was removed; its replay runs Wan.
	if (kind === "i2v" || kind === "t2v" || kind === "hunyuan15" || kind === "s2v") {
		return "editor_animate_scene";
	}
	if (fallbackTool === "editor_generate_image" || fallbackTool === "editor_compose_image") {
		return fallbackTool;
	}
	return "editor_animate_scene";
}

type Loaded = {
	source: ReplaySource;
	segment: Record<string, unknown> | null;
};

async function loadJob(
	supabase: SupabaseService,
	userId: string,
	jobId: string,
): Promise<{ args: Record<string, unknown>; result: Record<string, unknown>; tool: string } | null> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("id, user_id, tool, args, result")
		.eq("id", jobId)
		.maybeSingle();
	if (error) throw new McpToolError(error.message, 500);
	if (!data || data.user_id !== userId) return null;
	return {
		args: asRecord(data.args) ?? {},
		result: asRecord(data.result) ?? {},
		tool: typeof data.tool === "string" ? data.tool : "",
	};
}

async function loadBySegment(
	supabase: SupabaseService,
	userId: string,
	segmentId: string,
): Promise<Loaded | null> {
	const { data: segment, error } = await supabase
		.from("avatar_generation_segments")
		.select("*")
		.eq("id", segmentId)
		.maybeSingle();
	if (error) throw new McpToolError(error.message, 500);
	if (!segment) return null;
	const { data: generation, error: genErr } = await supabase
		.from("avatar_generations")
		.select("user_id, backend")
		.eq("id", segment.generation_id)
		.maybeSingle();
	if (genErr) throw new McpToolError(genErr.message, 500);
	if (!generation || generation.user_id !== userId) return null;
	const params = asRecord(segment.generation_params);
	const recipe =
		recipeFromUnknown(params) ??
		recipeFromUnknown({ seed: segment.seed, ...(params ?? {}) });
	if (!recipe?.seed) return null;
	if (!recipe.prompt && typeof segment.motion_prompt === "string") {
		recipe.prompt = segment.motion_prompt;
	}
	if (!recipe.image && typeof segment.start_frame_url === "string") {
		recipe.image = segment.start_frame_url;
	}
	if (!recipe.endImage && typeof segment.end_frame_url === "string" && segment.end_frame_url) {
		recipe.endImage = segment.end_frame_url;
	}
	if (!recipe.quality && typeof segment.quality === "string") recipe.quality = segment.quality;
	if (!recipe.kind) {
		recipe.kind = generation.backend === "t2v" ? "t2v" : "i2v";
	}
	let args: Record<string, unknown> = {};
	let tool = "editor_animate_scene";
	if (typeof segment.job_id === "string" && segment.job_id) {
		const job = await loadJob(supabase, userId, segment.job_id);
		if (job) {
			args = job.args;
			tool = job.tool || tool;
			const fromJob = recipeFromUnknown(job.result);
			if (fromJob?.scheduler && !recipe.scheduler) recipe.scheduler = fromJob.scheduler;
		}
	}
	if (!args.motionPrompt && recipe.prompt) args = { ...args, motionPrompt: recipe.prompt };
	if (!args.image && recipe.image) args = { ...args, image: recipe.image };
	if (typeof segment.script === "string" && segment.script && !args.script) {
		args = { ...args, script: segment.script };
	}
	if (segment.duration_sec && !args.durationSec) {
		args = { ...args, durationSec: segment.duration_sec };
	}
	if (generation.backend === "t2v" && !args.backend) args = { ...args, backend: "t2v" };
	return {
		segment,
		source: {
			tool: toolForRecipe(recipe, tool),
			args,
			recipe,
			replayOf: segmentId,
		},
	};
}

async function loadByJob(
	supabase: SupabaseService,
	userId: string,
	jobId: string,
): Promise<Loaded | null> {
	const job = await loadJob(supabase, userId, jobId);
	if (!job) return null;
	const recipe = recipeFromUnknown(job.result) ?? recipeFromUnknown(job.args);
	if (!recipe?.seed) return null;
	return {
		segment: null,
		source: {
			tool: toolForRecipe(recipe, job.tool),
			args: job.args,
			recipe,
			replayOf: jobId,
		},
	};
}

async function loadByMedia(
	supabase: SupabaseService,
	userId: string,
	mediaId: string | null,
	url: string | null,
): Promise<Loaded | null> {
	let query = supabase
		.from("library_items")
		.select("id, user_id, source_meta, url")
		.eq("user_id", userId);
	if (mediaId) query = query.eq("id", mediaId);
	else if (url) query = query.eq("url", url);
	else return null;
	const { data, error } = await query.maybeSingle();
	if (error) throw new McpToolError(error.message, 500);
	if (!data) return null;
	const meta = asRecord(data.source_meta);
	const recipe = recipeFromUnknown(meta);
	if (!recipe?.seed) return null;
	const args: Record<string, unknown> = {};
	if (recipe.prompt) args.prompt = recipe.prompt;
	if (recipe.image) args.image = recipe.image;
	if (recipe.images?.length) args.images = recipe.images;
	return {
		segment: null,
		source: {
			tool: toolForRecipe(recipe, typeof meta?.tool === "string" ? meta.tool : null),
			args,
			recipe,
			replayOf: data.id as string,
		},
	};
}

export async function loadReplaySource(
	supabase: SupabaseService,
	userId: string,
	ids: { jobId?: string | null; segmentId?: string | null; mediaId?: string | null; url?: string | null },
): Promise<Loaded | null> {
	if (ids.segmentId) return loadBySegment(supabase, userId, ids.segmentId);
	if (ids.jobId) return loadByJob(supabase, userId, ids.jobId);
	if (ids.mediaId || ids.url) return loadByMedia(supabase, userId, ids.mediaId ?? null, ids.url ?? null);
	return null;
}

async function insertReplaySegment(
	supabase: SupabaseService,
	segment: Record<string, unknown>,
	recipe: GenerationRecipe,
	size: { width: number; height: number },
): Promise<string> {
	const generationId = String(segment.generation_id);
	const sortOrder = Number(segment.sort_order) || 0;
	const { data: latest, error } = await supabase
		.from("avatar_generation_segments")
		.select("version")
		.eq("generation_id", generationId)
		.eq("sort_order", sortOrder)
		.order("version", { ascending: false })
		.limit(1);
	if (error) throw new McpToolError(error.message, 500);
	const version = (Number(latest?.[0]?.version) || 0) + 1;
	const created = await insertSegment(supabase, {
		generationId,
		sortOrder,
		version,
		motionPrompt: typeof segment.motion_prompt === "string" ? segment.motion_prompt : undefined,
		script: typeof segment.script === "string" ? segment.script : undefined,
		durationSec: Number(segment.duration_sec) || undefined,
		startFrameUrl: typeof segment.start_frame_url === "string" ? segment.start_frame_url : null,
		endFrameUrl: typeof segment.end_frame_url === "string" ? segment.end_frame_url : null,
		status: "running",
		lines: segment.lines,
		storylineSceneId:
			typeof segment.storyline_scene_id === "string" ? segment.storyline_scene_id : null,
		talkingStyle:
			segment.talking_style === "photo" || segment.talking_style === "stylized"
				? segment.talking_style
				: undefined,
	});
	const quality = recipe.quality?.trim().toLowerCase();
	await updateSegment(supabase, created.id as string, {
		seed: recipe.seed,
		...(quality && QUALITY.has(quality) ? { quality } : {}),
		generation_params: {
			...recipe,
			width: size.width,
			height: size.height,
			replayOf: segment.id,
		},
	});
	return created.id as string;
}

export async function replayComfyGeneration(opts: {
	supabase: SupabaseService;
	userId: string;
	jobId?: string | null;
	segmentId?: string | null;
	mediaId?: string | null;
	url?: string | null;
	width?: number;
	height?: number;
	ratio?: string;
	shape?: string;
}): Promise<Record<string, unknown>> {
	const picked = [opts.jobId, opts.segmentId, opts.mediaId, opts.url].filter(Boolean);
	if (picked.length !== 1) {
		throw new McpToolError("Pass one of jobId, segmentId, mediaId, or url.", 400);
	}
	const loaded = await loadReplaySource(opts.supabase, opts.userId, {
		jobId: opts.jobId,
		segmentId: opts.segmentId,
		mediaId: opts.mediaId,
		url: opts.url,
	});
	if (!loaded?.source?.recipe.seed) {
		throw new McpToolError(
			"That generation has no stored seed, so it cannot be replayed.",
			404,
		);
	}
	const built = buildReplayArgs(loaded.source, {
		width: opts.width,
		height: opts.height,
		ratio: opts.ratio,
		shape: opts.shape,
	});
	let segmentId: string | null = null;
	if (loaded.segment) {
		segmentId = await insertReplaySegment(
			opts.supabase,
			loaded.segment,
			loaded.source.recipe,
			built,
		);
		built.args.__aiContentSegmentId = segmentId;
	}
	let dispatched: unknown;
	try {
		dispatched = await dispatchBrowserJob({
			userId: opts.userId,
			tool: loaded.source.tool,
			args: built.args,
			handoff: true,
		});
	} catch (e) {
		if (segmentId) {
			await updateSegment(opts.supabase, segmentId, { status: "failed" }).catch(() => {});
		}
		throw e;
	}
	const handle = asRecord(dispatched);
	const jobId = typeof handle?.jobId === "string" ? handle.jobId : null;
	if (segmentId && jobId) {
		await updateSegment(opts.supabase, segmentId, { job_id: jobId });
	}
	const note = [
		"Same seed at a new size is a new sample, not a scaled copy of the original file.",
		built.clamped
			? `The request was clamped to ${built.width}×${built.height} (long side ≤ 832, short side ≤ 480).`
			: null,
		"Wan’s default scheduler adds noise on every step, and a talking mouth is not seeded, so the replay matches the take rather than the exact pixels.",
	]
		.filter(Boolean)
		.join(" ");
	return {
		status: typeof handle?.status === "string" ? handle.status : "running",
		...(jobId ? { jobId } : {}),
		...(segmentId ? { segmentId } : {}),
		replayOf: loaded.source.replayOf,
		tool: loaded.source.tool,
		seed: loaded.source.recipe.seed,
		width: built.width,
		height: built.height,
		clamped: built.clamped,
		note,
		...(handle?.nextStep ? { nextStep: handle.nextStep } : {}),
	};
}
