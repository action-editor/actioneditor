/**
 * media_understand — Qwen3-VL 8B on stills or sampled video frames.
 */

import { isChildRelatedPrompt } from "@/lib/image/gen";
import { assertMediaAccess, MediaAccessError, normalizeMediaRef } from "@/lib/media/access";
import {
	PipelineAccessError,
	resolvePipelineQueueActor,
} from "@/lib/pipeline/access";
import { sourceSpansOf } from "@/lib/social/visual-block";
import {
	parseVisionMode,
	VISION_MAX_IMAGES,
	VISION_MODES,
	type VisionMode,
} from "@/lib/vision/understand";
import { classifyMediaLink, mediaLinkRejection } from "../classify-media-link";
import { dispatchBrowserJob } from "../relay";
import {
	type JsonSchemaNode,
	type McpToolContext,
	McpToolError,
	optString,
	RUNNING_JOB_SCHEMA,
	reqString,
	type ToolDef,
} from "../types";

function browserResult(resultSchema: JsonSchemaNode): JsonSchemaNode {
	return { type: "object", anyOf: [resultSchema, RUNNING_JOB_SCHEMA] };
}

function assertFetchableUrl(raw: string): string {
	const classification = classifyMediaLink(raw);
	if (!classification.ingestible) {
		throw new McpToolError(mediaLinkRejection(classification), 422);
	}
	return classification.fetchUrl;
}

function parseImageUrls(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter(
		(u): u is string => typeof u === "string" && u.trim() !== "",
	);
}

function parseTimes(raw: unknown): number[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const times = raw.filter(
		(t): t is number => typeof t === "number" && Number.isFinite(t) && t >= 0,
	);
	return times.length ? times.slice(0, VISION_MAX_IMAGES) : undefined;
}

const TIMELINE_MAX_TIMES = 120;

function parseTimelineTimes(raw: unknown): number[] {
	if (!Array.isArray(raw)) return [];
	const times: number[] = [];
	const seen = new Set<string>();
	for (const value of raw) {
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
			continue;
		const key = value.toFixed(3);
		if (seen.has(key)) continue;
		seen.add(key);
		times.push(value);
		if (times.length >= TIMELINE_MAX_TIMES) break;
	}
	times.sort((a, b) => a - b);
	return times;
}

/** "Every 5 seconds": a positive spacing for the timeline's stills, else nothing (the coarse grid). */
function parseEverySec(raw: unknown): number | undefined {
	const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN;
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseTimelineWindows(
	raw: unknown,
): Array<{ fromSec: number; toSec: number; everySec: number }> {
	if (!Array.isArray(raw)) return [];
	const windows: Array<{ fromSec: number; toSec: number; everySec: number }> =
		[];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as {
			fromSec?: unknown;
			toSec?: unknown;
			everySec?: unknown;
		};
		const fromSec = Number(row.fromSec);
		const toSec = Number(row.toSec);
		const everySec = Number(row.everySec);
		if (
			!Number.isFinite(fromSec) ||
			!Number.isFinite(toSec) ||
			!(toSec > fromSec)
		) {
			continue;
		}
		windows.push({
			fromSec,
			toSec,
			everySec: Number.isFinite(everySec) && everySec > 0 ? everySec : 5,
		});
		if (windows.length >= 8) break;
	}
	return windows;
}

/**
 * The library file a job's frames come from. The result routes save what the
 * job saw as that file's moments (lib/source/vision/moments.ts
 * momentsFromUnderstandResult), at t + tOffsetSec on the file's clock.
 */
interface UnderstandFile {
	provider: string;
	fileId: string;
	sourceId?: string;
	tOffsetSec?: number;
	/** The file's name, for a transcript row the scene lines create; read when given, not advertised. */
	name?: string;
}

function parseUnderstandFile(raw: unknown): UnderstandFile | null {
	if (raw == null) return null;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new McpToolError("file must be { provider, fileId, sourceId?, tOffsetSec? }", 400);
	}
	const f = raw as Record<string, unknown>;
	const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
	const provider = text(f.provider);
	const fileId = text(f.fileId);
	if (!provider || !fileId) throw new McpToolError("file needs provider and fileId", 400);
	const offset = typeof f.tOffsetSec === "number" && Number.isFinite(f.tOffsetSec) && f.tOffsetSec > 0 ? f.tOffsetSec : 0;
	return {
		provider,
		fileId,
		...(text(f.sourceId) ? { sourceId: text(f.sourceId) } : {}),
		...(offset > 0 ? { tOffsetSec: offset } : {}),
		...(text(f.name) ? { name: text(f.name).slice(0, 300) } : {}),
	};
}

/** Viewer access to the file, or the McpToolError a caller sees (404 when it cannot reach the file at all). */
async function assertFileAccess(ctx: McpToolContext, file: UnderstandFile): Promise<void> {
	try {
		await assertMediaAccess(
			ctx.supabase,
			ctx.userId,
			normalizeMediaRef({ provider: file.provider, sourceId: file.sourceId ?? "", fileId: file.fileId }),
			"viewer",
		);
	} catch (e) {
		if (e instanceof MediaAccessError) throw new McpToolError(e.message, e.status);
		throw e;
	}
}

