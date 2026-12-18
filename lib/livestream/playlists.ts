/**
 * User-owned livestream playlists. Membership is settings.items (OBS path).
 * livestream_playlist_items is leftover and not written by these helpers.
 */

import { McpToolError, type McpToolContext } from "@/lib/mcp/types";
import { type ItemBase, isPlaylistItemKind, renameItem, unknownItemKindMessage } from "./item-kinds";
import {
	addItems,
	advancePlayhead,
	applyEnabledChange,
	applyLivestreamRestart,
	assertLoopValid,
	defaultSettings,
	expandPlaylist,
	newItemId,
	parseIdleImageUrl,
	parseRestartEveryHours,
	parseSettings,
	playheadAfterRemove,
	removeItems,
	reorderItems,
	sourceItemInputValid,
	classifySourceMedia,
	parseDurationSec,
	parseMediaKind,
	tickLivestreamClock,
	DEFAULT_IMAGE_HOLD_SEC,
	isGenericLivestreamName,
	matchingRatioKey,
	nextLivestreamName,
	parseCanvasPx,
	parseCanvasRatio,
	playlistCanvasPixels,
	type ExpandedSlot,
	type MergeRowHint,
	type PlaylistItem,
	type PlaylistItemKind,
	type PlaylistPlayhead,
	type PlaylistSettings,
	type SourceMediaKind,
	type SourcePlaylistItem,
	type TemplateGroupPlaylistItem,
} from "./settings";

export {
	sameMembership,
	parseSettings,
	defaultSettings,
	expandPlaylist,
	advancePlayhead,
} from "./settings";
export type {
	PlaylistItem,
	PlaylistSettings,
	PlaylistPlayhead,
	ExpandedSlot,
} from "./settings";

export function videoUrlForQueueItem(row: {
	trimmed_video_url?: string | null;
	source_video_url?: string | null;
}): string | null {
	const trimmed = (row.trimmed_video_url ?? "").trim();
	if (trimmed) return trimmed;
	const source = (row.source_video_url ?? "").trim();
	return source || null;
}

type PlaylistRow = {
	id: string;
	user_id: string;
	name: string;
	loop: boolean;
	settings: unknown;
	now_playing_item_id: string | null;
	now_playing_slot_index: number;
	playhead_sec: number;
	skip_epoch: number;
	created_at?: string;
	updated_at?: string;
};

export type PlaylistRecord = PlaylistRow & {
	parsed: PlaylistSettings;
	playhead: PlaylistPlayhead;
};

function playheadFromRow(row: PlaylistRow): PlaylistPlayhead {
	return {
		nowPlayingItemId: row.now_playing_item_id,
		nowPlayingSlotIndex: Number(row.now_playing_slot_index) || 0,
		playheadSec: Number(row.playhead_sec) || 0,
		skipEpoch: Number(row.skip_epoch) || 0,
	};
}

function hydrate(row: PlaylistRow): PlaylistRecord {
	return {
		...row,
		parsed: parseSettings(row.settings, row.loop),
		playhead: playheadFromRow(row),
	};
}

const PLAYLIST_COLS =
	"id, user_id, name, loop, settings, now_playing_item_id, now_playing_slot_index, playhead_sec, skip_epoch, created_at, updated_at";

export async function getPlaylistForUser(
	ctx: McpToolContext,
	playlistId: string,
): Promise<PlaylistRecord> {
	const { data, error } = await ctx.supabase
		.from("livestream_playlists")
		.select(PLAYLIST_COLS)
		.eq("id", playlistId)
		.eq("user_id", ctx.userId)
		.maybeSingle();
	if (error) throw new McpToolError(error.message, 500);
	if (!data) throw new McpToolError("Playlist not found", 404);
	return hydrate(data as PlaylistRow);
}

export async function getUserState(ctx: McpToolContext) {
	const { data } = await ctx.supabase
		.from("livestream_user_state")
		.select("user_id, active_playlist_id, live_template_id, idle_queue_item_id")
		.eq("user_id", ctx.userId)
		.maybeSingle();
	return data;
}

export async function upsertUserState(
	ctx: McpToolContext,
	patch: {
		active_playlist_id?: string | null;
		live_template_id?: string | null;
		idle_queue_item_id?: string | null;
	},
) {
	const prev = await getUserState(ctx);
	const now = new Date().toISOString();
	const { error } = await ctx.supabase.from("livestream_user_state").upsert(
		{
			user_id: ctx.userId,
			active_playlist_id:
				patch.active_playlist_id !== undefined
					? patch.active_playlist_id
					: (prev?.active_playlist_id ?? null),
			live_template_id:
				patch.live_template_id !== undefined
					? patch.live_template_id
					: (prev?.live_template_id ?? null),
			idle_queue_item_id:
				patch.idle_queue_item_id !== undefined
					? patch.idle_queue_item_id
					: (prev?.idle_queue_item_id ?? null),
			updated_at: now,
		},
		{ onConflict: "user_id" },
	);
	if (error) throw new McpToolError(error.message, 500);
}

export async function listPlaylists(ctx: McpToolContext) {
	const { data: lists, error } = await ctx.supabase
		.from("livestream_playlists")
		.select(PLAYLIST_COLS)
		.eq("user_id", ctx.userId)
		.order("updated_at", { ascending: false });
	if (error) throw new McpToolError(error.message, 500);
	const state = await getUserState(ctx);
	return (lists ?? []).map((raw) => {
		const p = hydrate(raw as PlaylistRow);
		return {
			id: p.id,
			name: p.name,
			loop: p.parsed.loop,
			canvasRatio: p.parsed.canvasRatio,
			enabled: p.parsed.enabled,
			itemCount: p.parsed.items.length,
			active: state?.active_playlist_id === p.id,
		};
	});
}

