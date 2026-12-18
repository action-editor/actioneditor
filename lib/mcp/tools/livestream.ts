/**
 * lib/mcp/tools/livestream.ts — OBS playlist tools (all users) + support@ RTMP sidecar.
 */

import { requireLivestreamAdmin } from "@/lib/livestream/admin";
import {
	appendPlaylistItems,
	bumpSkip,
	createPlaylist,
	deletePlaylist,
	getPlaylistForUser,
	getUserState,
	listPlaylistItems,
	listPlaylists,
	removePlaylistItemsById,
	reorderPlaylistItemIds,
	replacePlaylistItems,
	resolvePlaylistId,
	syncPayload,
	updatePlaylistMeta,
	upsertUserState,
	videoUrlForQueueItem,
} from "@/lib/livestream/playlists";
import { mintObsPlayerUrl } from "@/lib/livestream/obs-player-auth";
import {
	mintLiveAuthorizeUrl,
	postStreamControl,
} from "@/lib/livestream/worker";
import {
	McpToolError,
	NEXT_STEP_SCHEMA,
	optBool,
	optNumber,
	optString,
	reqString,
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
} from "../types";

const LIVESTREAM_DOC = "action-editor://skills/livestream";

function nextStatus() {
	return {
		workflow: "livestream" as const,
		step: 1,
		label: "Check livestream_status (mode, playhead, RTMP)",
		tool: "livestream_status",
		args: {},
		workflowDoc: LIVESTREAM_DOC,
	};
}

function nextGet(playlistId?: string) {
	return {
		workflow: "livestream" as const,
		step: 2,
		label: "Confirm order with livestream_playlist_get",
		tool: "livestream_playlist_get",
		args: playlistId ? { playlistId } : {},
		workflowDoc: LIVESTREAM_DOC,
	};
}

function appBaseUrl(): string {
	return (
		process.env.WORKER_APP_BASE_URL ||
		process.env.PUBLIC_APP_URL ||
		process.env.PUBLIC_SITE_URL ||
		"http://localhost:3000"
	);
}

async function gate(ctx: McpToolContext) {
	await requireLivestreamAdmin(ctx);
}

function control(
	ctx: McpToolContext,
	path: string,
	body?: Record<string, unknown> | null,
	method: "GET" | "POST" = "POST",
) {
	return postStreamControl(path, body, ctx.userId, method);
}

function reqStringArray(args: Record<string, unknown>, key: string): string[] {
	const v = args[key];
	if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string" || !x.trim())) {
		throw new McpToolError(`"${key}" (string[]) is required`);
	}
	return v.map((x) => String(x).trim());
}

async function pushSync(
	ctx: McpToolContext,
	playlistId: string,
	extra: Record<string, unknown> = {},
) {
	const payload = await syncPayload(ctx, playlistId);
	return control(ctx, "/control/stream/sync", { ...payload, ...extra });
}

const RTMP_BLOCK: JsonSchemaNode = {
	type: "object",
	properties: {
		ingestHost: { type: ["string", "null"] },
		key: { type: ["string", "null"] },
		keyConfigured: { type: "boolean" },
		playbackUrl: { type: ["string", "null"] },
		platform: { type: ["string", "null"] },
	},
};

const STATUS_OUT: JsonSchemaNode = {
	type: "object",
	properties: {
		live: { type: "boolean" },
		mode: { type: "string" },
		activePlaylistId: { type: ["string", "null"] },
		nowPlaying: { type: ["string", "null"] },
		playheadSec: { type: "number" },
		speakQueue: { type: "array", items: { type: "object", additionalProperties: true } },
		gpuMode: { type: "string" },
		rtmp: RTMP_BLOCK,
		nextStep: NEXT_STEP_SCHEMA,
	},
	additionalProperties: true,
};