/**
 * A clip cut from one library file (its source_spans name exactly one span)
 * gives that file, with the span's start as the offset, when the caller may
 * read it; anything else gives none.
 */
async function fileFromSpans(ctx: McpToolContext, spans: unknown): Promise<UnderstandFile | null> {
	const list = sourceSpansOf(spans);
	if (list.length !== 1) return null;
	const span = list[0];
	const file: UnderstandFile = {
		provider: span.provider,
		fileId: span.providerFileId,
		...(span.fromSec > 0 ? { tOffsetSec: span.fromSec } : {}),
	};
	try {
		await assertFileAccess(ctx, file);
		return file;
	} catch {
		return null;
	}
}

/** The queue item's rendered clip, and the library file it was cut from when it names one. */
async function resolveQueueVideo(
	ctx: McpToolContext,
	queueItemId: string,
): Promise<{ videoUrl: string; file: UnderstandFile | null }> {
	const { data: row } = await ctx.supabase
		.from("pipeline_queue")
		.select("*")
		.eq("id", queueItemId)
		.maybeSingle();
	if (!row) throw new McpToolError("Queue item not found", 404);
	if (row.user_id !== ctx.userId) {
		try {
			const actor = await resolvePipelineQueueActor(
				ctx.supabase,
				(row.pipeline_id as string) || null,
				ctx.userId,
				"viewer",
			);
			if (actor.effectiveUserId !== row.user_id) {
				throw new McpToolError("Queue item not found", 404);
			}
		} catch (e) {
			if (e instanceof PipelineAccessError) {
				throw new McpToolError(e.message, e.status);
			}
			throw e;
		}
	}
	const videoUrl = String(row.trimmed_video_url ?? "").trim();
	if (!videoUrl) {
		throw new McpToolError(
			"This clip has no rendered video yet (trimmed_video_url is empty). Wait for generate_run to finish, then retry.",
			409,
		);
	}
	return { videoUrl, file: await fileFromSpans(ctx, row.source_spans) };
}