export async function createPlaylist(
	ctx: McpToolContext,
	name: string,
	opts?: {
		loop?: boolean;
		canvasRatio?: string;
		canvasWidth?: number;
		canvasHeight?: number;
	},
) {
	const settings = defaultSettings(opts?.loop !== false);
	if (opts?.canvasRatio) {
		const ratio = parseCanvasRatio(opts.canvasRatio);
		if (!ratio) {
			throw new McpToolError(
				'canvasRatio must be a preset (9:16, 4:5, 1:1, 16:9, …) or a custom "w:h"',
				400,
			);
		}
		settings.canvasRatio = ratio;
	}
	if (opts?.canvasWidth) settings.canvasWidth = parseCanvasPx(opts.canvasWidth);
	if (opts?.canvasHeight) settings.canvasHeight = parseCanvasPx(opts.canvasHeight);
	let resolvedName = name.trim();
	if (isGenericLivestreamName(resolvedName)) {
		const lists = await listPlaylists(ctx);
		resolvedName = nextLivestreamName(lists.map((p) => p.name));
	}
	const { data, error } = await ctx.supabase
		.from("livestream_playlists")
		.insert({
			user_id: ctx.userId,
			name: resolvedName,
			loop: settings.loop,
			settings,
		})
		.select("id")
		.single();
	if (error || !data) throw new McpToolError(error?.message ?? "create failed", 500);
	return data.id as string;
}

export async function deletePlaylist(ctx: McpToolContext, playlistId: string) {
	await getPlaylistForUser(ctx, playlistId);
	const { error } = await ctx.supabase
		.from("livestream_playlists")
		.delete()
		.eq("id", playlistId)
		.eq("user_id", ctx.userId);
	if (error) throw new McpToolError(error.message, 500);
}

export async function savePlaylistSettings(
	ctx: McpToolContext,
	playlistId: string,
	settings: PlaylistSettings,
	playhead?: Partial<PlaylistPlayhead>,
	name?: string,
) {
	try {
		assertLoopValid(settings);
	} catch (e) {
		throw new McpToolError(e instanceof Error ? e.message : "invalid settings", 400);
	}
	const patch: Record<string, unknown> = {
		settings,
		loop: settings.loop,
		updated_at: new Date().toISOString(),
	};
	if (name !== undefined) patch.name = name;
	if (playhead) {
		if (playhead.nowPlayingItemId !== undefined) {
			patch.now_playing_item_id = playhead.nowPlayingItemId;
		}
		if (playhead.nowPlayingSlotIndex !== undefined) {
			patch.now_playing_slot_index = playhead.nowPlayingSlotIndex;
		}
		if (playhead.playheadSec !== undefined) {
			patch.playhead_sec = playhead.playheadSec;
		}
		if (playhead.skipEpoch !== undefined) {
			patch.skip_epoch = playhead.skipEpoch;
		}
	}
	const { error } = await ctx.supabase
		.from("livestream_playlists")
		.update(patch)
		.eq("id", playlistId)
		.eq("user_id", ctx.userId);
	if (error) throw new McpToolError(error.message, 500);
}

export async function updatePlaylistMeta(
	ctx: McpToolContext,
	playlistId: string,
	patch: {
		name?: string;
		canvasRatio?: string;
		canvasWidth?: number | null;
		canvasHeight?: number | null;
		loop?: boolean;
		endItem?: PlaylistItem | null;
		enabled?: boolean;
		restartEveryHours?: number | null;
		restart?: boolean;
		idleImageUrl?: string | null;
		idleImageName?: string | null;
	},
) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	let endItem = pl.parsed.endItem;
	if (patch.endItem !== undefined) {
		if (patch.endItem === null) endItem = null;
		else {
			const parsed = await assertIncomingItems(ctx, [patch.endItem]);
			endItem = parsed[0] ?? null;
		}
	}
	const ratio =
		patch.canvasRatio !== undefined
			? parseCanvasRatio(patch.canvasRatio)
			: pl.parsed.canvasRatio;
	if (patch.canvasRatio !== undefined && !ratio) {
		throw new McpToolError(
			'canvasRatio must be a preset (9:16, 4:5, 1:1, 16:9, …) or a custom "w:h"',
			400,
		);
	}
	let next: PlaylistSettings = {
		...pl.parsed,
		canvasRatio: ratio ?? pl.parsed.canvasRatio,
		canvasWidth:
			patch.canvasWidth === null
				? undefined
				: patch.canvasWidth !== undefined
					? parseCanvasPx(patch.canvasWidth)
					: pl.parsed.canvasWidth,
		canvasHeight:
			patch.canvasHeight === null
				? undefined
				: patch.canvasHeight !== undefined
					? parseCanvasPx(patch.canvasHeight)
					: pl.parsed.canvasHeight,
		loop: patch.loop ?? pl.parsed.loop,
		endItem,
		restartEveryHours:
			patch.restartEveryHours === undefined
				? pl.parsed.restartEveryHours
				: parseRestartEveryHours(patch.restartEveryHours, null),
		idleImageUrl:
			patch.idleImageUrl === undefined
				? pl.parsed.idleImageUrl
				: parseIdleImageUrl(patch.idleImageUrl),
		idleImageName:
			patch.idleImageUrl === null
				? null
				: patch.idleImageName === undefined
					? pl.parsed.idleImageName
					: patch.idleImageName?.trim() || null,
	};
	let playhead: PlaylistPlayhead | undefined;
	if (patch.enabled !== undefined) {
		next = applyEnabledChange(next, patch.enabled);
	}
	if (patch.restart) {
		const restarted = applyLivestreamRestart(next, pl.playhead);
		next = restarted.settings;
		playhead = restarted.playhead;
	}
	await savePlaylistSettings(ctx, playlistId, next, playhead, patch.name);
	return getPlaylistForUser(ctx, playlistId);
}

