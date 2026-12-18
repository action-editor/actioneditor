import { generateInviteToken } from "@/lib/auth/invite-token";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import {
	StorylineAccessError,
	assertStorylineAccess,
	publicStoryline,
} from "@/lib/storyline/access";
import {
	createStoryline,
	deleteStoryline,
	forkStoryline,
	getHydratedStoryline,
	listStorylinesForUser,
	pinStorylineToPipeline,
	recordStorylineOutput,
	replaceStorylineScenes,
	updateStorylineMeta,
} from "@/lib/storyline";
import { emptyLine, parseSceneLines } from "@/lib/ai-content/storyboard";
import { clampClipDuration } from "@/lib/speech/placement";
import { parseSelectedMap, parseStorylineLayout } from "@/lib/storyline/draft";
import {
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
	McpToolError,
	reqString,
	optString,
} from "../types";
import { revokeOrThrow, shareMcpError } from "@/lib/mcp/share-errors";
import { SHARE_SPECS } from "@/lib/share/revoke";

function accessErr(e: unknown): never {
	if (e instanceof StorylineAccessError || e instanceof PipelineAccessError) {
		throw new McpToolError(e.message, e.status);
	}
	throw e;
}

const STORYLINE_OUT: JsonSchemaNode = { type: "object", additionalProperties: true };