export const livestreamTools: ToolDef[] = [
	{
		name: "livestream_status",
		description:
			"Livestream sidecar status for the support box: live flag, playlist vs live compositor, active playlist, now playing, playheadSec, GPU mode, speak queue, and the RTMP ingest block (including the stream key). Support@ only. Read action-editor://skills/livestream first.",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: STATUS_OUT,
		async handler(_args, ctx) {
			await gate(ctx);
			const status = await control(ctx, "/control/stream/status", null, "GET");
			return { ...status, nextStep: nextStatus() };
		},
	},
	{
		name: "livestream_start",
		description:
			"Start a livestream on the livestream worker (LIVESTREAM_WORKER_URL). mode=live runs the compositor there. mode=playlist plays finished MP4s there. It does not run on Clore. Support@ only.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				mode: { type: "string", enum: ["playlist", "live"] },
				playlistId: { type: "string" },
				templateId: { type: "string" },
				pipelineId: { type: "string" },
			},
			required: ["mode"],
		},
		outputSchema: STATUS_OUT,
		async handler(args, ctx) {
			await gate(ctx);
			const mode = reqString(args, "mode");
			if (mode !== "playlist" && mode !== "live") {
				throw new McpToolError('mode must be "playlist" or "live"', 400);
			}
			const playlistId = optString(args, "playlistId");
			const templateId = optString(args, "templateId");
			const pipelineId = optString(args, "pipelineId");
			if (templateId) await upsertUserState(ctx, { live_template_id: templateId });
			let sync: Record<string, unknown> | undefined;
			if (mode === "playlist") {
				const id = playlistId ?? (await getUserState(ctx))?.active_playlist_id;
				if (id) {
					await upsertUserState(ctx, { active_playlist_id: id as string });
					sync = await syncPayload(ctx, id as string);
				}
			}
			const authorizeUrl =
				mode === "live"
					? mintLiveAuthorizeUrl({
							userId: ctx.userId,
							pipelineId: pipelineId ?? null,
						})
					: undefined;
			const status = await control(ctx, "/control/stream/start", {
				mode,
				playlistId: playlistId ?? null,
				templateId: templateId ?? null,
				pipelineId: pipelineId ?? null,
				userId: ctx.userId,
				authorizeUrl,
				...(sync ?? {}),
			});
			return { ...status, nextStep: nextStatus() };
		},
	},
	{
		name: "livestream_stop",
		description:
			"Stop outbound RTMP and the current publisher (file ffmpeg or live page). mediaMTX may stay down until the next start. Support@ only.",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: STATUS_OUT,
		async handler(_args, ctx) {
			await gate(ctx);
			const status = await control(ctx, "/control/stream/stop", {});
			return { ...status, nextStep: nextStatus() };
		},
	},
	{
		name: "livestream_playlists",
		description:
			"List this user's named livestream playlists (id, name, itemCount, active, enabled, loop, canvasRatio). Membership is settings.items (sources and template groups) for the OBS Browser Source player. Does not use a GPU box.",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: {
			type: "object",
			properties: {
				playlists: { type: "array", items: { type: "object", additionalProperties: true } },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["playlists"],
		},
		async handler(_args, ctx) {
			return {
				playlists: await listPlaylists(ctx),
				nextStep: {
					workflow: "livestream",
					step: 2,
					label: "Add sources or template groups with livestream_playlist_add",
					tool: "livestream_playlist_add",
					args: {},
					workflowDoc: LIVESTREAM_DOC,
				},
			};
		},
	},
	{
		name: "livestream_playlist_create",
		description:
			"Create an OBS livestream playlist. Name defaults to Livestream 1, Livestream 2, … if omitted or generic (New Livestream, stream-probe). Starts Off (OBS player idles at ~60s) unless enabled:true; livestream_playlist_set enabled:true turns it on later. canvasRatio is any w:h; optional canvasWidth/canvasHeight set a custom pixel size. loop:false requires an endItem bumper later. Does not start a GPU box.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string" },
				loop: { type: "boolean", default: true },
				enabled: { type: "boolean", default: false },
				canvasRatio: { type: "string", default: "16:9" },
				canvasWidth: { type: "number" },
				canvasHeight: { type: "number" },
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				playlistId: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["playlistId"],
		},
		async handler(args, ctx) {
			const name = optString(args, "name") || "New Livestream";
			const loop = optBool(args, "loop") ?? true;
			const canvasRatio = optString(args, "canvasRatio");
			const playlistId = await createPlaylist(ctx, name, {
				loop,
				canvasRatio: canvasRatio || undefined,
				canvasWidth:
					typeof args.canvasWidth === "number" ? args.canvasWidth : undefined,
				canvasHeight:
					typeof args.canvasHeight === "number" ? args.canvasHeight : undefined,
			});
			const enabled = optBool(args, "enabled");
			if (enabled === true) {
				await updatePlaylistMeta(ctx, playlistId, { enabled: true });
			}
			return {
				playlistId,
				nextStep: {
					workflow: "livestream",
					step: 2,
					label: "Add sources or template groups with livestream_playlist_add",
					tool: "livestream_playlist_add",
					args: { playlistId },
					workflowDoc: LIVESTREAM_DOC,
				},
			};
		},
	},
	{
		name: "livestream_playlist_delete",
		description: "Delete a named livestream playlist.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { playlistId: { type: "string" } },
			required: ["playlistId"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			required: ["ok"],
		},
		async handler(args, ctx) {
			await deletePlaylist(ctx, reqString(args, "playlistId"));
			return { ok: true, nextStep: nextGet() };
		},
	},
	{
		name: "livestream_playlist_switch",
		description:
			"Select which playlist the editor/MCP treat as current. Does not change an already-open OBS Browser Source URL (that token is playlist-scoped). Does not call a GPU worker.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { playlistId: { type: "string" } },
			required: ["playlistId"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			additionalProperties: true,
		},
		async handler(args, ctx) {
			const playlistId = reqString(args, "playlistId");
			await getPlaylistForUser(ctx, playlistId);
			await upsertUserState(ctx, { active_playlist_id: playlistId });
			return { ok: true, playlistId, nextStep: nextGet(playlistId) };
		},
	},
	{
		name: "livestream_playlist_get",
		description:
			"Ordered playlist items (id, kind, name, pipelineId, groupId, fileId, url, rowCount, missing). A template_group plays every merge row at canvasRatio. Reads Supabase only.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { playlistId: { type: "string" } },
			required: ["playlistId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				playlistId: { type: "string" },
				items: { type: "array", items: { type: "object", additionalProperties: true } },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["playlistId", "items"],
		},
		async handler(args, ctx) {
			const playlistId = reqString(args, "playlistId");
			const pl = await getPlaylistForUser(ctx, playlistId);
			return {
				playlistId,
				name: pl.name,
				loop: pl.parsed.loop,
				enabled: pl.parsed.enabled,
				restartEveryHours: pl.parsed.restartEveryHours,
				liveStartedAt: pl.parsed.liveStartedAt,
				sessionEpoch: pl.parsed.sessionEpoch,
				idleImageUrl: pl.parsed.idleImageUrl,
				idleImageName: pl.parsed.idleImageName,
				canvasRatio: pl.parsed.canvasRatio,
				canvasWidth: pl.parsed.canvasWidth ?? null,
				canvasHeight: pl.parsed.canvasHeight ?? null,
				endItem: pl.parsed.endItem,
				playhead: pl.playhead,
				items: await listPlaylistItems(ctx, playlistId),
				nextStep: {
					workflow: "livestream",
					step: 3,
					label: "Mint an OBS Browser Source URL with livestream_obs_link",
					tool: "livestream_obs_link",
					args: { playlistId },
					workflowDoc: LIVESTREAM_DOC,
				},
			};
		},
	},
	{
		name: "livestream_playlist_set",
		description:
			"Replace membership and/or name, canvasRatio (any w:h — 16:9, 9:16, 1:1, 4:5, 16:10, …), optional canvasWidth/canvasHeight pixels, loop, endItem, enabled (Off idles the OBS player at ~60s), idleImageUrl (HTTPS still shown while Off), restartEveryHours (24 default, null to disable), restart:true to reload the player now. items[] are {kind:source|template_group,...}. loop:false requires endItem. Does not call a worker.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				playlistId: { type: "string" },
				items: { type: "array", items: { type: "object", additionalProperties: true } },
				name: { type: "string" },
				canvasRatio: { type: "string" },
				canvasWidth: { type: "number" },
				canvasHeight: { type: "number" },
				loop: { type: "boolean" },
				enabled: { type: "boolean" },
				restartEveryHours: { type: ["number", "null"] },
				restart: { type: "boolean" },
				idleImageUrl: { type: ["string", "null"] },
				idleImageName: { type: ["string", "null"] },
				endItem: { type: ["object", "null"], additionalProperties: true },
			},
			required: ["playlistId"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const playlistId = reqString(args, "playlistId");
			if (
				args.name !== undefined ||
				args.canvasRatio !== undefined ||
				args.canvasWidth !== undefined ||
				args.canvasHeight !== undefined ||
				args.loop !== undefined ||
				args.enabled !== undefined ||
				args.restartEveryHours !== undefined ||
				args.restart === true ||
				args.idleImageUrl !== undefined ||
				args.idleImageName !== undefined ||
				args.endItem !== undefined
			) {
				await updatePlaylistMeta(ctx, playlistId, {
					name: optString(args, "name"),
					canvasRatio: optString(args, "canvasRatio"),
					canvasWidth:
						args.canvasWidth === null
							? null
							: typeof args.canvasWidth === "number"
								? args.canvasWidth
								: undefined,
					canvasHeight:
						args.canvasHeight === null
							? null
							: typeof args.canvasHeight === "number"
								? args.canvasHeight
								: undefined,
					loop: optBool(args, "loop"),
					enabled: optBool(args, "enabled"),
					restartEveryHours:
						args.restartEveryHours === null
							? null
							: typeof args.restartEveryHours === "number"
								? args.restartEveryHours
								: undefined,
					restart: args.restart === true,
					idleImageUrl:
						args.idleImageUrl === null
							? null
							: typeof args.idleImageUrl === "string"
								? args.idleImageUrl
								: undefined,
					idleImageName:
						args.idleImageName === null
							? null
							: typeof args.idleImageName === "string"
								? args.idleImageName
								: undefined,
					endItem:
						args.endItem === null
							? null
							: args.endItem && typeof args.endItem === "object"
								? (args.endItem as never)
								: undefined,
				});
			}
			if (Array.isArray(args.items)) {
				await replacePlaylistItems(ctx, playlistId, args.items);
			}
			return { ok: true, nextStep: nextGet(playlistId) };
		},
	},
	{
		name: "livestream_playlist_add",
		description:
			"Append items: {kind:source, url|pipelineId+fileId, mediaKind?, durationSec?} (video, photo, or audio — photos default to 8s hold) or {kind:template_group, pipelineId, groupId}. Local files: account_upload_link first. Folders rejected. A template group plays every merge row.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				playlistId: { type: "string" },
				items: { type: "array", items: { type: "object", additionalProperties: true } },
			},
			required: ["playlistId", "items"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const playlistId = reqString(args, "playlistId");
			if (!Array.isArray(args.items) || args.items.length === 0) {
				throw new McpToolError('"items" (object[]) is required', 400);
			}
			await appendPlaylistItems(ctx, playlistId, args.items);
			return { ok: true, nextStep: nextGet(playlistId) };
		},
	},
	{
		name: "livestream_playlist_remove",
		description:
			"Remove by playlist item id (not pipeline group id). Removing the playing item bumps skip_epoch so OBS advances.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				playlistId: { type: "string" },
				itemIds: { type: "array", items: { type: "string" } },
			},
			required: ["playlistId", "itemIds"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const playlistId = reqString(args, "playlistId");
			await removePlaylistItemsById(ctx, playlistId, reqStringArray(args, "itemIds"));
			return { ok: true, nextStep: nextGet(playlistId) };
		},
	},
	{
		name: "livestream_playlist_reorder",
		description:
			"Same membership, new order (itemIds permutation). 409 if the set differs. Does not restart the current item.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				playlistId: { type: "string" },
				itemIds: { type: "array", items: { type: "string" } },
			},
			required: ["playlistId", "itemIds"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const playlistId = reqString(args, "playlistId");
			await reorderPlaylistItemIds(ctx, playlistId, reqStringArray(args, "itemIds"));
			return { ok: true, nextStep: nextGet(playlistId) };
		},
	},
	{
		name: "livestream_obs_link",
		description:
			"Mint the OBS Browser Source URL for a playlist (authorize hop + ot=). Paste into OBS; Facebook server/key stay in OBS Stream settings. Default 24h.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { playlistId: { type: "string" } },
			required: ["playlistId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				url: { type: "string" },
				expiresAt: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["url"],
		},
		async handler(args, ctx) {
			const playlistId = reqString(args, "playlistId");
			await getPlaylistForUser(ctx, playlistId);
			const minted = mintObsPlayerUrl({
				appBaseUrl: appBaseUrl(),
				userId: ctx.userId,
				playlistId,
			});
			return {
				...minted,
				nextStep: nextGet(playlistId),
			};
		},
	},
	{
		name: "livestream_skip",
		description:
			"Skip the current OBS playlist slot (bumps skip_epoch). Pass playlistId or uses the active playlist. Does not require a GPU box.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { playlistId: { type: "string" } },
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			additionalProperties: true,
		},
		async handler(args, ctx) {
			const playlistId = await resolvePlaylistId(ctx, optString(args, "playlistId"));
			const out = await bumpSkip(ctx, playlistId, { skip: true });
			return { ok: true, playhead: out.playhead, nextStep: nextGet(playlistId) };
		},
	},
	{
		name: "livestream_seek",
		description:
			"Seek the OBS playlist playhead (slot index and/or timeSec). Pass playlistId or uses the active playlist.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				playlistId: { type: "string" },
				index: { type: "number" },
				timeSec: { type: "number" },
			},
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, playheadSec: { type: "number" }, nextStep: NEXT_STEP_SCHEMA },
			additionalProperties: true,
		},
		async handler(args, ctx) {
			const playlistId = await resolvePlaylistId(ctx, optString(args, "playlistId"));
			const out = await bumpSkip(ctx, playlistId, {
				slotIndex: optNumber(args, "index"),
				timeSec: optNumber(args, "timeSec"),
			});
			return {
				ok: true,
				playheadSec: out.playhead.playheadSec,
				playhead: out.playhead,
				nextStep: nextGet(playlistId),
			};
		},
	},
	{
		name: "livestream_set_loop",
		description:
			"Set loop on a playlist (omit playlistId = active). loop:false requires an endItem bumper already on the playlist.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				playlistId: { type: "string" },
				loop: { type: "boolean" },
			},
			required: ["loop"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const loop = optBool(args, "loop");
			if (loop === undefined) throw new McpToolError('"loop" (boolean) is required', 400);
			const playlistId = await resolvePlaylistId(ctx, optString(args, "playlistId"));
			await updatePlaylistMeta(ctx, playlistId, { loop });
			return { ok: true, nextStep: nextGet(playlistId) };
		},
	},
	{
		name: "livestream_set_template",
		description:
			"Pick or swap the live-mode OpenReel template. Mid-stream swap reloads the compositor. Support@ only.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				templateId: { type: "string" },
				pipelineId: { type: "string" },
			},
			required: ["templateId"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, templateId: { type: "string" }, nextStep: NEXT_STEP_SCHEMA },
			required: ["ok"],
		},
		async handler(args, ctx) {
			await gate(ctx);
			const templateId = reqString(args, "templateId");
			await upsertUserState(ctx, { live_template_id: templateId });
			const out = await control(ctx, "/control/stream/template", {
				templateId,
				pipelineId: optString(args, "pipelineId"),
			});
			return { ok: true, templateId, ...out, nextStep: nextStatus() };
		},
	},
	{
		name: "livestream_set_idle",
		description:
			"Looping hold clip while playlist speak bakes (character sitting, bumper). Null clears to the color slate. Must already be a normalized MP4 on a queue row. Support@ only.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { queueItemId: { type: "string" } },
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await gate(ctx);
			const queueItemId = optString(args, "queueItemId") ?? null;
			let url: string | null = null;
			if (queueItemId) {
				const { data } = await ctx.supabase
					.from("pipeline_queue")
					.select("id, trimmed_video_url, source_video_url")
					.eq("id", queueItemId)
					.eq("user_id", ctx.userId)
					.maybeSingle();
				if (!data) throw new McpToolError("Queue item not found", 404);
				url = videoUrlForQueueItem(data);
				if (!url) throw new McpToolError("Idle clip has no video URL", 400);
			}
			await upsertUserState(ctx, { idle_queue_item_id: queueItemId });
			const out = await control(ctx, "/control/stream/idle", {
				queueItemId,
				url,
			});
			return { ok: true, ...out, nextStep: nextStatus() };
		},
	},
	{
		name: "livestream_captions",
		description:
			"Live-mode only. Same ops as editor_captions_io against the live template, then hot-reload the compositor. 409 in playlist mode. Support@ only.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string" },
				srt: { type: "string" },
				subtitleId: { type: "string" },
				text: { type: "string" },
				startTime: { type: "number" },
				endTime: { type: "number" },
				fontFamily: { type: "string" },
				fontSize: { type: "number" },
				color: { type: "string" },
				backgroundColor: { type: ["string", "null"] },
				fontWeight: { type: ["number", "string"] },
				outlineColor: { type: "string" },
				outlineWidth: { type: "number" },
				preset: { type: "string" },
			},
			required: ["op"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" }, nextStep: NEXT_STEP_SCHEMA },
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await gate(ctx);
			const out = await control(ctx, "/control/stream/captions", args);
			return { ok: true, ...out, nextStep: nextStatus() };
		},
	},
	{
		name: "livestream_speak",
		description:
			"Speak a turn on the livestream worker (LIVESTREAM_WORKER_URL). delivery=live mixes into the live compositor there. delivery=playlist keeps RTMP on the idle loop. It does not run on Clore. Support@ only.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				text: { type: "string" },
				voiceId: { type: "string" },
				delivery: { type: "string", enum: ["live", "playlist"] },
				lookaheadSec: { type: "number" },
				bargeIn: { type: "boolean" },
				presenter: { type: "boolean" },
				playlistId: { type: "string" },
				cutWhenReady: { type: "boolean" },
				templateId: { type: "string" },
			},
			required: ["text", "delivery"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				delivery: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await gate(ctx);
			const text = reqString(args, "text");
			const delivery = reqString(args, "delivery");
			if (delivery !== "live" && delivery !== "playlist") {
				throw new McpToolError('delivery must be "live" or "playlist"', 400);
			}
			const status = (await control(ctx, "/control/stream/status", null, "GET")) as {
				mode?: string;
			};
			if (delivery === "live") {
				if (status.mode !== "live") {
					throw new McpToolError("live speak requires livestreamMode=live", 409);
				}
				const turn = await control(ctx, "/control/stream/speak", {
					text,
					voiceId: optString(args, "voiceId"),
					delivery: "live",
					lookaheadSec: optNumber(args, "lookaheadSec"),
					bargeIn: optBool(args, "bargeIn") === true,
					userId: ctx.userId,
				});
				return { ok: true, delivery, turn, nextStep: nextStatus() };
			}
			if (status.mode === "live") {
				throw new McpToolError("playlist speak is blocked while the live compositor holds the GPU", 409);
			}
			await control(ctx, "/control/stream/speak", {
				delivery: "playlist",
				text,
				userId: ctx.userId,
			});
			const state = await getUserState(ctx);
			const templateId =
				optString(args, "templateId") || (state?.live_template_id as string | undefined);
			return {
				ok: true,
				delivery: "playlist",
				rendering: true,
				playlistId: optString(args, "playlistId") || state?.active_playlist_id,
				cutWhenReady: optBool(args, "cutWhenReady") === true,
				nextStep: {
					workflow: "livestream",
					step: 3,
					label:
						"Bake the talking take (generate_run or template_render_video), then livestream_playlist_add the new queue item",
					tool: templateId ? "template_render_video" : "generate_run",
					args: templateId
						? { templateId, script: text, voiceId: optString(args, "voiceId") }
						: {},
					remaining: "livestream_playlist_add → idle loop resumes",
					workflowDoc: LIVESTREAM_DOC,
				},
			};
		},
	},
	{
		name: "livestream_speak_queue",
		description:
			"Pending/playing/rendering speak turns (id, text, voiceId, delivery, status, queueItemId). Support@ only.",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: {
			type: "object",
			properties: {
				speakQueue: { type: "array", items: { type: "object", additionalProperties: true } },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["speakQueue"],
		},
		async handler(_args, ctx) {
			await gate(ctx);
			const out = await control(ctx, "/control/stream/speak-queue", null, "GET");
			return { speakQueue: out.speakQueue ?? [], nextStep: nextStatus() };
		},
	},
	{
		name: "livestream_speak_cancel",
		description:
			"Cancel one speak turn by id, or all not-yet-playing / not-yet-inserted turns. Support@ only.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string" } },
		},
		outputSchema: {
			type: "object",
			properties: { cancelled: { type: "number" }, nextStep: NEXT_STEP_SCHEMA },
			additionalProperties: true,
		},
		async handler(args, ctx) {
			await gate(ctx);
			const out = await control(ctx, "/control/stream/speak-cancel", {
				id: optString(args, "id"),
			});
			return { ...out, nextStep: nextStatus() };
		},
	},
];