export async function syncLivestreamClock(
	ctx: McpToolContext,
	pl: PlaylistRecord,
): Promise<PlaylistRecord> {
	const tick = tickLivestreamClock(pl.parsed, pl.playhead);
	if (!tick.changed) return pl;
	await savePlaylistSettings(ctx, pl.id, tick.settings, tick.playhead);
	return { ...pl, parsed: tick.settings, playhead: tick.playhead };
}

async function groupKind(
	ctx: McpToolContext,
	pipelineId: string,
	groupId: string,
): Promise<{
	kind: string | undefined;
	name: string;
	rows: MergeRowHint[];
	templatesByRatio: Record<string, string>;
}> {
	const { data, error } = await ctx.supabase
		.from("pipeline_configs")
		.select("id, user_id, generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	if (error) throw new McpToolError(error.message, 500);
	if (!data) throw new McpToolError(`Pipeline ${pipelineId} not found`, 404);
	if ((data.user_id as string) !== ctx.userId) {
		throw new McpToolError(`Pipeline ${pipelineId} not found`, 404);
	}
	const gen = (data.generation_settings ?? {}) as {
		bulkGenerate?: { groups?: Array<Record<string, unknown>> };
	};
	const group = (gen.bulkGenerate?.groups ?? []).find(
		(g) => String(g.id) === groupId,
	);
	if (!group) throw new McpToolError(`Template group ${groupId} not found`, 404);
	if (group.kind === "folder") {
		throw new McpToolError("Folders cannot be added to a livestream playlist", 400);
	}
	const merge = group.mergeData as
		| { rows?: Array<{ id?: string; ignored?: boolean; values?: Record<string, string> }> }
		| undefined;
	const rows: MergeRowHint[] = (merge?.rows ?? [])
		.filter((r) => !r.ignored)
		.map((r, i) => ({
			id: String(r.id ?? i),
			title:
				r.values?.HEADLINE ||
				r.values?.TITLE ||
				r.values?.CLIP_TITLE ||
				`Row ${i + 1}`,
			ignored: r.ignored,
		}));
	const templatesByRatio = (group.templatesByRatio ?? {}) as Record<string, string>;
	return {
		kind: typeof group.kind === "string" ? group.kind : "video",
		name: typeof group.name === "string" ? group.name : "Group",
		rows,
		templatesByRatio,
	};
}

/** One row of the drawer's list (local-playlist.ts answers the same fields for a playlist in this browser). */
export interface PlaylistItemRow {
	id: string;
	kind: PlaylistItemKind;
	name: string | null;
	position: number;
	pipelineId: string | null;
	groupId: string | null;
	fileId: string | null;
	url: string | null;
	mediaKind: SourceMediaKind | null;
	durationSec: number | null;
	localGroupId: string | null;
	rowCount: number;
	missing: boolean;
	assignedRatios: string[];
	templateId: string | null;
	previewUrl: string | null;
	mismatch: boolean;
	canvasRatio: string;
}

/** What convertPlaylistItem answers: the item now has a template at the playlist's canvas. */
export interface ConvertItemResult {
	ok: true;
	already?: boolean;
	templateId?: string;
	localGroupId?: string;
	canvasRatio?: string;
}

interface AccountItemOp {
	ctx: McpToolContext;
	pl: PlaylistRecord;
	playlistId: string;
}

/**
 * What a kind of item does in an account playlist: the parts that need the
 * account's pipelines, templates and queue. The parts every playlist shares
 * (reading a stored item, the play order, a rename) are in ./item-kinds.ts,
 * and a playlist saved in a browser answers these from that browser
 * (LOCAL_ITEM_KINDS in ./local-playlist.ts). The functions below look a kind
 * up here and do not branch on it.
 */
interface AccountItemKind<I extends PlaylistItem> {
	/** An item as a person or a tool sends it. Throws a McpToolError whose message is for the caller. */
	parseIncoming(o: Record<string, unknown>, base: ItemBase, ctx: McpToolContext): Promise<I>;
	/**
	 * Its merge rows, or null for a kind that has none. `groups` are the
	 * playlist's own copies of groups. A rejection marks the item missing.
	 */
	mergeRows(item: I, groups: PlaylistSettings["groups"], ctx: McpToolContext): Promise<MergeRowHint[]> | null;
	/** Its row in the drawer's list. */
	listRow(
		item: I,
		position: number,
		at: {
			ctx: McpToolContext;
			pl: PlaylistRecord;
			rows: Record<string, MergeRowHint[]>;
			missing: Set<string>;
			canvas: string;
			previewItemId: string | null;
		},
	): Promise<PlaylistItemRow>;
	/** One play of it, as the player and the worker need it. */
	playSlot(item: I, slot: ExpandedSlot, at: { ctx: McpToolContext; pl: PlaylistRecord }): Promise<ResolvedSlot>;
	/** Give it a template at the playlist's canvas (Convert in the drawer). */
	convert(item: I, op: AccountItemOp): Promise<ConvertItemResult>;
	/** Copy its group into the playlist so it can be edited apart from the pipeline. Absent: the kind has no group. */
	fork?(item: I, op: AccountItemOp): Promise<{ localGroupId: string; templatesByRatio: Record<string, string> }>;
}

/** Typed by kind: a kind added to PlaylistItemKind does not compile until it is here. */
const ACCOUNT_ITEM_KINDS: { [K in PlaylistItemKind]: AccountItemKind<Extract<PlaylistItem, { kind: K }>> } = {
	source: {
		async parseIncoming(o, { id, name }) {
			const mediaKind =
				parseMediaKind(o.mediaKind) ??
				classifySourceMedia(name ?? "", typeof o.url === "string" ? o.url : "");
			const durationSec =
				parseDurationSec(o.durationSec) ??
				(mediaKind === "image" ? DEFAULT_IMAGE_HOLD_SEC : undefined);
			const item: SourcePlaylistItem = {
				id,
				kind: "source",
				name,
				pipelineId: typeof o.pipelineId === "string" ? o.pipelineId : null,
				fileId: typeof o.fileId === "string" ? o.fileId : null,
				url: typeof o.url === "string" ? o.url : null,
				mediaKind,
				durationSec,
			};
			if (!sourceItemInputValid(item)) {
				throw new McpToolError(
					'source item needs url or pipelineId+fileId (use account_upload_link for local files)',
					400,
				);
			}
			if (item.url && !/^https:\/\//i.test(item.url)) {
				throw new McpToolError("source url must be https", 400);
			}
			return item;
		},
		mergeRows: () => null,
		async listRow(item, position, { canvas }) {
			return {
				id: item.id,
				kind: item.kind,
				name: item.name ?? null,
				position,
				pipelineId: item.pipelineId ?? null,
				groupId: null,
				fileId: item.fileId ?? null,
				url: item.url ?? null,
				mediaKind: item.mediaKind ?? null,
				durationSec: item.durationSec ?? null,
				localGroupId: null,
				rowCount: 1,
				missing: !sourceItemInputValid(item),
				assignedRatios: [],
				templateId: null,
				previewUrl: item.url ?? null,
				mismatch: false,
				canvasRatio: canvas,
			};
		},
		async playSlot(item, slot, { ctx }) {
			let url = (item.url ?? "").trim() || null;
			if (!url && item.pipelineId && item.fileId) {
				url = await resolveSourceKitUrl(ctx, item.pipelineId, item.fileId);
			}
			return {
				...slot,
				mode: "source",
				url,
				templateId: null,
				missing: !url,
				mediaKind:
					item.mediaKind ?? classifySourceMedia(item.name ?? "", url ?? ""),
				durationSec:
					item.durationSec ??
					(item.mediaKind === "image" ||
					classifySourceMedia(item.name ?? "", url ?? "") === "image"
						? DEFAULT_IMAGE_HOLD_SEC
						: null),
			};
		},
		/** A video or a photo becomes a one-clip template in a group of the playlist's own. */
		async convert(item, { ctx, pl, playlistId }) {
			const canvas = pl.parsed.canvasRatio;
			const pixels = playlistCanvasPixels(pl.parsed);
			let url = (item.url ?? "").trim();
			if (!url && item.pipelineId && item.fileId) {
				url = (await resolveSourceKitUrl(ctx, item.pipelineId, item.fileId)) ?? "";
			}
			if (!url) throw new McpToolError("Source has no URL to convert", 400);
			const mediaKind = item.mediaKind ?? classifySourceMedia(item.name ?? "", url);
			if (mediaKind === "audio") {
				throw new McpToolError(
					"Audio stays a source — convert is for video and photos",
					400,
				);
			}
			const { createTemplateForUser } = await import(
				"@/lib/editor/template-routes"
			);
			const { newTemplateGroupId } = await import(
				"@/lib/bulk-generate/template-groups"
			);
			const localId = newTemplateGroupId();
			const hold = item.durationSec ?? (mediaKind === "image" ? DEFAULT_IMAGE_HOLD_SEC : 8);
			const created = await createTemplateForUser(ctx.userId, {
				name: `${item.name ?? "Source"} ${canvas}`,
				kind: "master",
				pipelineId: item.pipelineId ?? null,
				templateGroupId: localId,
				edit: {
					timeline: {
						background: "#000000",
						tracks: [
							{
								clips: [
									{
										asset: {
											type: mediaKind === "image" ? "image" : "video",
											src: url,
										},
										start: 0,
										length: hold,
										fit: "contain",
									},
								],
							},
						],
					},
					output: { format: "mp4", fps: 30, size: pixels },
				},
			});
			if (!created.ok || !created.data || typeof (created.data as { id?: string }).id !== "string") {
				throw new McpToolError(created.ok === false ? created.error : "create failed", 500);
			}
			const templateId = (created.data as { id: string }).id;
			const group = {
				id: localId,
				name: item.name ?? "Livestream group",
				kind: "video",
				templatesByRatio: { [canvas]: templateId },
			};
			const nextItems = pl.parsed.items.map((i) =>
				i.id === item.id
					? {
							id: item.id,
							kind: "template_group" as const,
							name: group.name,
							pipelineId: item.pipelineId || localId,
							groupId: localId,
							localGroupId: localId,
						}
					: i,
			);
			await savePlaylistSettings(ctx, playlistId, {
				...pl.parsed,
				items: nextItems,
				groups: { ...pl.parsed.groups, [localId]: group },
			});
			return { ok: true, templateId, localGroupId: localId, canvasRatio: canvas };
		},
	},
	template_group: {
		async parseIncoming(o, { id, name }, ctx) {
			const pipelineId = typeof o.pipelineId === "string" ? o.pipelineId.trim() : "";
			const groupId = typeof o.groupId === "string" ? o.groupId.trim() : "";
			if (!pipelineId || !groupId) {
				throw new McpToolError("template_group requires pipelineId and groupId", 400);
			}
			const meta = await groupKind(ctx, pipelineId, groupId);
			return {
				id,
				kind: "template_group",
				name: name || meta.name,
				pipelineId,
				groupId,
				localGroupId:
					typeof o.localGroupId === "string" ? o.localGroupId : null,
			};
		},
		mergeRows(item, groups, ctx) {
			if (item.localGroupId && groups[item.localGroupId]) {
				const g = groups[item.localGroupId] as {
					name?: string;
					mergeData?: { rows?: Array<{ id?: string; ignored?: boolean; values?: Record<string, string> }> };
				};
				return Promise.resolve(
					(g.mergeData?.rows ?? [])
						.filter((r) => !r.ignored)
						.map((r, i) => ({
							id: String(r.id ?? i),
							title:
								r.values?.HEADLINE ||
								r.values?.TITLE ||
								item.name ||
								`Row ${i + 1}`,
						})),
				);
			}
			return groupKind(ctx, item.pipelineId, item.groupId).then((meta) => meta.rows);
		},
		async listRow(item, position, { ctx, pl, rows, missing, canvas, previewItemId }) {
			let assignedRatios: string[] = [];
			let templateId: string | null = null;
			let previewUrl: string | null = null;
			if (item.localGroupId && pl.parsed.groups[item.localGroupId]) {
				const g = pl.parsed.groups[item.localGroupId] as {
					templatesByRatio?: Record<string, string>;
				};
				assignedRatios = Object.entries(g.templatesByRatio ?? {})
					.filter(([, id]) => !!id?.trim())
					.map(([r]) => r);
				const hit = matchingRatioKey(assignedRatios, canvas);
				templateId = (hit && g.templatesByRatio?.[hit]?.trim()) || null;
			} else {
				try {
					const meta = await groupKind(ctx, item.pipelineId, item.groupId);
					assignedRatios = Object.entries(meta.templatesByRatio)
						.filter(([, id]) => !!id?.trim())
						.map(([r]) => r);
					const hit = matchingRatioKey(assignedRatios, canvas);
					templateId = (hit && meta.templatesByRatio[hit]?.trim()) || null;
				} catch {
					assignedRatios = [];
				}
			}
			const mismatch =
				assignedRatios.length > 0 && !matchingRatioKey(assignedRatios, canvas);
			if (item.pipelineId && previewItemId === item.id) {
				previewUrl = await findBakedMp4(
					ctx,
					item.pipelineId,
					item.groupId,
					canvas,
					null,
				);
			}
			return {
				id: item.id,
				kind: item.kind,
				name: item.name ?? null,
				position,
				pipelineId: item.pipelineId,
				groupId: item.groupId,
				fileId: null,
				url: null,
				mediaKind: null,
				durationSec: null,
				localGroupId: item.localGroupId ?? null,
				rowCount: Math.max(1, rows[item.id]?.length ?? 1),
				missing: missing.has(item.id),
				assignedRatios,
				templateId,
				previewUrl,
				mismatch,
				canvasRatio: canvas,
			};
		},
		async playSlot(item, slot, { ctx, pl }) {
			const baked = await findBakedMp4(
				ctx,
				item.pipelineId,
				item.groupId,
				pl.parsed.canvasRatio,
				slot.rowIndex,
			);
			const templateId = await templateIdForGroup(
				ctx,
				item,
				pl.parsed,
				pl.parsed.canvasRatio,
			);
			return {
				...slot,
				mode: baked ? "mp4" : "preview",
				url: baked,
				templateId,
				missing: !baked && !templateId,
			};
		},
		/** A group gets a template at the playlist's canvas: in its own copy when it has one, else on the pipeline. */
		async convert(item, { ctx, pl, playlistId }) {
			const canvas = pl.parsed.canvasRatio;
			const pixels = playlistCanvasPixels(pl.parsed);
			if (item.localGroupId && pl.parsed.groups[item.localGroupId]) {
				const g = pl.parsed.groups[item.localGroupId] as {
					name?: string;
					templatesByRatio?: Record<string, string>;
				};
				const byRatio = g.templatesByRatio ?? {};
				if (byRatio[canvas]?.trim()) {
					return { ok: true, already: true };
				}
				const fromId =
					Object.values(byRatio).find((id) => !!id?.trim())?.trim() ?? "";
				if (!fromId) throw new McpToolError("Group has no template to convert", 400);
				const { cloneTemplateForUser, patchTemplateForUser } = await import(
					"@/lib/editor/template-routes"
				);
				const cloned = await cloneTemplateForUser(ctx.userId, fromId, {
					name: `${g.name ?? item.name ?? "Group"} ${canvas}`,
					kind: "fork",
					parentTemplateId: fromId,
					pipelineId: item.pipelineId,
					templateGroupId: item.localGroupId,
				});
				if (!cloned.ok || !cloned.data || typeof (cloned.data as { id?: string }).id !== "string") {
					throw new McpToolError("Could not clone template", 500);
				}
				const newId = (cloned.data as { id: string }).id;
				const edit = ((cloned.data as { edit?: Record<string, unknown> }).edit ?? {}) as {
					output?: Record<string, unknown>;
				};
				await patchTemplateForUser(ctx.userId, newId, {
					edit: {
						...((cloned.data as { edit?: Record<string, unknown> }).edit ?? {}),
						output: {
							...(edit.output ?? {}),
							format: (edit.output?.format as string) ?? "mp4",
							size: pixels,
						},
					},
				});
				const next = {
					...pl.parsed,
					groups: {
						...pl.parsed.groups,
						[item.localGroupId]: {
							...g,
							templatesByRatio: { ...byRatio, [canvas]: newId },
						},
					},
				};
				await savePlaylistSettings(ctx, playlistId, next);
				return { ok: true, templateId: newId, canvasRatio: canvas };
			}
			const { adaptPipelineRatios } = await import(
				"@/lib/template/components/adapt-ratio"
			);
			const result = await adaptPipelineRatios({
				userId: ctx.userId,
				pipelineId: item.pipelineId,
				groupId: item.groupId,
				mode: "make",
				ratio: canvas,
			});
			return {
				ok: true,
				templateId: result.templatesByRatio?.[canvas],
				canvasRatio: canvas,
			};
		},
		async fork(item, { ctx, pl, playlistId }) {
			const { data } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings, user_id")
				.eq("id", item.pipelineId)
				.eq("user_id", ctx.userId)
				.maybeSingle();
			const groups =
				((data?.generation_settings as { bulkGenerate?: { groups?: Array<Record<string, unknown>> } })
					?.bulkGenerate?.groups) ?? [];
			const source = groups.find((g) => g.id === item.groupId);
			if (!source) throw new McpToolError("Template group not found", 404);
			const { cloneTemplateForUser } = await import(
				"@/lib/editor/template-routes"
			);
			const { newTemplateGroupId } = await import("@/lib/bulk-generate/template-groups");
			const localId = newTemplateGroupId();
			const byRatio = (source.templatesByRatio ?? {}) as Record<string, string>;
			const cloned: Record<string, string> = {};
			for (const [ratio, tid] of Object.entries(byRatio)) {
				if (!tid?.trim()) continue;
				const res = await cloneTemplateForUser(ctx.userId, tid, {
					name: `${typeof source.name === "string" ? source.name : "Group"} ${ratio} (livestream)`,
					kind: "fork",
					parentTemplateId: tid,
					pipelineId: item.pipelineId,
					templateGroupId: localId,
				});
				if (res.ok && res.data && typeof (res.data as { id?: string }).id === "string") {
					cloned[ratio] = (res.data as { id: string }).id;
				}
			}
			const copy = {
				...source,
				id: localId,
				name: `${typeof source.name === "string" ? source.name : "Group"} (livestream)`,
				templatesByRatio: cloned,
			};
			const nextItems = pl.parsed.items.map((i) =>
				i.id === item.id && i.kind === "template_group"
					? { ...i, localGroupId: localId, name: copy.name as string }
					: i,
			);
			const next = {
				...pl.parsed,
				items: nextItems,
				groups: { ...pl.parsed.groups, [localId]: copy },
			};
			await savePlaylistSettings(ctx, playlistId, next);
			return { localGroupId: localId, templatesByRatio: cloned };
		},
	},
};

function accountKindOf<I extends PlaylistItem>(item: I): AccountItemKind<I> {
	return ACCOUNT_ITEM_KINDS[item.kind] as unknown as AccountItemKind<I>;
}

export async function assertIncomingItems(
	ctx: McpToolContext,
	rawItems: unknown[],
): Promise<PlaylistItem[]> {
	const out: PlaylistItem[] = [];
	for (const raw of rawItems) {
		if (!raw || typeof raw !== "object") {
			throw new McpToolError("each item must be an object", 400);
		}
		const o = raw as Record<string, unknown>;
		const id =
			typeof o.id === "string" && o.id.trim() ? o.id.trim() : newItemId();
		const name = typeof o.name === "string" ? o.name : undefined;
		if (!isPlaylistItemKind(o.kind)) {
			throw new McpToolError(unknownItemKindMessage(), 400);
		}
		out.push(await ACCOUNT_ITEM_KINDS[o.kind].parseIncoming(o, { id, name }, ctx));
	}
	return out;
}

export async function appendPlaylistItems(
	ctx: McpToolContext,
	playlistId: string,
	rawItems: unknown[],
) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	const items = await assertIncomingItems(ctx, rawItems);
	const next = addItems(pl.parsed, items);
	await savePlaylistSettings(ctx, playlistId, next);
	return next.items;
}

