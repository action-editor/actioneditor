/**
 * Source vision MCP tools — index, list, and read persisted matches.
 * Index is a CPU sidecar (not Comfy, not media_understand / Qwen).
 */

import { assertFileReachable, listReachableKeys } from "@/lib/media/search/reachable";
import { reachableKeyOf } from "@/lib/media/search/types";
import { type CaptionsOption, enqueueSourceVisionIndex } from "@/lib/source/vision/enqueue";
import { isEntityVisionProvider } from "@/lib/source/vision/entity-refs";
import {
	filesForAvatar,
	filesForObject,
	listCharactersForUser,
	listObjectsForUser,
	userIndexedSourceKeys,
} from "@/lib/source/vision/queries";
import { MIN_APPEARANCE_SCORE, MIN_FACE_SCORE } from "@/lib/source/vision/math";
import { countMoments, listMomentsStates, type MomentsStatus } from "@/lib/source/vision/moments";
import {
	chooseSegmentSearchModel,
	listSegmentIndexes,
	listSegmentModels,
	listSegmentStatuses,
	SEGMENT_LEGACY_MODEL,
} from "@/lib/source/vision/segments";
import { loadTextRegions } from "@/lib/source/vision/text-regions";
import { loadEntityTags, persistEntityTags, sanitizeEntityTags, type EntityKind } from "@/lib/source/vision/entity-tags";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import {
	type JsonSchemaNode,
	type McpToolContext,
	McpToolError,
	NEXT_STEP_SCHEMA,
	RUNNING_JOB_SCHEMA,
	optNumber,
	optString,
	reqString,
	type ToolDef,
} from "../types";

const CLIP_DOC = "action-editor://skills/clip-pipeline";

const MAX_TEXT_LINES = 500;

function runningOrResult(resultSchema: JsonSchemaNode): JsonSchemaNode {
	return { type: "object", anyOf: [resultSchema, RUNNING_JOB_SCHEMA] };
}

function parseFiles(raw: unknown): Array<{
	provider: string;
	fileId: string;
	sourceId?: string;
	url?: string;
	name?: string;
	contentType?: string;
}> {
	if (!Array.isArray(raw)) return [];
	const out: Array<{
		provider: string;
		fileId: string;
		sourceId?: string;
		url?: string;
		name?: string;
		contentType?: string;
	}> = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const o = item as Record<string, unknown>;
		const provider = typeof o.provider === "string" ? o.provider : "";
		const fileId = typeof o.fileId === "string" ? o.fileId : "";
		if (!provider || !fileId) continue;
		out.push({
			provider,
			fileId,
			sourceId: typeof o.sourceId === "string" && o.sourceId.trim() ? o.sourceId.trim() : undefined,
			url: typeof o.url === "string" ? o.url : undefined,
			name: typeof o.name === "string" ? o.name : undefined,
			contentType: typeof o.contentType === "string" ? o.contentType : undefined,
		});
	}
	return out;
}

/** Where one file's scene-caption pass stands, for source_vision_status; none when it cannot be read. */
async function momentsStatusOf(
	supabase: McpToolContext["supabase"],
	provider: string,
	fileId: string,
): Promise<{ status: MomentsStatus; model: string | null; count: number }> {
	try {
		const state = (await listMomentsStates(supabase, [{ provider, fileId }])).get(`${provider}::${fileId}`);
		return {
			status: state?.status ?? "none",
			model: state?.model ?? null,
			count: await countMoments(supabase, { provider, fileId }),
		};
	} catch {
		return { status: "none", model: null, count: 0 };
	}
}

/** captions as the enqueue takes it: off for false, again for "force", on otherwise. */
function captionsOption(raw: unknown): CaptionsOption {
	if (raw === false || raw === "false") return false;
	if (typeof raw === "string" && raw.trim().toLowerCase() === "force") return "force";
	return true;
}

/** HighLevel location id, for a file reached through it rather than a pipeline. */
const SOURCE_ID_PROP: JsonSchemaNode = {
	type: "string",
	description: "HighLevel location id (a file on none of your pipelines needs it).",
};