export const storylineTools: ToolDef[] = [
	{
		name: "storyline_list",
		description:
			"List AI content storylines you own or that were shared with you. Optional pipelineId returns the pinned storyline for that pipeline. Works across pipelines.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { pipelineId: { type: "string" } },
		},
		outputSchema: {
			type: "object",
			properties: {
				storylines: { type: "array", items: STORYLINE_OUT },
				pinnedStorylineId: { type: ["string", "null"] },
			},
			required: ["storylines"],
		},
		async handler(args, ctx) {
			try {
				const { storylines, pinnedStorylineId } = await listStorylinesForUser(
					ctx.supabase,
					{
						userId: ctx.userId,
						pipelineId: optString(args, "pipelineId"),
					},
				);
				return {
					storylines: storylines.map(publicStoryline),
					pinnedStorylineId,
				};
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "storyline_get",
		description:
			"Load one storyline: scenes (prompt, voiceovers, current take, in-progress job id), generation id, and combined outputs. A scene with status running and jobId is still rendering — poll mcp_job_status with that jobId; do not start another hop.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { storylineId: { type: "string" } },
			required: ["storylineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				return await getHydratedStoryline(
					ctx.supabase,
					reqString(args, "storylineId"),
					ctx.userId,
				);
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "storyline_create",
		description:
			"Create a named storyline (account-scoped). Optional pipelineId pins it to that pipeline.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string" },
				pipelineId: { type: "string" },
				layout: { type: "string", enum: ["alternate", "shared_scene"] },
			},
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				return await createStoryline(ctx.supabase, {
					userId: ctx.userId,
					name: optString(args, "name") ?? undefined,
					layout: parseStorylineLayout(args.layout),
					pipelineId: optString(args, "pipelineId"),
				});
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "storyline_update",
		description: "Rename a storyline or update its default avatars/objects/layout. Requires editor.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				storylineId: { type: "string" },
				name: { type: "string" },
				layout: { type: "string", enum: ["alternate", "shared_scene"] },
				selectedAvatars: { type: "object", additionalProperties: { type: "string" } },
				selectedObjects: { type: "object", additionalProperties: { type: "string" } },
			},
			required: ["storylineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				return await updateStorylineMeta(ctx.supabase, {
					userId: ctx.userId,
					storylineId: reqString(args, "storylineId"),
					name: optString(args, "name") ?? undefined,
					layout:
						args.layout === "alternate" || args.layout === "shared_scene"
							? parseStorylineLayout(args.layout)
							: undefined,
					selectedAvatars:
						args.selectedAvatars !== undefined
							? parseSelectedMap(args.selectedAvatars)
							: undefined,
					selectedObjects:
						args.selectedObjects !== undefined
							? parseSelectedMap(args.selectedObjects)
							: undefined,
				});
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "storyline_delete",
		description: "Delete a storyline you own. Generation takes are kept.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { storylineId: { type: "string" } },
			required: ["storylineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				return await deleteStoryline(ctx.supabase, {
					userId: ctx.userId,
					storylineId: reqString(args, "storylineId"),
				});
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "storyline_fork",
		description: "Copy a shared or owned storyline into your account (drafts only, not GPU takes).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				storylineId: { type: "string" },
				pipelineId: { type: "string" },
			},
			required: ["storylineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				return await forkStoryline(ctx.supabase, {
					userId: ctx.userId,
					storylineId: reqString(args, "storylineId"),
					pipelineId: optString(args, "pipelineId"),
				});
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "storyline_pin_pipeline",
		description:
			"Pin a storyline to a pipeline so AI content reopens it next session. Requires pipeline editor + storyline access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				storylineId: { type: "string" },
				pipelineId: { type: "string" },
			},
			required: ["storylineId", "pipelineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			try {
				await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, "editor");
				return await pinStorylineToPipeline(ctx.supabase, {
					userId: ctx.userId,
					storylineId: reqString(args, "storylineId"),
					pipelineId,
				});
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "storyline_add_output",
		description:
			"Attach a combined/exported video (or clip URL list) to a storyline after a timeline place or template save.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				storylineId: { type: "string" },
				kind: { type: "string", enum: ["joined", "timeline_export", "template"] },
				url: { type: "string" },
				templateId: { type: "string" },
				clipUrls: { type: "array", items: { type: "string" } },
				generationId: { type: "string" },
			},
			required: ["storylineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const kind =
				args.kind === "timeline_export" || args.kind === "template" || args.kind === "joined"
					? args.kind
					: "joined";
			try {
				return {
					output: await recordStorylineOutput(ctx.supabase, {
						userId: ctx.userId,
						storylineId: reqString(args, "storylineId"),
						kind,
						url: optString(args, "url"),
						templateId: optString(args, "templateId"),
						clipUrls: Array.isArray(args.clipUrls)
							? args.clipUrls.filter((u): u is string => typeof u === "string")
							: [],
						generationId: optString(args, "generationId"),
					}),
				};
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "storyline_set_scenes",
		description:
			"Replace or reorder a storyline's draft scenes (editor). Pass the full scenes array in order. Keep existing scene ids to update; omit id to insert. Scenes not listed are deleted. Storyboard hops still start speech at 0 — pad with empty scenes for silence. A line may include translation: the spoken text when the script language differs from the Kokoro voice. The voice reads translation; script stays the original.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				storylineId: { type: "string" },
				scenes: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							sortOrder: { type: "number" },
							motionPrompt: { type: "string" },
							durationSec: { type: "number" },
							script: { type: "string" },
							lines: { type: "array", items: { type: "object", additionalProperties: true } },
							startFrameUrl: { type: "string" },
							endFrameUrl: { type: "string" },
							currentSegmentId: { type: "string" },
						},
					},
				},
			},
			required: ["storylineId", "scenes"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const storylineId = reqString(args, "storylineId");
			if (!Array.isArray(args.scenes)) {
				throw new McpToolError("scenes must be an array", 400);
			}
			const scenes = args.scenes.map((row, i) => {
				const o = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
				const lines = parseSceneLines(
					o.lines,
					typeof o.script === "string" ? o.script : undefined,
				);
				return {
					id: typeof o.id === "string" ? o.id : undefined,
					sortOrder: typeof o.sortOrder === "number" ? o.sortOrder : i,
					motionPrompt: typeof o.motionPrompt === "string" ? o.motionPrompt : "",
					durationSec: clampClipDuration(
						typeof o.durationSec === "number" ? o.durationSec : undefined,
					),
					lines: lines.length ? lines : [emptyLine()],
					startFrameUrl: typeof o.startFrameUrl === "string" ? o.startFrameUrl : null,
					endFrameUrl: typeof o.endFrameUrl === "string" ? o.endFrameUrl : null,
					currentSegmentId:
						typeof o.currentSegmentId === "string" ? o.currentSegmentId : null,
				};
			});
			try {
				return await replaceStorylineScenes(ctx.supabase, {
					userId: ctx.userId,
					storylineId,
					scenes,
				});
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "storyline_share",
		description: "Owner: add/remove a collaborator or mint an invite link for a storyline.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				storylineId: { type: "string" },
				userIdentifier: { type: "string" },
				role: { type: "string", enum: ["user", "editor"] },
				removeShareId: { type: "string", description: "Share id, user id, or email." },
				mintLink: { type: "boolean" },
			},
			required: ["storylineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx: McpToolContext) {
			const storylineId = reqString(args, "storylineId");
			try {
				await assertStorylineAccess(ctx.supabase, storylineId, ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			if (typeof args.removeShareId === "string") {
				const out = await revokeOrThrow(ctx.supabase, SHARE_SPECS.storyline, storylineId, args.removeShareId);
				return { ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites };
			}
			if (args.mintLink === true) {
				const role = args.role === "editor" ? "editor" : "user";
				const { data, error } = await ctx.supabase
					.from("storyline_invites")
					.insert({
						storyline_id: storylineId,
						role,
						token: generateInviteToken(),
						created_by: ctx.userId,
						expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
					})
					.select("token")
					.single();
				if (error) throw shareMcpError(error, "storyline");
				return { ok: true, path: `/storyline-invite/${data.token}` };
			}
			const ident = optString(args, "userIdentifier");
			if (!ident) throw new McpToolError("userIdentifier or mintLink is required", 400);
			const { resolveUserIdentifier } = await import("@/lib/share/members");
			const resolved = await resolveUserIdentifier(ctx.supabase, ident);
			if (!resolved.ok) throw new McpToolError(resolved.error, resolved.status);
			const { error } = await ctx.supabase.from("storyline_shares").upsert(
				{
					storyline_id: storylineId,
					user_id: resolved.userId,
					role: args.role === "editor" ? "editor" : "user",
					added_by: ctx.userId,
				},
				{ onConflict: "storyline_id,user_id" },
			);
			if (error) throw shareMcpError(error, "storyline");
			return { ok: true };
		},
	},
];