export async function replacePlaylistItems(
	ctx: McpToolContext,
	playlistId: string,
	rawItems: unknown[],
) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	const items = await assertIncomingItems(ctx, rawItems);
	const next = { ...pl.parsed, items };
	await savePlaylistSettings(ctx, playlistId, next);
	return next.items;
}

export async function removePlaylistItemsById(
	ctx: McpToolContext,
	playlistId: string,
	itemIds: string[],
) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	const { settings, removedNowPlaying } = removeItems(
		pl.parsed,
		itemIds,
		pl.playhead,
	);
	const { rows } = await loadGroupRows(ctx, settings);
	const slots = expandPlaylist(settings, rows);
	const playhead = playheadAfterRemove(slots, pl.playhead, removedNowPlaying);
	await savePlaylistSettings(ctx, playlistId, settings, playhead);
	return { items: settings.items, playhead, removedNowPlaying };
}

export async function reorderPlaylistItemIds(
	ctx: McpToolContext,
	playlistId: string,
	itemIds: string[],
) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	try {
		const next = reorderItems(pl.parsed, itemIds);
		await savePlaylistSettings(ctx, playlistId, next);
		return next.items;
	} catch (e) {
		throw new McpToolError(
			e instanceof Error ? e.message : "reorder failed",
			409,
		);
	}
}

