import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import { autoMediaAnalysisOn } from "@/lib/media/auto-analysis";
import { aiSceneQuality } from "@/lib/mcp/quality-defaults";
import { idempotencyKeyOf } from "@/lib/mcp/idempotency";
import {
	mergeAvatarSourceImages,
	parseMediaRefs,
	parsePipelineAvatars,
	parsePipelineObjects,
	parseAvatarPlatforms,
	parseStringList,
} from "@/lib/avatar/types";
import {
	AvatarAccessError,
	assertAvatarAccess,
	listAccessibleAvatars,
	mapAvatarRow,
	optionalNullableText,
	publicAvatar,
} from "@/lib/avatar/access";
import {
	ObjectAccessError,
	assertObjectAccess,
	listAccessibleObjects,
	mapObjectRow,
	publicObject,
} from "@/lib/object/access";
import { withModelInUse } from "@/lib/object/models";
import { sanitizeAppearance } from "@/lib/avatar/appearance";
import { insertAvatarClip } from "@/lib/avatar/clips";
import { avatarInvitePath, avatarInviteUrl, inviteAvatarByEmail } from "@/lib/avatar/invites";
import { resolveAvatarVoiceBinding } from "@/lib/avatar/voice";
import { generateInviteToken } from "@/lib/auth/invite-token";
import {
	assembleAiContent,
	expandAiContent,
	regenerateAiContentSegment,
	setGenerationMode,
	startAiContentGeneration,
} from "@/lib/ai-content/run";
import { parseSceneLines } from "@/lib/ai-content/storyboard";
import { parseSceneQuality } from "@/lib/ai-content/chain";
import { composeHttpStatus, startComposeStill } from "@/lib/ai-content/compose";
import { requireFeature, UpgradeRequiredError } from "@/lib/plan/entitlements-read";
import { assertPipelineAvatarUniqueness } from "@/lib/avatar/post-ledger";
import {
	startAvatarMeshGeneration,
	startObjectMeshGeneration,
} from "@/lib/object/generate-mesh";
import {
	loadPipelineSourceKit,
} from "@/lib/source/project-kit-db";
import {
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
	McpToolError,
	NEXT_STEP_SCHEMA,
	RUNNING_JOB_SCHEMA,
	reqString,
	optFieldString,
	optString,
} from "../types";
import { revokeOrThrow, shareMcpError } from "@/lib/mcp/share-errors";
import { sessionIdProp } from "./editor/shared";
import { SHARE_SPECS } from "@/lib/share/revoke";

async function assertEditor(ctx: McpToolContext, pipelineId: string) {
	try {
		return await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, "editor");
	} catch (e) {
		if (e instanceof PipelineAccessError) throw new McpToolError(e.message, e.status);
		throw e;
	}
}

function accessErr(e: unknown): never {
	if (e instanceof AvatarAccessError || e instanceof ObjectAccessError) {
		throw new McpToolError(e.message, e.status);
	}
	throw e;
}

const AVATAR_OUT: JsonSchemaNode = {
	type: "object",
	additionalProperties: true,
};