export const mediaUnderstandTools: ToolDef[] = [
	{
		name: "media_understand",
		description:
			"Ask a vision model what is in stills or sampled video frames (describe, objects, OCR, a question, or compare pictures). Vision is optional for a talking reel: a failed describe must not block generate. Qwen3-VL box; every mode runs in a tab too. Exactly one source: images (1–4 http URLs), videoUrl + optional times, or queueItemId (trimmed_video_url). mode: describe (default) | objects | ocr | ask | compare; ask needs question, compare ≥2 images. Not a publish gate: queue_qc_render for the nudity check + layout, editor_compare_media for faces. Canvas stills: editor_render_preview / template_render_image first. Local/YouTube files: account_upload_link. Long-running: poll mcp_job_status. If the job sits, worker_status then worker_prefetch qwen3vl-8b. Returns { ok, mode, text, structured, frames[], visionReady }; with file (or a queue item cut from one file), what describe / ask / clipTimeline saw is also saved as that file's searchable moments.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				images: {
					type: "array",
					items: { type: "string" },
					minItems: 1,
					maxItems: VISION_MAX_IMAGES,
					description:
						"1–4 http(s) still URLs (compare: at least 2). Not with videoUrl or queueItemId.",
				},
				videoUrl: {
					type: "string",
					description:
						"http(s) MP4 URL. Not with images or queueItemId. Optional times; default opening / mid / CTA, cap 4 frames.",
				},
				queueItemId: {
					type: "string",
					description:
						"pipeline_queue row id. Resolves trimmed_video_url, then samples frames like videoUrl.",
				},
				mode: {
					type: "string",
					enum: [...VISION_MODES],
					default: "describe",
					description: "Labels only, no boxes.",
				},
				question: {
					type: "string",
					description:
						"Required for mode=ask. Optional extra instruction on other modes.",
				},
				times: {
					type: "array",
					items: { type: "number", minimum: 0 },
					description:
						"Optional timestamps in seconds for videoUrl / queueItemId. Cap 4 (120 with clipTimeline).",
				},
				clipTimeline: {
					type: "boolean",
					description:
						"Scene timeline: one caption per time (coarse grid when times is empty) plus scene cuts inside windows. Returns { durationSec, frames[{t,description}], sceneChanges[{t,score}] }.",
				},
				windows: {
					type: "array",
					items: { type: "object", properties: { fromSec: { type: "number" }, toSec: { type: "number" } }, required: ["fromSec", "toSec"] },
					description: "clipTimeline only: up to 8 spans to scan for cuts.",
				},
				everySec: {
					type: "number",
					description:
						"clipTimeline only: sample the video every this many seconds from 0 (a caption per sample, 120 at most) instead of times or the coarse grid.",
				},
				keepImages: { type: "boolean", default: true, description: "clipTimeline only: keep a still per caption (box only)." },
				file: {
					type: "object",
					description:
						"The library file these frames come from, so describe / ask / clipTimeline results are saved as searchable moments.",
					properties: {
						provider: { type: "string" },
						fileId: { type: "string" },
						sourceId: { type: "string", description: "HighLevel location id." },
						tOffsetSec: {
							type: "number",
							minimum: 0,
							default: 0,
							description: "Where 0 s of these frames sits in the file (a clip cut from it).",
						},
					},
					required: ["provider", "fileId"],
				},
				pipelineId: {
					type: "string",
					description:
						"Optional. Pass for a shared pipeline so the OWNER-scoped queue row resolves.",
				},
			},
			required: [],
		},
		outputSchema: browserResult({
			type: "object",
			properties: {
				ok: { type: "boolean" },
				mode: { type: "string" },
				text: { type: "string" },
				structured: { type: ["object", "null"], additionalProperties: true },
				frames: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				visionReady: { type: "boolean" },
				error: { type: "string" },
			},
			required: ["ok", "mode"],
			additionalProperties: true,
		}),
		async handler(args, ctx) {
			const images = parseImageUrls(args.images);
			const videoUrlArg = optString(args, "videoUrl");
			const queueItemId = optString(args, "queueItemId");
			const sources = [
				images.length > 0,
				Boolean(videoUrlArg),
				Boolean(queueItemId),
			].filter(Boolean).length;
			if (sources !== 1) {
				throw new McpToolError(
					"Pass exactly one of images, videoUrl, or queueItemId.",
					400,
				);
			}

			const mode: VisionMode = parseVisionMode(args.mode);
			const question = optString(args, "question");
			if (mode === "ask" && !question) {
				throw new McpToolError('mode "ask" requires question', 400);
			}
			if (question && isChildRelatedPrompt(question)) {
				throw new McpToolError(
					"That question is not allowed (child-related).",
					400,
				);
			}
			if (mode === "compare" && images.length < 2) {
				throw new McpToolError(
					'mode "compare" requires at least 2 images (not a single video).',
					400,
				);
			}
			// The library file the frames come from: what the job sees is saved as its moments.
			let file = parseUnderstandFile(args.file);
			if (file) await assertFileAccess(ctx, file);

			if (args.clipTimeline === true) {
				let videoUrl: string;
				if (videoUrlArg) videoUrl = assertFetchableUrl(videoUrlArg);
				else {
					const queued = await resolveQueueVideo(ctx, reqString(args, "queueItemId"));
					videoUrl = queued.videoUrl;
					file ??= queued.file;
				}
				const out = await dispatchBrowserJob({
					userId: ctx.userId,
					tool: "media_understand",
					args: {
						// Asked for by the agent: a Free account may spend a trial credit.
						__trial: true,
						mode: "describe",
						clipTimeline: true,
						videoUrl,
						times: parseTimelineTimes(args.times),
						everySec: parseEverySec(args.everySec),
						windows: parseTimelineWindows(args.windows),
						keepImages: args.keepImages !== false,
						pipelineId: optString(args, "pipelineId"),
						...(file ? { file } : {}),
					},
					idleTimeoutMs: 20 * 60_000,
					hardCapMs: 25 * 60_000,
					handoff: true,
				});
				if (
					out &&
					typeof out === "object" &&
					(out as { status?: unknown }).status === "running"
				) {
					return {
						...out,
						note: "Reading a scene timeline on the vision worker. Poll mcp_job_status with this jobId.",
					};
				}
				return out;
			}

			let imagesOut: string[] | undefined;
			let videoUrl: string | undefined;
			if (images.length > 0) {
				if (images.length > VISION_MAX_IMAGES) {
					throw new McpToolError(
						`images is capped at ${VISION_MAX_IMAGES}`,
						400,
					);
				}
				imagesOut = images.map(assertFetchableUrl);
			} else if (videoUrlArg) {
				videoUrl = assertFetchableUrl(videoUrlArg);
			} else {
				const queued = await resolveQueueVideo(ctx, reqString(args, "queueItemId"));
				videoUrl = queued.videoUrl;
				file ??= queued.file;
			}

			const times = parseTimes(args.times);
			const out = await dispatchBrowserJob({
				userId: ctx.userId,
				tool: "media_understand",
				args: {
					__trial: true,
					mode,
					question,
					images: imagesOut,
					videoUrl,
					times,
					pipelineId: optString(args, "pipelineId"),
					queueItemId,
					...(file ? { file } : {}),
				},
				idleTimeoutMs: 8 * 60_000,
				hardCapMs: 10 * 60_000,
				handoff: true,
			});
			if (
				out &&
				typeof out === "object" &&
				(out as { status?: unknown }).status === "running"
			) {
				return {
					...out,
					note: "Queued for Qwen vision on a cloud GPU box; when no vision box is up, it runs on the picture model in your own tab, or in the cloud editor's Chrome when no tab takes it. If it sits, call worker_status then worker_prefetch bundle qwen3vl-8b. Poll mcp_job_status with this jobId.",
				};
			}
			return out;
		},
	},
];