export async function loadGroupRows(
	ctx: McpToolContext,
	settings: PlaylistSettings,
): Promise<{ rows: Record<string, MergeRowHint[]>; missing: Set<string> }> {
	const out: Record<string, MergeRowHint[]> = {};
	const missing = new Set<string>();
	const load = async (item: PlaylistItem, groups: PlaylistSettings["groups"]) => {
		const rows = accountKindOf(item).mergeRows(item, groups, ctx);
		if (!rows) return;
		try {
			out[item.id] = await rows;
		} catch {
			missing.add(item.id);
			out[item.id] = [];
		}
	};
	for (const item of settings.items) await load(item, settings.groups);
	// The end item's rows are read from its pipeline, never from the playlist's own copy.
	if (settings.endItem) await load(settings.endItem, {});
	return { rows: out, missing };
}

export async function listPlaylistItems(
	ctx: McpToolContext,
	playlistId: string,
	opts?: { previewItemId?: string | null },
): Promise<PlaylistItemRow[]> {
	const pl = await getPlaylistForUser(ctx, playlistId);
	const { rows, missing } = await loadGroupRows(ctx, pl.parsed);
	const canvas = pl.parsed.canvasRatio;
	const out: PlaylistItemRow[] = [];
	for (const [position, item] of pl.parsed.items.entries()) {
		out.push(
			await accountKindOf(item).listRow(item, position, {
				ctx,
				pl,
				rows,
				missing,
				canvas,
				previewItemId: opts?.previewItemId ?? null,
			}),
		);
	}
	return out;
}