/** Files checked at once by source_index_vision; each check is several reads. */
const REACH_CHECKS_AT_ONCE = 4;

type FileRef = { provider: string; fileId: string; sourceId?: string };

/**
 * What the tools call out to. Each defaults to the real one; tests pass stubs.
 *
 * The index tables are keyed by (provider, file id) with no owner, so every
 * tool that names one file reads or writes it only after `assertFileReachable`
 * says the caller may read that file (404 otherwise, never 403).
 */
export interface SourceVisionToolDeps {
	/** Resolves when the caller may read the file; throws McpToolError 404 when not. */
	assertFileReachable?: (
		supabase: McpToolContext["supabase"],
		userId: string,
		ref: FileRef,
	) => Promise<unknown>;
	/** Every file the caller can reach, with its URL; fills in a file named without one. */
	listReachableKeys?: typeof listReachableKeys;
	/** The relay: source_search_vision's search and source_index_vision's jobs. */
	dispatch?: typeof dispatchBrowserJob;
}

function nextPoll(jobId: string) {
	return {
		workflow: "clip-pipeline" as const,
		step: 2,
		label: "Wait for visual index, then list objects / characters",
		tool: "mcp_job_status",
		args: { jobId },
		remaining: "source_list_objects → source_list_characters",
		workflowDoc: CLIP_DOC,
	};
}