export const avatarTools: ToolDef[] = [
	{
		name: "avatar_list",
		description: "List avatars you own or that were shared with you (use-only).",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: {
			type: "object",
			properties: { avatars: { type: "array", items: AVATAR_OUT } },
			required: ["avatars"],
		},
		async handler(_args, ctx) {
			try {
				const avatars = await listAccessibleAvatars(ctx.supabase, ctx.userId);
				return { avatars: avatars.map(publicAvatar) };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "avatar_get",
		description: "Get one avatar you can access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { avatarId: { type: "string" } },
			required: ["avatarId"],
		},
		outputSchema: { type: "object", properties: { avatar: AVATAR_OUT }, required: ["avatar"] },
		async handler(args, ctx) {
			try {
				const m = await assertAvatarAccess(ctx.supabase, reqString(args, "avatarId"), ctx.userId, "user");
				const listed = await listAccessibleAvatars(ctx.supabase, ctx.userId);
				const full = listed.find((a) => a.id === m.avatarId);
				return { avatar: publicAvatar(full ?? { ...m.avatar, shared: m.role !== "owner", role: m.role, clips: [] }) };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "avatar_create",
		description:
			"Create an avatar. sourceImages are fetchable URLs. sampleUrls create a Chatterbox clone when voiceId is omitted.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string" },
				subjectKind: { type: "string", enum: ["ai", "human"] },
				sourceImages: { type: "array", items: { type: "object", additionalProperties: true } },
				clips: { type: "array", items: { type: "object", additionalProperties: true } },
				prompts: { type: "array", items: { type: "string" } },
				platforms: {
					type: "array",
					description: "Where the avatar posts: each entry is a platform name and its URL together.",
					items: {
						type: "object",
						properties: { name: { type: "string" }, url: { type: "string" } },
						additionalProperties: false,
					},
				},
				voiceId: { type: "string" },
				sampleUrls: { type: "array", items: { type: "string" } },
				modelUrl: { type: "string" },
				interests: {
					type: "string",
					description:
						"Sports, activities, hobbies. Freeform. Seeds Auto look prompts. Omit to leave unset.",
				},
				bio: {
					type: "string",
					description: "Who they are and how they talk. Fallback narration when talking points are empty.",
				},
				talkingStyle: {
					type: "string",
					enum: ["auto", "photo", "stylized"],
					description:
						"Talking overlay: auto classifies from the start still; photo|stylized force the blend.",
				},
			},
			required: ["name"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" }, avatar: AVATAR_OUT }, required: ["ok"] },
		async handler(args, ctx) {
			const name = reqString(args, "name");
			const samples = parseStringList(args.sampleUrls);
			const interests = optionalNullableText(args.interests);
			const bio = optionalNullableText(args.bio);
			const voiceId = await resolveAvatarVoiceBinding(ctx.supabase, ctx.userId, {
				name,
				sampleUrls: samples,
				voiceId: optString(args, "voiceId"),
			});
			const { data, error } = await ctx.supabase
				.from("user_avatars")
				.insert({
					user_id: ctx.userId,
					name,
					subject_kind: args.subjectKind === "human" ? "human" : "ai",
					source_images: parseMediaRefs(args.sourceImages),
					generation_prompts: parseStringList(args.prompts),
					platforms: parseAvatarPlatforms(args.platforms),
					voice_id: voiceId,
					voice_sample_urls: samples,
					model_url: optString(args, "modelUrl"),
					talking_style:
						args.talkingStyle === "photo" || args.talkingStyle === "stylized"
							? args.talkingStyle
							: "auto",
					...(interests !== undefined ? { interests } : {}),
					...(bio !== undefined ? { bio } : {}),
				})
				.select("*")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			const mapped = mapAvatarRow(data as Record<string, unknown>);
			void import("@/lib/source/vision/enqueue").then(({ syncEntityVisionOnSave }) =>
				syncEntityVisionOnSave({
					supabase: ctx.supabase,
					userId: ctx.userId,
					avatarIds: [mapped.id],
				}),
			);
			// Look tagging starts from the dialog's button, not from a save (lib/media/auto-analysis.ts).
		if (autoMediaAnalysisOn()) void import("@/lib/avatar/looks").then(({ enqueueAvatarLooksInspect }) =>
				enqueueAvatarLooksInspect({
					supabase: ctx.supabase,
					userId: ctx.userId,
					avatarId: mapped.id,
					limit: 1,
				}),
			);
			const clips = Array.isArray(args.clips) ? args.clips : [];
			for (const clip of clips) {
				if (!clip || typeof clip !== "object") continue;
				const c = clip as Record<string, unknown>;
				if (typeof c.url !== "string") continue;
				await insertAvatarClip(ctx.supabase, {
					avatarId: mapped.id,
					kind: c.kind === "output" ? "output" : "source",
					url: c.url,
					name: typeof c.name === "string" ? c.name : null,
					fileId: typeof c.fileId === "string" ? c.fileId : null,
					origin: typeof c.origin === "string" ? c.origin : "source",
				}).catch((e) => console.warn("[avatar_create] clip not added", e instanceof Error ? e.message : e));
			}
			return { ok: true, avatar: publicAvatar({ ...mapped, shared: false, role: "owner", clips: [] }) };
		},
	},
	{
		name: "avatar_update",
		description: "Owner-only patch of an avatar.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				avatarId: { type: "string" },
				name: { type: "string" },
				subjectKind: { type: "string", enum: ["ai", "human"] },
				sourceImages: { type: "array", items: { type: "object", additionalProperties: true } },
				prompts: { type: "array", items: { type: "string" } },
				platforms: {
					type: "array",
					description: "Where the avatar posts: each entry is a platform name and its URL together.",
					items: {
						type: "object",
						properties: { name: { type: "string" }, url: { type: "string" } },
						additionalProperties: false,
					},
				},
				voiceId: { type: "string" },
				sampleUrls: { type: "array", items: { type: "string" } },
				modelUrl: { type: "string" },
				talkingStyle: {
					type: "string",
					enum: ["auto", "photo", "stylized"],
					description:
						"Talking overlay: auto classifies from the start still; photo|stylized force the blend.",
				},
				appearanceDescription: {
					type: "string",
					description:
						"Body in renderable terms, not a comparison (\"a very heavy woman with full round arms\"). Keeps body size across hops. Derived from the still when absent.",
				},
				interests: {
					type: "string",
					description:
						"Sports, activities, hobbies. Freeform. Omit to leave the saved value. Empty string clears it.",
				},
				bio: {
					type: "string",
					description:
						"Who they are and how they talk. Omit to leave the saved value. Empty string clears it.",
				},
			},
			required: ["avatarId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		async handler(args, ctx) {
			try {
				await assertAvatarAccess(ctx.supabase, reqString(args, "avatarId"), ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
			if (typeof args.name === "string") patch.name = args.name.trim();
			if (args.subjectKind === "ai" || args.subjectKind === "human") patch.subject_kind = args.subjectKind;
			if (args.sourceImages !== undefined) {
				const { data: currentImages } = await ctx.supabase
					.from("user_avatars")
					.select("source_images")
					.eq("id", args.avatarId)
					.maybeSingle();
				patch.source_images = mergeAvatarSourceImages(
					currentImages?.source_images,
					args.sourceImages,
				);
			}
			if (args.prompts !== undefined) patch.generation_prompts = parseStringList(args.prompts);
			if (typeof args.appearanceDescription === "string") {
				// Empty string clears it, which re-arms automatic derivation.
				const described = sanitizeAppearance(args.appearanceDescription);
				patch.appearance_description = described || null;
			}
			const interests = optionalNullableText(args.interests);
			if (interests !== undefined) patch.interests = interests;
			const bio = optionalNullableText(args.bio);
			if (bio !== undefined) patch.bio = bio;
			if (args.platforms !== undefined) {
				patch.platforms = parseAvatarPlatforms(args.platforms);
			}
			if (args.voiceId !== undefined || args.sampleUrls !== undefined) {
				patch.voice_id = await resolveAvatarVoiceBinding(ctx.supabase, ctx.userId, {
					name: typeof args.name === "string" ? args.name : "Avatar",
					sampleUrls: parseStringList(args.sampleUrls),
					voiceId: optString(args, "voiceId"),
				});
				if (args.sampleUrls !== undefined) patch.voice_sample_urls = parseStringList(args.sampleUrls);
			} else {
				const { data: current } = await ctx.supabase
					.from("user_avatars")
					.select("voice_id")
					.eq("id", args.avatarId)
					.maybeSingle();
				if (!current?.voice_id) {
					const bound = await resolveAvatarVoiceBinding(ctx.supabase, ctx.userId, {
						name: typeof args.name === "string" ? args.name : "Avatar",
						sampleUrls: [],
					});
					if (bound) patch.voice_id = bound;
				}
			}
			if (typeof args.modelUrl === "string") patch.model_url = args.modelUrl.trim() || null;
			if (
				args.talkingStyle === "auto" ||
				args.talkingStyle === "photo" ||
				args.talkingStyle === "stylized"
			) {
				patch.talking_style = args.talkingStyle;
			}
			const { error } = await ctx.supabase.from("user_avatars").update(patch).eq("id", args.avatarId);
			if (error) throw new McpToolError(error.message, 500);
			if (args.sourceImages !== undefined) {
				void import("@/lib/source/vision/enqueue").then(({ syncEntityVisionOnSave }) =>
					syncEntityVisionOnSave({
						supabase: ctx.supabase,
						userId: ctx.userId,
						avatarIds: [reqString(args, "avatarId")],
					}),
				);
				// Look tagging starts from the dialog's button, not from a save (lib/media/auto-analysis.ts).
		if (autoMediaAnalysisOn()) void import("@/lib/avatar/looks").then(({ enqueueAvatarLooksInspect }) =>
					enqueueAvatarLooksInspect({
						supabase: ctx.supabase,
						userId: ctx.userId,
						avatarId: reqString(args, "avatarId"),
						limit: 1,
					}),
				);
			}
			return { ok: true };
		},
	},
	{
		name: "avatar_delete",
		description: "Delete an avatar you own.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { avatarId: { type: "string" } },
			required: ["avatarId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		async handler(args, ctx) {
			try {
				await assertAvatarAccess(ctx.supabase, reqString(args, "avatarId"), ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			const { error } = await ctx.supabase.from("user_avatars").delete().eq("id", args.avatarId);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true };
		},
	},
	{
		name: "avatar_add_clip",
		description: "Attach a video this avatar appears in.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				avatarId: { type: "string" },
				url: { type: "string" },
				name: { type: "string" },
				kind: { type: "string", enum: ["source", "output"] },
			},
			required: ["avatarId", "url"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		async handler(args, ctx) {
			try {
				await assertAvatarAccess(ctx.supabase, reqString(args, "avatarId"), ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			try {
				await insertAvatarClip(ctx.supabase, {
					avatarId: reqString(args, "avatarId"),
					url: reqString(args, "url"),
					name: optString(args, "name"),
					kind: args.kind === "output" ? "output" : "source",
					origin: "source",
				});
			} catch (e) {
				throw new McpToolError(e instanceof Error ? e.message : "Could not add the clip", 500);
			}
			return { ok: true };
		},
	},
	{
		name: "avatar_remove_clip",
		description: "Remove a clip from an avatar you own.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { avatarId: { type: "string" }, clipId: { type: "string" } },
			required: ["avatarId", "clipId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		async handler(args, ctx) {
			try {
				await assertAvatarAccess(ctx.supabase, reqString(args, "avatarId"), ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			const { error } = await ctx.supabase
				.from("avatar_clips")
				.delete()
				.eq("id", reqString(args, "clipId"))
				.eq("avatar_id", args.avatarId);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true };
		},
	},
	{
		name: "avatar_set_clip_posts",
		description: "Set which social connection ids a clip has been posted on (manual uniqueness ledger).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string" },
				socialConnectionIds: { type: "array", items: { type: "string" } },
			},
			required: ["clipId", "socialConnectionIds"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		async handler(args, ctx) {
			const clipId = reqString(args, "clipId");
			const { data: clip } = await ctx.supabase
				.from("avatar_clips")
				.select("avatar_id")
				.eq("id", clipId)
				.maybeSingle();
			if (!clip) throw new McpToolError("Clip not found", 404);
			try {
				await assertAvatarAccess(ctx.supabase, clip.avatar_id, ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			const ids = Array.isArray(args.socialConnectionIds)
				? args.socialConnectionIds.filter((id): id is string => typeof id === "string")
				: [];
			await ctx.supabase.from("avatar_content_posts").delete().eq("clip_id", clipId);
			for (const social_connection_id of ids) {
				await ctx.supabase.from("avatar_content_posts").insert({
					clip_id: clipId,
					social_connection_id,
					source: "manual",
				});
			}
			return { ok: true };
		},
	},
	{
		name: "avatar_share",
		description: "Owner: add/remove a share or mint an invite link.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				avatarId: { type: "string" },
				userIdentifier: { type: "string" },
				removeShareId: { type: "string", description: "Share id, user id, or email." },
				mintLink: { type: "boolean" },
			},
			required: ["avatarId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const avatarId = reqString(args, "avatarId");
			try {
				await assertAvatarAccess(ctx.supabase, avatarId, ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			if (typeof args.removeShareId === "string") {
				const out = await revokeOrThrow(ctx.supabase, SHARE_SPECS.avatar, avatarId, args.removeShareId);
				return { ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites };
			}
			if (args.mintLink === true) {
				const { data, error } = await ctx.supabase
					.from("avatar_invites")
					.insert({
						avatar_id: avatarId,
						role: "user",
						token: generateInviteToken(),
						created_by: ctx.userId,
						expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
					})
					.select("token")
					.single();
				if (error) throw shareMcpError(error, "avatar");
				return { ok: true, path: avatarInvitePath(data.token), url: avatarInviteUrl(data.token) };
			}
			const ident = optString(args, "userIdentifier");
			if (!ident) throw new McpToolError("userIdentifier or mintLink is required", 400);
			const { resolveUserIdentifier } = await import("@/lib/share/members");
			const resolved = await resolveUserIdentifier(ctx.supabase, ident);
			if (!resolved.ok) {
				// The same as the share modal (app/api/avatars/shares): an address with no
				// account yet gets a pending invite, emailed, and a link to pass on.
				const trimmed = ident.trim();
				if (trimmed.includes("@") && !trimmed.startsWith("@") && resolved.status === 404) {
					try {
						const out = await inviteAvatarByEmail(ctx.supabase, {
							avatarId,
							email: trimmed,
							invitedBy: ctx.userId,
						});
						return {
							ok: true,
							pending: true,
							email: out.invite.email,
							emailed: out.emailed,
							path: out.invite.path,
							url: out.invite.url,
						};
					} catch (e) {
						throw shareMcpError(e as { message: string }, "avatar");
					}
				}
				throw new McpToolError(resolved.error, resolved.status);
			}
			if (resolved.userId === ctx.userId) {
				throw new McpToolError("You cannot share an avatar with yourself", 400);
			}
			const { error } = await ctx.supabase.from("avatar_shares").upsert(
				{
					avatar_id: avatarId,
					user_id: resolved.userId,
					role: "user",
					added_by: ctx.userId,
				},
				{ onConflict: "avatar_id,user_id" },
			);
			if (error) throw shareMcpError(error, "avatar");
			return { ok: true };
		},
	},
	{
		name: "object_list",
		description: "List product/prop objects you own or that were shared with you.",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: { type: "object", properties: { objects: { type: "array", items: AVATAR_OUT } }, required: ["objects"] },
		async handler(_args, ctx) {
			try {
				const objects = await listAccessibleObjects(ctx.supabase, ctx.userId);
				return { objects: objects.map(publicObject) };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "object_get",
		description: "Get one object you can access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { objectId: { type: "string" } },
			required: ["objectId"],
		},
		outputSchema: { type: "object", properties: { object: AVATAR_OUT }, required: ["object"] },
		async handler(args, ctx) {
			try {
				const m = await assertObjectAccess(ctx.supabase, reqString(args, "objectId"), ctx.userId, "user");
				return { object: publicObject({ ...m.object, shared: m.role !== "owner", role: m.role }) };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "object_create",
		description: "Create a product/prop object (photos, videos, glb, prompts, site name/url).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string" },
				photos: { type: "array", items: { type: "object", additionalProperties: true } },
				videos: { type: "array", items: { type: "object", additionalProperties: true } },
				modelUrl: { type: "string" },
				prompts: { type: "array", items: { type: "string" } },
				platformName: { type: "string" },
				platformUrl: { type: "string" },
			},
			required: ["name"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" }, object: AVATAR_OUT }, required: ["ok"] },
		async handler(args, ctx) {
			const { data, error } = await ctx.supabase
				.from("user_objects")
				.insert({
					user_id: ctx.userId,
					name: reqString(args, "name"),
					photos: parseMediaRefs(args.photos),
					videos: parseMediaRefs(args.videos),
					model_url: optString(args, "modelUrl"),
					generation_prompts: parseStringList(args.prompts),
					platform_name: optString(args, "platformName"),
					platform_url: optString(args, "platformUrl"),
				})
				.select("*")
				.single();
			if (error) throw new McpToolError(error.message, 500);
			const created = mapObjectRow(data as Record<string, unknown>);
			void import("@/lib/source/vision/enqueue").then(({ syncEntityVisionOnSave }) =>
				syncEntityVisionOnSave({
					supabase: ctx.supabase,
					userId: ctx.userId,
					objectIds: [created.id],
				}),
			);
			return {
				ok: true,
				object: publicObject({
					...created,
					shared: false,
					role: "owner",
				}),
			};
		},
	},
	{
		name: "object_update",
		description: "Owner-only patch of an object.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				objectId: { type: "string" },
				name: { type: "string" },
				photos: { type: "array", items: { type: "object", additionalProperties: true } },
				videos: { type: "array", items: { type: "object", additionalProperties: true } },
				modelUrl: { type: "string" },
				prompts: { type: "array", items: { type: "string" } },
				platformName: { type: "string" },
				platformUrl: { type: "string" },
			},
			required: ["objectId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		async handler(args, ctx) {
			let stored: Awaited<ReturnType<typeof assertObjectAccess>>["object"];
			try {
				({ object: stored } = await assertObjectAccess(ctx.supabase, reqString(args, "objectId"), ctx.userId, "owner"));
			} catch (e) {
				accessErr(e);
			}
			const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
			if (typeof args.name === "string") patch.name = args.name.trim();
			if (args.photos !== undefined) patch.photos = parseMediaRefs(args.photos);
			if (args.videos !== undefined) patch.videos = parseMediaRefs(args.videos);
			if (typeof args.modelUrl === "string") patch.model_url = args.modelUrl;
			// Another model put in use: the one used so far stays on the object.
			if (patch.model_url && args.photos === undefined) {
				const media = withModelInUse(stored.photos, stored.model_url, String(patch.model_url));
				Object.assign(patch, { photos: media.photos, model_url: media.modelUrl });
			}
			if (args.prompts !== undefined) patch.generation_prompts = parseStringList(args.prompts);
			if (typeof args.platformName === "string") patch.platform_name = args.platformName;
			if (typeof args.platformUrl === "string") patch.platform_url = args.platformUrl;
			const { error } = await ctx.supabase.from("user_objects").update(patch).eq("id", args.objectId);
			if (error) throw new McpToolError(error.message, 500);
			if (args.photos !== undefined || args.videos !== undefined) {
				void import("@/lib/source/vision/enqueue").then(({ syncEntityVisionOnSave }) =>
					syncEntityVisionOnSave({
						supabase: ctx.supabase,
						userId: ctx.userId,
						objectIds: [reqString(args, "objectId")],
					}),
				);
			}
			return { ok: true };
		},
	},
	{
		name: "object_delete",
		description: "Delete an object you own.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { objectId: { type: "string" } },
			required: ["objectId"],
		},
		outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
		async handler(args, ctx) {
			try {
				await assertObjectAccess(ctx.supabase, reqString(args, "objectId"), ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			const { error } = await ctx.supabase.from("user_objects").delete().eq("id", args.objectId);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true };
		},
	},
	{
		name: "object_share",
		description: "Owner: add/remove a share or mint an invite link.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				objectId: { type: "string" },
				userIdentifier: { type: "string" },
				removeShareId: { type: "string", description: "Share id, user id, or email." },
				mintLink: { type: "boolean" },
			},
			required: ["objectId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const objectId = reqString(args, "objectId");
			try {
				await assertObjectAccess(ctx.supabase, objectId, ctx.userId, "owner");
			} catch (e) {
				accessErr(e);
			}
			if (typeof args.removeShareId === "string") {
				const out = await revokeOrThrow(ctx.supabase, SHARE_SPECS.object, objectId, args.removeShareId);
				return { ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites };
			}
			if (args.mintLink === true) {
				const { data, error } = await ctx.supabase
					.from("object_invites")
					.insert({
						object_id: objectId,
						role: "user",
						token: generateInviteToken(),
						created_by: ctx.userId,
						expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
					})
					.select("token")
					.single();
				if (error) throw shareMcpError(error, "object");
				return { ok: true, path: `/object-invite/${data.token}` };
			}
			const ident = optString(args, "userIdentifier");
			if (!ident) throw new McpToolError("userIdentifier or mintLink is required", 400);
			const { resolveUserIdentifier } = await import("@/lib/share/members");
			const resolved = await resolveUserIdentifier(ctx.supabase, ident);
			if (!resolved.ok) throw new McpToolError(resolved.error, resolved.status);
			const { error } = await ctx.supabase.from("object_shares").upsert(
				{
					object_id: objectId,
					user_id: resolved.userId,
					role: "user",
					added_by: ctx.userId,
				},
				{ onConflict: "object_id,user_id" },
			);
			if (error) throw shareMcpError(error, "object");
			return { ok: true };
		},
	},
	{
		name: "pipeline_generate_ai_content",
		description:
			"Generate a Wan T2V/I2V clip from chosen avatar and object stills. Runs on the server and queues Wan on Clore — no editor tab. Each selected item needs imageUrl. Two or more stills are collaged on the server first. layout is required for 2+ avatars (alternate | shared_scene). Zero or one narration per hop: pass script + speakerAvatarId (required when two avatars share the frame); Wan S2V draws that speaker talking. A talking clip is the line length (max 5s / ~12 words) and starts at 0. A longer script continues on the next scenes (this call generates the first hop). Pad motion with an empty scene; do not offset inside the hop. Another turn is another scene (avatar_expand_clip). Poll mcp_job_status.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				avatars: {
					type: "array",
					items: {
						type: "object",
						properties: {
							avatarId: { type: "string" },
							imageUrl: { type: "string" },
							script: { type: "string" },
							voiceId: { type: "string" },
						},
						required: ["avatarId"],
					},
				},
				objects: {
					type: "array",
					items: {
						type: "object",
						properties: {
							objectId: { type: "string" },
							imageUrl: { type: "string" },
						},
						required: ["objectId"],
					},
				},
				layout: { type: "string", enum: ["alternate", "shared_scene"] },
				motionPrompt: { type: "string" },
				script: { type: "string" },
				voiceId: { type: "string" },
				speakerAvatarId: {
					type: "string",
					description:
						"Selected avatar who speaks this hop (Wan S2V lip-syncs it). Required with script when 2+ avatars share the still.",
				},
				durationSec: {
					type: "number",
					description:
						"Motion-only hop length 1–5s (Wan). Ignored when script is set — that clip is the line length (max 5s / ~12 words). Longer lines continue on following scenes.",
				},
				ratio: {
					type: "string",
					enum: ["16:9", "9:16", "1:1"],
					description:
						"Frame shape of the clip (Wan 832×480, 480×832 or 480×480). Omit to follow the still, or 16:9 for a prompt-only shot.",
				},
				speechStartSec: {
					type: "number",
					description:
						"Ignored on storyboard hops. A talking clip starts at 0 and is as long as the line. Add a scene before/after to pad.",
				},
				lines: {
					type: "array",
					description:
						"At most one voiceover: { avatarId, script, voiceId }. Prefer speakerAvatarId + script. startSec is ignored. Over 12 words (~5s) continues on the next scenes.",
					items: {
						type: "object",
						properties: {
							avatarId: { type: "string" },
							voiceId: { type: "string" },
							script: { type: "string" },
							startSec: { type: "number" },
						},
					},
				},
				storylineId: { type: "string" },
				storylineSceneId: { type: "string" },
			},
			required: ["motionPrompt"],
		},
		outputSchema: {
			type: "object",
			anyOf: [
				RUNNING_JOB_SCHEMA,
				{
					type: "object",
					properties: {
						ok: { type: "boolean" },
						generationId: { type: "string" },
						jobId: { type: "string" },
						nextStep: NEXT_STEP_SCHEMA,
					},
				},
			],
		},
		async handler(args, ctx) {
			const layout =
				args.layout === "alternate" || args.layout === "shared_scene"
					? args.layout
					: undefined;
			return startAiContentGeneration({
				userId: ctx.userId,
				pipelineId: optString(args, "pipelineId") ?? null,
				avatars: Array.isArray(args.avatars) ? (args.avatars as never) : [],
				objects: Array.isArray(args.objects) ? (args.objects as never) : [],
				layout,
				motionPrompt: reqString(args, "motionPrompt"),
				script: optFieldString(args, "script"),
				voiceId: optString(args, "voiceId"),
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				ratio:
					args.ratio === "16:9" || args.ratio === "9:16" || args.ratio === "1:1"
						? args.ratio
						: undefined,
				speechStartSec:
					typeof args.speechStartSec === "number"
						? args.speechStartSec
						: undefined,
				lines: parseSceneLines(args.lines, optFieldString(args, "script")),
				speakerAvatarId: optString(args, "speakerAvatarId"),
				storylineId: optString(args, "storylineId") ?? null,
				storylineSceneId: optString(args, "storylineSceneId") ?? null,
				idempotencyKey: idempotencyKeyOf(args),
			});
		},
	},
	{
		name: "ai_content_generate_scenes",
		description:
			"Generate a Storyline's scenes in order in one call (what Generate remaining scenes sends; schedulable with scheduledFor). Without generationId the first scene starts a generation like pipeline_generate_ai_content; each later scene is op expand (a new hop) or regenerate (sortOrder's hop again), queued behind the hop before it. Scene fields are those of pipeline_generate_ai_content and avatar_expand_clip. Poll mcp_job_status on jobId.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				generationId: { type: "string", description: "Continue this generation. Omit to start one with the first scene." },
				pipelineId: { type: "string" },
				objects: {
					type: "array",
					items: { type: "object", properties: { objectId: { type: "string" }, imageUrl: { type: "string" } } },
				},
				layout: { type: "string", enum: ["alternate", "shared_scene"] },
				scenes: {
					type: "array",
					minItems: 1,
					maxItems: 30,
					items: {
						type: "object",
						properties: {
							op: { type: "string", enum: ["first", "expand", "regenerate"] },
							sortOrder: { type: "integer" },
							motionPrompt: { type: "string" },
							script: { type: "string" },
							lines: { type: "array", items: { type: "object" } },
							speakerAvatarId: { type: "string" },
							voiceId: { type: "string" },
							avatars: { type: "array", items: { type: "object" } },
							durationSec: { type: "number" },
							startFrameUrl: { type: "string" },
							startImageUrl: { type: "string" },
							endFrameUrl: { type: "string" },
							storylineId: { type: "string" },
							storylineSceneId: { type: "string" },
							quality: { type: "string", enum: ["draft", "standard", "final"] },
						},
						required: ["motionPrompt"],
					},
				},
			},
			required: ["scenes"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				status: { type: "string" },
				generationId: { type: "string" },
				jobId: { type: ["string", "null"] },
				scenes: { type: "array", items: { type: "object" } },
				error: { type: "string" },
			},
		},
		async handler(args, ctx) {
			const scenes = (Array.isArray(args.scenes) ? args.scenes : []).filter(
				(s): s is Record<string, unknown> => Boolean(s) && typeof s === "object" && !Array.isArray(s),
			);
			if (!scenes.length) throw new McpToolError("scenes needs at least one scene.", 400);
			const str = (v: unknown) => (typeof v === "string" ? v : undefined);
			const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
			const key = idempotencyKeyOf(args);
			const layout = args.layout === "alternate" || args.layout === "shared_scene" ? args.layout : undefined;
			let generationId = optString(args, "generationId") ?? null;
			let jobId: string | null = null;
			const done: Array<{ sortOrder: number | null; status: string; jobId: string | null }> = [];
			for (const [i, sc] of scenes.entries()) {
				const script = str(sc.script);
				const fields = {
					userId: ctx.userId,
					motionPrompt: str(sc.motionPrompt) ?? "",
					script,
					lines: parseSceneLines(sc.lines, script),
					speakerAvatarId: str(sc.speakerAvatarId),
					voiceId: str(sc.voiceId),
					avatars: Array.isArray(sc.avatars) ? (sc.avatars as never) : undefined,
					durationSec: num(sc.durationSec),
					startFrameUrl: str(sc.startFrameUrl),
					endFrameUrl: str(sc.endFrameUrl),
					storylineSceneId: str(sc.storylineSceneId) ?? null,
					quality: parseSceneQuality(sc.quality),
					// The first scene carries the caller's key, so a repeat finds its job.
					idempotencyKey: key ? (i === 0 ? key : `${key}:${i}`) : null,
				};
				const sortOrder = num(sc.sortOrder);
				try {
					const r = !generationId
						? await startAiContentGeneration({
								...fields,
								avatars: fields.avatars ?? [],
								pipelineId: optString(args, "pipelineId") ?? null,
								objects: Array.isArray(args.objects) ? (args.objects as never) : [],
								layout,
								startImageUrl: str(sc.startImageUrl),
								storylineId: str(sc.storylineId) ?? null,
							})
						: sc.op === "regenerate" && sortOrder !== undefined
							? await regenerateAiContentSegment({
									...fields,
									generationId,
									sortOrder,
									startImageUrl: str(sc.startImageUrl),
								})
							: await expandAiContent({ ...fields, generationId, sortOrder });
					generationId = r.generationId;
					const started = typeof r.jobId === "string" ? r.jobId : null;
					jobId ??= started;
					done.push({ sortOrder: typeof r.sortOrder === "number" ? r.sortOrder : (sortOrder ?? null), status: r.status, jobId: started });
				} catch (e) {
					// Nothing started yet: the caller sees the error as it is (an
					// upgrade question stays one).
					if (i === 0) throw e;
					return {
						ok: false,
						error: `Scene ${i + 1} could not start: ${e instanceof Error ? e.message : String(e)}. The ${i} before it are generating.`,
						generationId: generationId ?? undefined,
						jobId,
						scenes: done,
					};
				}
			}
			return {
				ok: true,
				status: "running",
				generationId: generationId ?? undefined,
				jobId,
				scenes: done,
			};
		},
	},
	{
		name: "ai_content_compose_still",
		description:
			"Generate Image → From images, as one server call (schedulable with scheduledFor): compose a still from 1–6 photos and a prompt, keeping each photo's pose, body and room (keepScene, the default). Same preparation as the panel's Compose; the keeper files into saveTo or My Files. Prefer editor_compose_image for an agent's own edits. Poll mcp_job_status on jobId.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				prompt: { type: "string", description: "What the still should show; refer to Picture 1 / Picture 2." },
				images: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 },
				backgroundImage: { type: "string", description: "Optional http(s) photo that is the canvas." },
				keepScene: { type: "boolean", default: true },
				targetWidth: { type: "number", description: "Chosen frame width; omit to keep Picture 1's size." },
				targetHeight: { type: "number" },
				removeBackground: { type: "boolean" },
				seed: { type: "number", description: "1 to 4294967295. Omit for a new random one; the same seed and inputs repeat a result." },
				saveTo: {
					type: "object",
					properties: { provider: { type: "string" }, folderId: { type: "string" } },
					description: "The panel's Save to folder ({ provider: SharedStorage, folderId }).",
				},
			},
			required: ["prompt", "images"],
		},
		outputSchema: {
			type: "object",
			properties: {
				status: { type: "string" },
				jobId: { type: "string" },
				url: { type: ["string", "null"] },
			},
		},
		async handler(args, ctx) {
			// The panel's route gate: the plan, or a Free account's trial credit.
			try {
				await requireFeature(ctx.userId, "comfy", "ai_content_compose_still");
			} catch (e) {
				if (!(e instanceof UpgradeRequiredError)) throw e;
				const { trialAdmission } = await import("@/lib/plan/trial-credits");
				if (!(await trialAdmission(ctx.userId, "comfy_generation").catch(() => null))) throw e;
			}
			try {
				return await startComposeStill({
					supabase: ctx.supabase,
					userId: ctx.userId,
					prompt: args.prompt,
					images: args.images,
					backgroundImage: args.backgroundImage,
					keepScene: args.keepScene !== false,
					targetWidth: args.targetWidth,
					targetHeight: args.targetHeight,
					removeBackground: args.removeBackground === true,
					saveTo: args.saveTo,
					seed: args.seed,
				});
			} catch (e) {
				if (e instanceof McpToolError) throw e;
				throw new McpToolError(e instanceof Error ? e.message : "Compose failed", composeHttpStatus(e));
			}
		},
	},
	{
		name: "avatar_expand_clip",
		description:
			"Append a new hop as its own MP4. Defaults to the previous clip's last frame and, when this hop sits between two scenes, the next hop's start still as end_image so Wan interpolates the transition. Optional startFrameUrl / endFrameUrl override those. Pass sortOrder / storylineSceneId to generate a leftover or inserted hop (not only last+1). A script over ~12 words / 5s continues on following scenes (this call generates the first leftover hop). Runs on the server — no editor tab required. If the previous hop is still rendering, this queues and starts when that hop finishes. Do not concat hops in Comfy — place them on the timeline with editor_add_media when every hop is done, then editor_render_preview.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				generationId: { type: "string" },
				motionPrompt: { type: "string" },
				script: { type: "string" },
				sortOrder: {
					type: "number",
					description:
						"Storyboard hop to generate. Defaults to the next unused sort after the last finished clip.",
				},
				storylineSceneId: { type: "string" },
				speakerAvatarId: {
					type: "string",
					description: "Which avatar speaks (and is lip-synced) in this hop.",
				},
				startFrameUrl: { type: "string" },
				endFrameUrl: { type: "string" },
				durationSec: { type: "number" },
				speechStartSec: {
					type: "number",
					description:
						"Ignored on storyboard hops. A talking clip starts at 0 and is as long as the line. Add a scene before/after to pad.",
				},
				lines: {
					type: "array",
					description:
						"At most one voiceover. Prefer speakerAvatarId + script. startSec is ignored (forced to 0).",
					items: {
						type: "object",
						properties: {
							avatarId: { type: "string" },
							voiceId: { type: "string" },
							script: { type: "string" },
							startSec: { type: "number" },
						},
					},
				},
				videoUrl: {
					type: "string",
					description:
						"Existing silent clip to keep as is (reuseMotion). A hop with a script is drawn again from its still by Wan S2V: a voice cannot be put on an existing clip.",
				},
				reuseMotion: {
					type: "boolean",
					description:
						"If true, keep the previous hop's motion when the hop is silent. A speaking hop is drawn again by Wan S2V (motion and mouth are one pass).",
				},
				talkingStyle: {
					type: "string",
					enum: ["auto", "photo", "stylized"],
					description:
						"Override overlay style for this hop. Default is the speaker avatar's talkingStyle.",
				},
				quality: {
					type: "string",
					enum: ["draft", "standard", "final"],
					description:
						"Sampler tier. draft 12 steps, standard 20, final 30 + 2x upscale. fast|full are the old names.",
				},
			},
			required: ["generationId", "motionPrompt"],
		},
		outputSchema: { type: "object", anyOf: [RUNNING_JOB_SCHEMA, { type: "object", additionalProperties: true }] },
		async handler(args, ctx) {
			return expandAiContent({
				userId: ctx.userId,
				generationId: reqString(args, "generationId"),
				motionPrompt: reqString(args, "motionPrompt"),
				script: optFieldString(args, "script"),
				startFrameUrl: optFieldString(args, "startFrameUrl"),
				endFrameUrl: optFieldString(args, "endFrameUrl"),
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				speechStartSec:
					typeof args.speechStartSec === "number"
						? args.speechStartSec
						: undefined,
				voiceId: optString(args, "voiceId"),
				lines: parseSceneLines(args.lines, optFieldString(args, "script")),
				speakerAvatarId: optString(args, "speakerAvatarId"),
				avatars: Array.isArray(args.avatars) ? (args.avatars as never) : undefined,
				sortOrder:
					typeof args.sortOrder === "number" && Number.isInteger(args.sortOrder)
						? args.sortOrder
						: undefined,
				storylineSceneId: optString(args, "storylineSceneId") ?? null,
				videoUrl: optString(args, "videoUrl"),
				reuseMotion: args.reuseMotion === true,
				talkingStyle:
					args.talkingStyle === "photo" ||
					args.talkingStyle === "stylized" ||
					args.talkingStyle === "auto"
						? args.talkingStyle
						: undefined,
				quality: aiSceneQuality(args.quality),
				idempotencyKey: idempotencyKeyOf(args),
			});
		},
	},
	{
		name: "avatar_regenerate_segment",
		description:
			"Regenerate one hop as a new version of that MP4. Optional startFrameUrl / endFrameUrl set Wan first/last stills (defaults: previous last frame, next hop start). Does not rewrite other hops or concat them. Runs on the server — no editor tab required. Pass videoUrl or reuseMotion:true to re-lip-sync the previous take.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				generationId: { type: "string" },
				sortOrder: { type: "number" },
				motionPrompt: { type: "string" },
				script: { type: "string" },
				speakerAvatarId: {
					type: "string",
					description: "Which avatar speaks (and is lip-synced) in this hop.",
				},
				startFrameUrl: { type: "string" },
				startImageUrl: { type: "string" },
				endFrameUrl: { type: "string" },
				durationSec: { type: "number" },
				speechStartSec: {
					type: "number",
					description:
						"Ignored on storyboard hops. A talking clip starts at 0 and is as long as the line. Add a scene before/after to pad.",
				},
				lines: {
					type: "array",
					description:
						"At most one voiceover. Prefer speakerAvatarId + script. startSec is ignored (forced to 0).",
					items: {
						type: "object",
						properties: {
							avatarId: { type: "string" },
							voiceId: { type: "string" },
							script: { type: "string" },
							startSec: { type: "number" },
						},
					},
				},
				voiceId: { type: "string" },
				videoUrl: { type: "string" },
				reuseMotion: { type: "boolean" },
				talkingStyle: {
					type: "string",
					enum: ["auto", "photo", "stylized"],
				},
				quality: {
					type: "string",
					enum: ["draft", "standard", "final"],
					description:
						"Sampler tier. draft 12 steps, standard 20, final 30 + 2x upscale. fast|full are the old names.",
				},
			},
			required: ["generationId", "sortOrder"],
		},
		outputSchema: { type: "object", anyOf: [RUNNING_JOB_SCHEMA, { type: "object", additionalProperties: true }] },
		async handler(args, ctx) {
			const script =
				typeof args.script === "string" ? args.script : undefined;
			return regenerateAiContentSegment({
				userId: ctx.userId,
				generationId: reqString(args, "generationId"),
				sortOrder: Number(args.sortOrder),
				motionPrompt: optString(args, "motionPrompt"),
				...(script !== undefined ? { script } : {}),
				startFrameUrl: optFieldString(args, "startFrameUrl"),
				startImageUrl: optFieldString(args, "startImageUrl"),
				endFrameUrl: optFieldString(args, "endFrameUrl"),
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				speechStartSec:
					typeof args.speechStartSec === "number"
						? args.speechStartSec
						: undefined,
				voiceId: optString(args, "voiceId"),
				...(Array.isArray(args.lines) || script !== undefined
					? { lines: parseSceneLines(args.lines, script) }
					: {}),
				speakerAvatarId: optString(args, "speakerAvatarId"),
				avatars: Array.isArray(args.avatars) ? (args.avatars as never) : undefined,
				storylineSceneId: optString(args, "storylineSceneId") ?? null,
				videoUrl: optString(args, "videoUrl"),
				reuseMotion: args.reuseMotion === true,
				talkingStyle:
					args.talkingStyle === "photo" ||
					args.talkingStyle === "stylized" ||
					args.talkingStyle === "auto"
						? args.talkingStyle
						: undefined,
				quality: aiSceneQuality(args.quality),
				idempotencyKey: idempotencyKeyOf(args),
			});
		},
	},
	{
		name: "avatar_set_generation_mode",
		description:
			"Flag a generation as individual hops (default). treatAs=joined does not concat — it returns the same editor placement list as avatar_assemble_clips. Concat is editor_add_media + editor_render_preview in Chrome.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				generationId: { type: "string" },
				treatAs: { type: "string", enum: ["joined", "individual"] },
			},
			required: ["generationId", "treatAs"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const treatAs = args.treatAs === "joined" ? "joined" : "individual";
			return setGenerationMode({
				userId: ctx.userId,
				generationId: reqString(args, "generationId"),
				treatAs,
			});
		},
	},
	{
		name: "avatar_assemble_clips",
		description:
			"When every hop is done, return each MP4 as sequential placements (startSec / durationSec) plus the recipe (prompts, start/end stills). Prefer avatar_assemble_in_editor — that lands them as one AI Scene so the inspector can regenerate a hop or insert more. Does not merge in Comfy.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { generationId: { type: "string" } },
			required: ["generationId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			return assembleAiContent({
				userId: ctx.userId,
				generationId: reqString(args, "generationId"),
			});
		},
	},
	{
		name: "avatar_assemble_in_editor",
		description:
			"Place every finished hop on the current editor timeline as one AI Scene (recipe, start/end stills, storyline binding). Selecting a hop opens the inspector so you can regenerate it or insert segments in between. Requires an open editor tab (editor_begin first). Does not concat in Comfy.",
		runtime: "browser",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: { generationId: { type: "string" }, sessionId: sessionIdProp },
			required: ["generationId"],
		},
		outputSchema: {
			type: "object",
			anyOf: [RUNNING_JOB_SCHEMA, { type: "object", additionalProperties: true }],
		},
	},
	{
		name: "pipeline_set_avatars",
		description:
			"Set which avatars this pipeline uses, whether they are required, presence, and uniqueness. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				avatarIds: { type: "array", items: { type: "string" } },
				requireInEveryVideo: { type: "boolean" },
				requirePresence: { type: "string", enum: ["full", "appearance"] },
				uniqueness: { type: "string", enum: ["off", "generative", "strict", "strictest"] },
			},
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				avatars: { type: "object", additionalProperties: true },
				effectiveAvatarIds: { type: "array", items: { type: "string" } },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertEditor(ctx, pipelineId);
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen = (existing?.generation_settings as Record<string, unknown>) ?? {};
			const requestedIds = Array.isArray(args.avatarIds)
				? args.avatarIds.filter((id): id is string => typeof id === "string")
				: null;

			const prev = parsePipelineAvatars(gen.avatars);
			const next = {
				...prev,
				avatarIds:
					requestedIds ? requestedIds : prev.avatarIds,
				requireInEveryVideo:
					typeof args.requireInEveryVideo === "boolean" ? args.requireInEveryVideo : prev.requireInEveryVideo,
				requirePresence:
					args.requirePresence === "full" || args.requirePresence === "appearance"
						? args.requirePresence
						: prev.requirePresence,
				uniqueness:
					args.uniqueness === "off" ||
					args.uniqueness === "generative" ||
					args.uniqueness === "strict" ||
					args.uniqueness === "strictest"
						? args.uniqueness
						: prev.uniqueness,
			};
			if (next.requireInEveryVideo && !next.requirePresence) next.requirePresence = "appearance";
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: { ...gen, avatars: next },
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);

			const kit = await loadPipelineSourceKit(ctx.supabase, pipelineId);
			return {
				ok: true,
				avatars: next,
				effectiveAvatarIds: kit?.kit.avatarIds ?? next.avatarIds,
			};
		},
	},
	{
		name: "pipeline_set_objects",
		description:
			"Set which objects this pipeline uses, whether they are required, and presence. Requires editor access.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				objectIds: { type: "array", items: { type: "string" } },
				requireInEveryVideo: { type: "boolean" },
				requirePresence: { type: "string", enum: ["full", "appearance"] },
			},
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				objects: { type: "object", additionalProperties: true },
				objectIds: { type: "array", items: { type: "string" } },
				effectiveObjectIds: { type: "array", items: { type: "string" } },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			await assertEditor(ctx, pipelineId);
			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings")
				.eq("id", pipelineId)
				.single();
			const gen = (existing?.generation_settings as Record<string, unknown>) ?? {};
			const requestedIds = Array.isArray(args.objectIds)
				? args.objectIds.filter((id): id is string => typeof id === "string")
				: null;

			const prev = parsePipelineObjects(gen.objects);
			const next = {
				...prev,
				requireInEveryVideo:
					typeof args.requireInEveryVideo === "boolean"
						? args.requireInEveryVideo
						: prev.requireInEveryVideo,
				requirePresence:
					args.requirePresence === "full" || args.requirePresence === "appearance"
						? args.requirePresence
						: prev.requirePresence,
			};
			if (next.requireInEveryVideo && !next.requirePresence) next.requirePresence = "appearance";

			const nextObjectIds =
				requestedIds
					? requestedIds
					: Array.isArray(gen.objectIds)
						? gen.objectIds.filter((id): id is string => typeof id === "string")
						: [];

			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: {
						...gen,
						objects: next,
						...(requestedIds ? { objectIds: requestedIds } : {}),
					},
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);

			const kit = await loadPipelineSourceKit(ctx.supabase, pipelineId);
			return {
				ok: true,
				objects: next,
				objectIds: nextObjectIds,
				effectiveObjectIds: kit?.kit.objectIds ?? nextObjectIds,
			};
		},
	},
	{
		name: "avatar_uniqueness_preview",
		description:
			"Dry-run uniqueness against the avatar post ledger for this pipeline. Post time is still the 409. Policy is pipeline_set_avatars uniqueness. Pass outputUrl and accountIds (social connection ids).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				outputUrl: { type: "string" },
				accountIds: { type: "array", items: { type: "string" } },
			},
			required: ["pipelineId", "outputUrl", "accountIds"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				reason: { type: "string" },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const outputUrl = reqString(args, "outputUrl");
			const accountIds = Array.isArray(args.accountIds)
				? args.accountIds.filter((id): id is string => typeof id === "string" && !!id.trim())
				: [];
			if (accountIds.length === 0) {
				throw new McpToolError("accountIds is required", 400);
			}
			try {
				await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, "viewer");
			} catch (e) {
				accessErr(e);
			}
			try {
				await assertPipelineAvatarUniqueness({
					supabase: ctx.supabase,
					pipelineId,
					outputUrl,
					accountIds,
				});
				return { ok: true };
			} catch (e) {
				const status = (e as Error & { status?: number }).status;
				if (status === 409) {
					return { ok: false, reason: e instanceof Error ? e.message : "Blocked" };
				}
				throw e;
			}
		},
	},
	{
		name: "object_generate_mesh",
		description:
			"Bake a TRELLIS packshot GLB onto a library object. The object keeps the model it uses; a new one is added beside it. Small source stills are Real-ESRGAN 4× (2× past 4K) first. No Mixamo. Pass imageUrl plus objectId (existing) or name (create). Set clearGlass for see-through packaging. Set watertight to close remaining holes after remesh. Runs on this site's GPU box, or, when Where work runs → Product 3D puts My Hugging Face ahead of the site (or no box of this site has the model), in a tab of the person's on their own Hugging Face: Action Editor must be open, and the .glb is saved to a folder of their own storage. Returns a running jobId to poll with mcp_job_status (tool editor_generate_product_mesh).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				imageUrl: { type: "string" },
				objectId: { type: "string" },
				name: { type: "string" },
				photoName: { type: "string" },
				clearGlass: { type: "boolean" },
				watertight: { type: "boolean" },
			},
			required: ["imageUrl"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const out = await startObjectMeshGeneration({
					userId: ctx.userId,
					imageUrl: args.imageUrl,
					objectId: args.objectId,
					name: args.name,
					photoName: args.photoName,
					clearGlass: args.clearGlass,
					watertight: args.watertight,
					idempotencyKey: idempotencyKeyOf(args),
					runOn: args.__runOn,
				});
				if (out.status === "running") {
					const { nextStepPollJob } = await import("../workflow");
					return { ...out, nextStep: nextStepPollJob(out.jobId, "editor_generate_product_mesh") };
				}
				return out;
			} catch (e) {
				if (e instanceof ObjectAccessError || e instanceof McpToolError) {
					throw e instanceof McpToolError
						? e
						: new McpToolError(e.message, e.status);
				}
				throw new McpToolError(
					e instanceof Error ? e.message : "Mesh generation failed",
					400,
				);
			}
		},
	},
	{
		name: "object_bake_blender",
		description:
			"Import an owner's stored GLB into Blender, recenter/unit-scale, and add it to a library object, beside the model it uses. Runs where Settings → Where work runs → Set rooms in 3D says: on the person's Hugging Face it waits for a tab of theirs (Action Editor open); on this site, the install's Blender boxes when it runs any. kind is import only (no primitives). Pass sourceUrl (https, already stored for this account) plus objectId or name. Poll mcp_job_status. Buyer tour does not draw placements.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				kind: { type: "string", enum: ["import"] },
				sourceUrl: { type: "string" },
				objectId: { type: "string" },
				name: { type: "string" },
				ops: {
					type: "array",
					items: {
						type: "string",
						enum: ["recenter", "unitScale", "flipY", "decimate", "reexport"],
					},
				},
			},
			required: ["sourceUrl"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const { startObjectBlenderBake } = await import("@/lib/object/blender");
				const out = await startObjectBlenderBake({
					userId: ctx.userId,
					kind: args.kind,
					sourceUrl: args.sourceUrl,
					objectId: args.objectId,
					name: args.name,
					ops: args.ops,
					runOn: args.__runOn,
				});
				if (out.status === "running") {
					const { nextStepPollJob } = await import("../workflow");
					return { ...out, nextStep: nextStepPollJob(out.jobId, "object_bake_blender") };
				}
				return out;
			} catch (e) {
				if (e instanceof ObjectAccessError || e instanceof McpToolError) {
					throw e instanceof McpToolError
						? e
						: new McpToolError(e.message, e.status);
				}
				throw new McpToolError(
					e instanceof Error ? e.message : "Object bake failed",
					400,
				);
			}
		},
	},
	{
		name: "object_edit_mesh",
		description:
			"Apply named Blender ops (recenter, unitScale, flipY, decimate, reexport) to the model a library object uses; the result is added beside it. Runs where Settings → Where work runs → Set rooms in 3D says: on the person's Hugging Face it waits for a tab of theirs (Action Editor open); on this site, the install's Blender boxes when it runs any. Refuses if TRELLIS or another Blender job is already filing that object. Owner only. Poll mcp_job_status.",
		runtime: "server",
		longRunning: true,
		inputSchema: {
			type: "object",
			properties: {
				objectId: { type: "string" },
				ops: {
					type: "array",
					items: {
						type: "string",
						enum: ["recenter", "unitScale", "flipY", "decimate", "reexport"],
					},
				},
			},
			required: ["objectId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const { startObjectBlenderEdit } = await import("@/lib/object/blender");
				const out = await startObjectBlenderEdit({
					userId: ctx.userId,
					objectId: args.objectId,
					ops: args.ops,
					runOn: args.__runOn,
				});
				if (out.status === "running") {
					const { nextStepPollJob } = await import("../workflow");
					return { ...out, nextStep: nextStepPollJob(out.jobId, "object_edit_mesh") };
				}
				return out;
			} catch (e) {
				if (e instanceof ObjectAccessError || e instanceof McpToolError) {
					throw e instanceof McpToolError
						? e
						: new McpToolError(e.message, e.status);
				}
				throw new McpToolError(
					e instanceof Error ? e.message : "Object mesh edit failed",
					400,
				);
			}
		},
	},
	{
		name: "avatar_generate_mesh",
		description:
			"Bake a TRELLIS character GLB onto a library avatar (sets model_url): low-res still + watertight except the mouth, Mixamo rig + speech/idle face morphs, upscaled still painted on the TRELLIS charts. Persist the avatar first (avatar_create / avatar_update) so there is at least one still. Pass imageUrl plus avatarId (existing) or name (create). Returns a running jobId to poll with mcp_job_status (tool editor_generate_mesh). Next: editor_add_presenter with avatarCustomGlbUrl.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				imageUrl: { type: "string" },
				avatarId: { type: "string" },
				name: { type: "string" },
				photoName: { type: "string" },
			},
			required: ["imageUrl"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const out = await startAvatarMeshGeneration({
					userId: ctx.userId,
					imageUrl: args.imageUrl,
					avatarId: args.avatarId,
					name: args.name,
					photoName: args.photoName,
					idempotencyKey: idempotencyKeyOf(args),
				});
				if (out.status === "running") {
					const { nextStepPollJob } = await import("../workflow");
					return { ...out, nextStep: nextStepPollJob(out.jobId, "editor_generate_mesh") };
				}
				return out;
			} catch (e) {
				if (e instanceof AvatarAccessError || e instanceof McpToolError) {
					throw e instanceof McpToolError
						? e
						: new McpToolError(e.message, e.status);
				}
				throw new McpToolError(
					e instanceof Error ? e.message : "Character mesh generation failed",
					400,
				);
			}
		},
	},
];