export async function bumpSkip(
	ctx: McpToolContext,
	playlistId: string,
	opts: { ended?: boolean; skip?: boolean; slotIndex?: number; timeSec?: number },
) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	const { rows } = await loadGroupRows(ctx, pl.parsed);
	const slots = expandPlaylist(pl.parsed, rows);
	let playhead = pl.playhead;
	if (typeof opts.slotIndex === "number") {
		const slot = slots[opts.slotIndex];
		if (slot) {
			playhead = {
				nowPlayingItemId: slot.itemId,
				nowPlayingSlotIndex: slot.slotIndex,
				playheadSec: opts.timeSec ?? 0,
				skipEpoch: playhead.skipEpoch + 1,
			};
		}
	} else {
		playhead = advancePlayhead(slots, playhead, {
			skip: opts.skip === true,
			ended: opts.ended === true,
			loop: pl.parsed.loop,
		});
	}
	if (typeof opts.timeSec === "number" && opts.slotIndex === undefined && !opts.skip && !opts.ended) {
		playhead = { ...playhead, playheadSec: opts.timeSec };
	}
	await savePlaylistSettings(ctx, playlistId, pl.parsed, playhead);
	return { playhead, slots };
}

export async function resolvePlaylistId(
	ctx: McpToolContext,
	playlistId?: string,
): Promise<string> {
	if (playlistId) {
		await getPlaylistForUser(ctx, playlistId);
		return playlistId;
	}
	const state = await getUserState(ctx);
	if (!state?.active_playlist_id) {
		throw new McpToolError(
			"No active playlist — pass playlistId or livestream_playlist_switch",
			400,
		);
	}
	return state.active_playlist_id as string;
}