export function createSourceVisionTools(deps: SourceVisionToolDeps = {}): ToolDef[] {
	const dispatch = deps.dispatch ?? dispatchBrowserJob;
	/** The caller may read this file, or McpToolError 404. */
	const assertReach = (ctx: McpToolContext, ref: FileRef) =>
		(deps.assertFileReachable ?? assertFileReachable)(ctx.supabase, ctx.userId, ref);
	/** provider, fileId and sourceId? from a one-file call, checked. */
	const reachableFile = async (args: Record<string, unknown>, ctx: McpToolContext): Promise<FileRef> => {
		const provider = reqString(args, "provider");
		const fileId = reqString(args, "fileId");
		const sourceId = optString(args, "sourceId");
		await assertReach(ctx, { provider, fileId, ...(sourceId ? { sourceId } : {}) });
		return { provider, fileId };
	};
	/** Every file of an index call, a few at a time; the first one out of reach is a 404 naming it. */
	const assertEachReachable = async (ctx: McpToolContext, files: FileRef[]): Promise<void> => {
		const seen = new Set<string>();
		const unique = files.filter((f) => {
			const key = `${f.provider}::${f.fileId}::${f.sourceId ?? ""}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
		for (let i = 0; i < unique.length; i += REACH_CHECKS_AT_ONCE) {
			await Promise.all(
				unique.slice(i, i + REACH_CHECKS_AT_ONCE).map(async (f) => {
					try {
						await assertReach(ctx, { provider: f.provider, fileId: f.fileId, ...(f.sourceId ? { sourceId: f.sourceId } : {}) });
					} catch (err) {
						if (err instanceof McpToolError && err.status === 404) {
							throw new McpToolError(`File not found: ${f.provider} ${f.fileId}`, 404);
						}
						throw err;
					}
				}),
			);
		}
	};

	/**
	 * A file named without a URL takes the one its selection or My Files row,
	 * read through the same reachable set search uses. A
	 * lookup that fails leaves the file as it was, and the result names it.
	 */
	const fillMissingUrls = async <F extends { provider: string; fileId: string; url?: string; name?: string; contentType?: string }>(
		ctx: McpToolContext,
		files: F[],
	): Promise<F[]> => {
		const without = files.filter((f) => !f.url?.trim());
		if (!without.length) return files;
		try {
			const reach = await (deps.listReachableKeys ?? listReachableKeys)(ctx.supabase, ctx.userId, {
				fileIds: [...new Set(without.map((f) => f.fileId))],
			});
			return files.map((f) => {
				if (f.url?.trim()) return f;
				const key = reach.keys.get(reachableKeyOf(f.provider, f.fileId));
				if (!key?.url) return f;
				return {
					...f,
					url: key.url,
					name: f.name || key.name,
					contentType: f.contentType || key.contentType || undefined,
				};
			});
		} catch (err) {
			console.warn("[source_index_vision] URL lookup failed", err);
			return files;
		}
	};

	return [
		{
			name: "source_index_vision",
			description:
				"Index videos on a vision box, or in a strong connected desktop tab. Faces, DINOv2, and YOLOS run as today, plus on-screen text (PP-OCRv4: what each line says and when it is up; read it back with source_list_text). The same call also queues sentence windows (CLIP, on a box or in the tab) and scene captions (a picture model's words for each keyframe, kept as searchable moments; its own job, momentsJobId) unless those rows are already done (or, for captions, skipped). Skip-if-done. Every file must be one you can open (a 404 names the first that is not). A file without url uses the one its selection or My Files row holds; noUrl lists any still left out. Poll mcp_job_status. Does not write clip in or out points.",
			runtime: "server",
			longRunning: true,
			inputSchema: {
				type: "object",
				properties: {
					pipelineId: { type: "string" },
					forceSegment: { type: "boolean" },
					reindex: {
						type: "boolean",
						description: "Run every pass again on finished files too. Adds to saved results.",
					},
					// A type union, not anyOf: validation coerces in place, and an
					// anyOf string branch turned true into "true". `pattern` binds
					// only the string.
					captions: {
						type: ["boolean", "string"],
						pattern: "^force$",
						default: true,
						description: 'Queue scene captions too. "force" captions files already captioned or skipped again; false skips the pass.',
					},
					files: {
						type: "array",
						items: {
							type: "object",
							properties: {
								provider: { type: "string" },
								fileId: { type: "string" },
								sourceId: SOURCE_ID_PROP,
								url: { type: "string" },
								name: { type: "string" },
								contentType: { type: "string" },
							},
							required: ["provider", "fileId"],
						},
					},
				},
				required: ["files"],
			},
			outputSchema: runningOrResult({
				type: "object",
				properties: {
					ok: { type: "boolean" },
					available: { type: "boolean" },
					status: { type: "string" },
					jobId: { type: "string" },
					reason: { type: "string" },
					error: { type: "string" },
					momentsError: { type: "string" },
					noUrl: {
						type: "array",
						items: {
							type: "object",
							properties: {
								provider: { type: "string" },
								fileId: { type: "string" },
								name: { type: "string" },
							},
							required: ["provider", "fileId"],
						},
					},
					nextStep: NEXT_STEP_SCHEMA,
				},
				required: ["ok"],
				additionalProperties: true,
			}),
			async handler(args, ctx) {
				const files = parseFiles(args.files);
				if (!files.length) throw new McpToolError("files is required", 400);
				// Nothing is marked or queued unless every file is the caller's to read.
				await assertEachReachable(ctx, files);
				const pipelineId = optString(args, "pipelineId");
				const out = await enqueueSourceVisionIndex({
					supabase: ctx.supabase,
					userId: ctx.userId,
					pipelineId,
					files: await fillMissingUrls(ctx, files),
					forceSegment: args.forceSegment === true,
					captions: captionsOption(args.captions),
					...(args.reindex === true ? { reindex: true } : {}),
					trial: true,
					dispatch,
				});
				if (out.jobId) {
					return {
						ok: true,
						status: "running",
						jobId: out.jobId,
						...(out.momentsJobId ? { momentsJobId: out.momentsJobId } : {}),
						...(out.momentsError ? { momentsError: out.momentsError } : {}),
						...(out.noUrl ? { noUrl: out.noUrl, reason: out.reason } : {}),
						available: out.available,
						nextStep: nextPoll(out.jobId),
					};
				}
				return {
					ok: out.status !== "failed" && (out.status !== "none" || out.available),
					...out,
					nextStep: {
						workflow: "clip-pipeline",
						step: 3,
						label: "Read object tags and character clusters",
						tool: "source_list_objects",
						args: pipelineId ? { pipelineId } : {},
						workflowDoc: CLIP_DOC,
					},
				};
			},
		},
		{
			name: "source_vision_status",
			description:
				"Whether one video's sentence index is none, running, done, or error. Does not start a job. Face and object status is separate and is not this value. moments: where its scene captions stand (status, model, count saved).",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					provider: { type: "string" },
					fileId: { type: "string" },
					sourceId: SOURCE_ID_PROP,
				},
				required: ["provider", "fileId"],
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					status: { type: "string" },
					provider: { type: "string" },
					fileId: { type: "string" },
					moments: {
						type: "object",
						properties: {
							status: { type: "string", enum: ["none", "running", "done", "failed", "skipped"] },
							model: { type: ["string", "null"] },
							count: { type: "integer" },
						},
						required: ["status", "model", "count"],
					},
				},
				required: ["ok", "status"],
			},
			async handler(args, ctx) {
				const { provider, fileId } = await reachableFile(args, ctx);
				const statuses = await listSegmentStatuses(ctx.supabase, [{ provider, fileId }]);
				return {
					ok: true,
					provider,
					fileId,
					status: statuses.get(`${provider}::${fileId}`) ?? "none",
					moments: await momentsStatusOf(ctx.supabase, provider, fileId),
				};
			},
		},
		{
			name: "source_list_text",
			description:
				"On-screen text in one indexed video: burned-in captions, titles, lower thirds, signs. Each line has what it says, when it is on screen (t0, t1 on the source clock), and where (box as 0..1 of the frame; null for a line the picture model read during the captions pass, which has a time but no box). From source_index_vision and source_index_moments, not the speech transcript (source_get_transcript). Optional fromSec / toSec window and query (case-insensitive substring). Empty with indexed false when the file has neither pass.",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					provider: { type: "string" },
					fileId: { type: "string" },
					sourceId: SOURCE_ID_PROP,
					fromSec: { type: "number" },
					toSec: { type: "number" },
					query: { type: "string" },
				},
				required: ["provider", "fileId"],
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					indexed: { type: "boolean" },
					lines: {
						type: "array",
						items: {
							type: "object",
							properties: {
								text: { type: "string" },
								t0: { type: "number" },
								t1: { type: "number" },
								box: { type: ["object", "null"], additionalProperties: true },
								confidence: { type: "number" },
							},
						},
					},
					truncated: { type: "boolean" },
				},
				required: ["ok", "indexed", "lines"],
			},
			async handler(args, ctx) {
				// The index is the file's, whoever made it: reach is the gate.
				const { provider, fileId } = await reachableFile(args, ctx);
				const out = await loadTextRegions(ctx.supabase, {
					userId: ctx.userId,
					provider,
					fileId,
					fromSec: optNumber(args, "fromSec"),
					toSec: optNumber(args, "toSec"),
					query: optString(args, "query"),
					includeUnboxed: true,
				});
				const round = (v: number) => Math.round(v * 1000) / 1000;
				const lines = out.regions
					.filter((r) => r.text)
					.map((r) => ({
						text: r.text as string,
						t0: round(r.tSec),
						t1: round(r.tEndSec ?? r.tSec),
						// A line the picture model read has a time but no box.
						box:
							r.source === "vlm" || !(r.frameWidth > 0 && r.frameHeight > 0)
								? null
								: {
										x: round(r.x / r.frameWidth),
										y: round(r.y / r.frameHeight),
										w: round(r.width / r.frameWidth),
										h: round(r.height / r.frameHeight),
									},
						confidence: round(r.textScore ?? r.score),
					}));
				return {
					ok: true,
					indexed: out.indexed,
					lines: lines.slice(0, MAX_TEXT_LINES),
					truncated: lines.length > MAX_TEXT_LINES,
				};
			},
		},
		{
			name: "source_list_entities",
			description:
				"Named people, logos, and products seen in one video, each with a time on the source clock (from source_tag_entities or a media_understand objects pass). Optional kind (person | logo | product), query (label substring), fromSec / toSec. Empty when nothing has been tagged. Not the COCO object tags (source_list_objects).",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					provider: { type: "string" },
					fileId: { type: "string" },
					sourceId: SOURCE_ID_PROP,
					kind: { type: "string", enum: ["person", "logo", "product"] },
					query: { type: "string" },
					fromSec: { type: "number" },
					toSec: { type: "number" },
				},
				required: ["provider", "fileId"],
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					tags: {
						type: "array",
						items: {
							type: "object",
							properties: {
								tSec: { type: "number" },
								kind: { type: "string" },
								label: { type: "string" },
								score: { type: "number" },
							},
						},
					},
				},
				required: ["ok", "tags"],
			},
			async handler(args, ctx) {
				const { provider, fileId } = await reachableFile(args, ctx);
				const kind = optString(args, "kind") as EntityKind | undefined;
				const tags = await loadEntityTags(ctx.supabase, {
					provider,
					fileId,
					...(kind ? { kind } : {}),
					query: optString(args, "query"),
					fromSec: optNumber(args, "fromSec"),
					toSec: optNumber(args, "toSec"),
				});
				return { ok: true, tags };
			},
		},
		{
			name: "source_tag_entities",
			description:
				"Record named people, logos, or products seen in a video, with the time each was seen: tags [{ tSec, kind: person | logo | product, label, score? }]. Typically the structured.people / logos / products of a media_understand objects result over the file's stills. replace true swaps the file's tags; false appends. Read back with source_list_entities.",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					provider: { type: "string" },
					fileId: { type: "string" },
					sourceId: SOURCE_ID_PROP,
					tags: {
						type: "array",
						items: {
							type: "object",
							properties: {
								tSec: { type: "number", minimum: 0 },
								kind: { type: "string", enum: ["person", "logo", "product"] },
								label: { type: "string" },
								score: { type: "number", minimum: 0, maximum: 1 },
							},
							required: ["tSec", "kind", "label"],
						},
					},
					replace: { type: "boolean", default: true },
				},
				required: ["provider", "fileId", "tags"],
			},
			outputSchema: {
				type: "object",
				properties: { ok: { type: "boolean" }, count: { type: "number" } },
				required: ["ok", "count"],
			},
			async handler(args, ctx) {
				// A write to a table keyed by file with no owner: only on a file the caller can read.
				const { provider, fileId } = await reachableFile(args, ctx);
				const tags = sanitizeEntityTags(args.tags);
				const count = await persistEntityTags(ctx.supabase, {
					provider,
					fileId,
					tags,
					replace: args.replace !== false,
				});
				return { ok: true, count };
			},
		},
		{
			name: "source_search_vision",
			description:
				"Search one video's stored sentence windows. Returns t0, t1, and score on the source clock. Optional fromSec and toSec limit hits to a clip range. If the sentence index is not done, status is none and hits are empty. Does not start an index and does not write clip start or end. Runs where the index was made: the vision box, or your tab (CLIP).",
			runtime: "server",
			longRunning: true,
			inputSchema: {
				type: "object",
				properties: {
					provider: { type: "string" },
					fileId: { type: "string" },
					sourceId: SOURCE_ID_PROP,
					query: { type: "string" },
					fromSec: { type: "number" },
					toSec: { type: "number" },
				},
				required: ["provider", "fileId", "query"],
			},
			outputSchema: runningOrResult({
				type: "object",
				properties: {
					ok: { type: "boolean" },
					status: { type: "string" },
					hits: { type: "array", items: { type: "object", additionalProperties: true } },
					jobId: { type: "string" },
				},
				required: ["ok"],
				additionalProperties: true,
			}),
			async handler(args, ctx) {
				const query = reqString(args, "query");
				const { provider, fileId } = await reachableFile(args, ctx);
				const [indexes, stored] = await Promise.all([
					listSegmentIndexes(ctx.supabase, [{ provider, fileId }]),
					listSegmentModels(ctx.supabase, provider, fileId),
				]);
				const index = indexes.get(`${provider}::${fileId}`);
				if (index?.status !== "done" && index?.status !== "running") {
					return { ok: true, status: "none", hits: [] };
				}
				// A done row without stored windows (older rows) counts as its model.
				const models = stored.length
					? stored
					: index.status === "done"
						? [index.model ?? SEGMENT_LEGACY_MODEL]
						: [];
				if (!models.length) return { ok: true, status: "none", hits: [] };
				// Sentence windows are CLIP. A file whose only windows are from the
				// retired model gets CLIP windows first.
				const choice = chooseSegmentSearchModel({ models });
				if (!choice) return { ok: true, status: "none", hits: [] };
				if (choice.reindex) {
					const out = await enqueueSourceVisionIndex({
						supabase: ctx.supabase,
						userId: ctx.userId,
						files: await fillMissingUrls(ctx, [{ provider, fileId }]),
						forceSegment: true,
						segmentModel: choice.model,
						captions: false,
						trial: true,
						dispatch,
					});
					if (!out.jobId) {
						return { ok: false, status: "error", hits: [], error: out.reason ?? out.error ?? "the CLIP re-index did not start" };
					}
					return {
						ok: true,
						status: "running",
						jobId: out.jobId,
						reindex: choice.model,
						reason: "This file's sentence windows are from a retired model; CLIP windows are being made first.",
						nextStep: {
							workflow: "clip-pipeline",
							step: 2,
							label: "Wait for the CLIP sentence windows, then call source_search_vision again",
							tool: "mcp_job_status",
							args: { jobId: out.jobId },
							workflowDoc: CLIP_DOC,
						},
					};
				}
				const fromSec = optNumber(args, "fromSec");
				const toSec = optNumber(args, "toSec");
				const outcome = await dispatch({
					userId: ctx.userId,
					tool: "source_search_vision",
					args: {
						provider,
						fileId,
						query,
						model: choice.model,
						...(fromSec != null ? { fromSec } : {}),
						...(toSec != null ? { toSec } : {}),
						preferContainer: true,
					},
					handoff: true,
					idleTimeoutMs: 3 * 60_000,
					hardCapMs: 4 * 60_000,
				});
				if (
					outcome &&
					typeof outcome === "object" &&
					(outcome as { status?: unknown }).status === "running" &&
					typeof (outcome as { jobId?: unknown }).jobId === "string"
				) {
					const jobId = (outcome as { jobId: string }).jobId;
					return {
						ok: true,
						status: "running",
						jobId,
						nextStep: {
							workflow: "clip-pipeline",
							step: 2,
							label: "Wait for vision search timestamps",
							tool: "mcp_job_status",
							args: { jobId },
							workflowDoc: CLIP_DOC,
						},
					};
				}
				// The tab can finish a CLIP search inside the handoff wait, in which
				// case the dispatch hands back the finished result rather than a handle.
				if (
					outcome &&
					typeof outcome === "object" &&
					Array.isArray((outcome as { hits?: unknown }).hits)
				) {
					return outcome;
				}
				return { ok: false, status: "error", hits: [], error: "vision search did not start" };
			},
		},
		{
			name: "source_find_character",
			description:
				"Search persisted face/appearance embeddings for a character on provider+fileId. Does not re-embed. Optional minFace / minAppearance.",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					pipelineId: { type: "string" },
					provider: { type: "string" },
					fileId: { type: "string" },
					sourceId: SOURCE_ID_PROP,
					tSec: { type: "number" },
					minFace: { type: "number" },
					minAppearance: { type: "number" },
				},
				required: ["provider", "fileId"],
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					matches: { type: "array", items: { type: "object", additionalProperties: true } },
				},
				required: ["ok", "matches"],
			},
			async handler(args, ctx) {
				// The other side of each match is limited to files the caller indexed, below.
				const { provider, fileId } = await reachableFile(args, ctx);
				const minFace = optNumber(args, "minFace") ?? MIN_FACE_SCORE;
				const minAppearance = optNumber(args, "minAppearance") ?? MIN_APPEARANCE_SCORE;
				const mine = await userIndexedSourceKeys(ctx.supabase, ctx.userId);
				const select =
					"from_provider, from_file_id, to_provider, to_file_id, to_t_sec, score, kind";
				const [{ data: fromRows }, { data: toRows }] = await Promise.all([
					ctx.supabase
						.from("source_character_matches")
						.select(select)
						.eq("from_provider", provider)
						.eq("from_file_id", fileId),
					ctx.supabase
						.from("source_character_matches")
						.select(select)
						.eq("to_provider", provider)
						.eq("to_file_id", fileId),
				]);
				const matches: Array<Record<string, unknown>> = [];
				const push = (row: {
					from_provider: string;
					from_file_id: string;
					to_provider: string;
					to_file_id: string;
					to_t_sec: number | null;
					score: number | null;
					kind: string | null;
				}, otherProvider: string, otherFile: string, tSec: number) => {
					if (isEntityVisionProvider(otherProvider)) return;
					if (!mine.has(`${otherProvider}::${otherFile}`)) return;
					if (otherProvider === provider && otherFile === fileId) return;
					const kind = row.kind === "appearance" ? "appearance" : "face";
					const min = kind === "face" ? minFace : minAppearance;
					const score = Number(row.score) || 0;
					if (score < min) return;
					matches.push({
						provider: otherProvider,
						fileId: otherFile,
						tSec,
						score,
						kind,
					});
				};
				for (const row of fromRows ?? []) {
					push(row, String(row.to_provider), String(row.to_file_id), Number(row.to_t_sec) || 0);
				}
				for (const row of toRows ?? []) {
					push(row, String(row.from_provider), String(row.from_file_id), 0);
				}
				matches.sort((a, b) => Number(b.score) - Number(a.score));
				return { ok: true, matches: matches.slice(0, 40) };
			},
		},
		{
			name: "source_list_objects",
			description:
				"COCO labels + file counts on this user's indexed sources. Feeds Objects chips. Not media_understand.",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: { pipelineId: { type: "string" } },
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					objects: {
						type: "array",
						items: {
							type: "object",
							properties: {
								label: { type: "string" },
								fileCount: { type: "number" },
							},
						},
					},
				},
				required: ["ok", "objects"],
			},
			async handler(_args, ctx) {
				const objects = await listObjectsForUser(ctx.supabase, ctx.userId);
				return { ok: true, objects };
			},
		},
		{
			name: "source_list_characters",
			description:
				"Character clusters (file ids) across indexed sources. Sorts similar files together. Does not create avatars.",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					pipelineId: { type: "string" },
					fileId: { type: "string" },
				},
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					characters: { type: "array", items: { type: "object", additionalProperties: true } },
				},
				required: ["ok", "characters"],
			},
			async handler(_args, ctx) {
				const characters = await listCharactersForUser(ctx.supabase, ctx.userId);
				return { ok: true, characters };
			},
		},
		{
			name: "source_files_for_avatar",
			description:
				"Persisted source files that match an avatar. Reads stored rows only.",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					avatarId: { type: "string" },
					pipelineId: { type: "string" },
				},
				required: ["avatarId"],
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					files: { type: "array", items: { type: "object", additionalProperties: true } },
				},
				required: ["ok", "files"],
			},
			async handler(args, ctx) {
				const files = await filesForAvatar({
					supabase: ctx.supabase,
					userId: ctx.userId,
					avatarId: reqString(args, "avatarId"),
				});
				return { ok: true, files };
			},
		},
		{
			name: "source_files_for_object",
			description:
				"Persisted source files for an objectId or COCO label. Reads stored tags.",
			runtime: "server",
			inputSchema: {
				type: "object",
				properties: {
					objectId: { type: "string" },
					label: { type: "string" },
					pipelineId: { type: "string" },
				},
			},
			outputSchema: {
				type: "object",
				properties: {
					ok: { type: "boolean" },
					files: { type: "array", items: { type: "object", additionalProperties: true } },
				},
				required: ["ok", "files"],
			},
			async handler(args, ctx) {
				const objectId = optString(args, "objectId");
				const label = optString(args, "label");
				if (!objectId && !label) {
					throw new McpToolError("objectId or label is required", 400);
				}
				const files = await filesForObject({
					supabase: ctx.supabase,
					userId: ctx.userId,
					objectId,
					cocoLabel: label,
				});
				return { ok: true, files };
			},
		},
	];
}

export const sourceVisionTools: ToolDef[] = createSourceVisionTools();