/** Worker sync: downloadable file URLs for each expanded slot that has an MP4/source. */
export async function syncPayload(ctx: McpToolContext, playlistId: string) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	const resolved = await resolvePlaySlots(ctx, pl);
	return {
		playlistId,
		loop: pl.parsed.loop,
		items: resolved
			.filter((s) => s.url && (s.mode === "mp4" || s.mode === "source"))
			.map((s) => ({
				id: `${s.itemId}:${s.slotIndex}`,
				url: s.url as string,
			})),
	};
}

export type ResolvedSlot = ExpandedSlot & {
	mode: "mp4" | "preview" | "source";
	url: string | null;
	templateId: string | null;
	missing: boolean;
	durationSec?: number | null;
	mediaKind?: "video" | "image" | "audio";
};

export async function resolvePlaySlots(
	ctx: McpToolContext,
	pl: PlaylistRecord,
): Promise<ResolvedSlot[]> {
	const { rows } = await loadGroupRows(ctx, pl.parsed);
	const slots = expandPlaylist(pl.parsed, rows);
	const itemById = new Map(
		[
			...pl.parsed.items,
			...(pl.parsed.endItem ? [pl.parsed.endItem] : []),
		].map((i) => [i.id, i]),
	);
	const out: ResolvedSlot[] = [];
	for (const slot of slots) {
		const item = itemById.get(slot.itemId);
		if (!item) {
			out.push({
				...slot,
				mode: "source",
				url: null,
				templateId: null,
				missing: true,
			});
			continue;
		}
		out.push(await accountKindOf(item).playSlot(item, slot, { ctx, pl }));
	}
	return out;
}

async function resolveSourceKitUrl(
	ctx: McpToolContext,
	pipelineId: string,
	fileId: string,
): Promise<string | null> {
	const { data } = await ctx.supabase
		.from("pipeline_configs")
		.select("generation_settings, user_id")
		.eq("id", pipelineId)
		.eq("user_id", ctx.userId)
		.maybeSingle();
	if (!data) return null;
	const extras =
		((data.generation_settings as { sourceKit?: { selectedFiles?: Record<string, { url?: string }> } })
			?.sourceKit?.selectedFiles) ?? {};
	const hit = extras[fileId];
	if (hit?.url) return hit.url;
	try {
		const { loadPipelineSourceKit } = await import("@/lib/source/project-kit-db");
		const kit = await loadPipelineSourceKit(ctx.supabase, pipelineId);
		const file = kit?.kit.selectedFiles?.[fileId];
		return file?.url?.trim() || null;
	} catch {
		return null;
	}
}

async function templateIdForGroup(
	ctx: McpToolContext,
	item: TemplateGroupPlaylistItem,
	settings: PlaylistSettings,
	ratio: string,
): Promise<string | null> {
	if (item.localGroupId && settings.groups[item.localGroupId]) {
		const g = settings.groups[item.localGroupId] as {
			templatesByRatio?: Record<string, string>;
		};
		return g.templatesByRatio?.[ratio]?.trim() || null;
	}
	const { data } = await ctx.supabase
		.from("pipeline_configs")
		.select("generation_settings, user_id")
		.eq("id", item.pipelineId)
		.eq("user_id", ctx.userId)
		.maybeSingle();
	const groups =
		((data?.generation_settings as { bulkGenerate?: { groups?: Array<{ id?: string; templatesByRatio?: Record<string, string> }> } })
			?.bulkGenerate?.groups) ?? [];
	const g = groups.find((x) => x.id === item.groupId);
	const hit = matchingRatioKey(Object.keys(g?.templatesByRatio ?? {}), ratio);
	return (hit && g?.templatesByRatio?.[hit]?.trim()) || null;
}

async function findBakedMp4(
	ctx: McpToolContext,
	pipelineId: string,
	groupId: string,
	ratio: string,
	rowIndex: number | null,
): Promise<string | null> {
	const { data } = await ctx.supabase
		.from("pipeline_queue")
		.select("trimmed_video_url, source_video_url, social_meta")
		.eq("user_id", ctx.userId)
		.eq("pipeline_id", pipelineId)
		.order("created_at", { ascending: false })
		.limit(80);
	const rows = data ?? [];
	const match = rows.find((r) => {
		const meta = (r.social_meta ?? {}) as {
			group_id?: string;
			reframe_ratio?: string;
			row_index?: number;
		};
		if (meta.group_id !== groupId) return false;
		if (!matchingRatioKey([String(meta.reframe_ratio ?? "")], ratio)) {
			return false;
		}
		if (rowIndex == null) return true;
		return Number(meta.row_index) === rowIndex;
	});
	return match ? videoUrlForQueueItem(match) : null;
}

export async function forkPlaylistGroup(
	ctx: McpToolContext,
	playlistId: string,
	itemId: string,
) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	const item = pl.parsed.items.find((i) => i.id === itemId);
	// Only a kind that keeps its own copy of a group has `fork`.
	const fork = item ? accountKindOf(item).fork : undefined;
	if (!item || !fork) {
		throw new McpToolError("item is not a template group", 400);
	}
	return fork(item, { ctx, pl, playlistId });
}

export async function convertPlaylistItem(
	ctx: McpToolContext,
	playlistId: string,
	itemId: string,
) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	const item = pl.parsed.items.find((i) => i.id === itemId);
	if (!item) throw new McpToolError("Item not found", 404);
	return accountKindOf(item).convert(item, { ctx, pl, playlistId });
}

export async function renamePlaylistItem(
	ctx: McpToolContext,
	playlistId: string,
	itemId: string,
	name: string,
) {
	await patchPlaylistItem(ctx, playlistId, itemId, { name });
}

export async function patchPlaylistItem(
	ctx: McpToolContext,
	playlistId: string,
	itemId: string,
	patch: { name?: string; durationSec?: number },
) {
	const pl = await getPlaylistForUser(ctx, playlistId);
	const next = {
		...pl.parsed,
		items: pl.parsed.items.map((i) => {
			if (i.id !== itemId) return i;
			// What a rename changes is the kind's own (item-kinds.ts): a name, and a hold length where the kind has one.
			return renameItem(i, {
				name: patch.name,
				durationSec:
					patch.durationSec !== undefined
						? parseDurationSec(patch.durationSec)
						: undefined,
			});
		}),
	};
	await savePlaylistSettings(ctx, playlistId, next);
}

export async function setPlaylistLoop(
	ctx: McpToolContext,
	playlistId: string,
	loop: boolean,
) {
	await updatePlaylistMeta(ctx, playlistId, { loop });
}
