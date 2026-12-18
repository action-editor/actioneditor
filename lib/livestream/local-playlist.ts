/**
 * A livestream playlist that lives only in this browser: how a guest (and the
 * desktop app with nobody signed in) builds one. The settings and playhead are
 * the same shapes the server keeps (./settings.ts), and a change is the same
 * PATCH body the account drawer sends to /api/livestream-playlists, applied
 * here instead. Nothing in this file talks to a server or to IndexedDB: the
 * row is read and written by packages/actioneditor-editor/services/local-livestreams.ts.
 *
 * What differs from an account playlist:
 *   - a source may be a file on this computer (`local-source://<id>`, a file
 *     under Sources → This computer) or a blob a local template holds
 *     (`local://<id>`), as well as an https URL;
 *   - a template group comes from a pipeline saved in this browser, and plays
 *     through the preview compositor (there is no rendered MP4 to play);
 *   - the off slate is the text card (a slate image needs an https URL).
 */

import { LOCAL_MEDIA_SCHEME, LOCAL_SOURCE_SCHEME } from "@/lib/editor/session";
import { parseSavedDestination, type SavedStreamDestination } from "./destinations";
import { isPlaylistItemKind, type ItemBase, renameItem, unknownItemKindMessage } from "./item-kinds";
import {
	addItems,
	advancePlayhead,
	applyEnabledChange,
	applyLivestreamRestart,
	assertLoopValid,
	classifySourceMedia,
	DEFAULT_IMAGE_HOLD_SEC,
	defaultSettings,
	expandPlaylist,
	type ExpandedSlot,
	matchingRatioKey,
	type MergeRowHint,
	newItemId,
	parseCanvasPx,
	parseCanvasRatio,
	parseDurationSec,
	parseMediaKind,
	parseRestartEveryHours,
	parseSettings,
	type PlaylistItem,
	type PlaylistItemKind,
	type PlaylistPlayhead,
	type PlaylistSettings,
	playheadAfterRemove,
	playlistCanvasPixels,
	removeItems,
	reorderItems,
	type SourceMediaKind,
	type SourcePlaylistItem,
	sourceItemInputValid,
	type TemplateGroupPlaylistItem,
	tickLivestreamClock,
} from "./settings";

/**
 * Where the desktop app sends the stream. Kept on this computer only.
 * `provider` is the preset it was picked from (./destinations.ts); a row saved
 * before presets has none and is a custom address. `url` is always the whole
 * server address, so what is sent never depends on the preset still existing.
 */
export interface LocalStreamOut extends SavedStreamDestination {
	/** Further addresses the same stream is sent to at the same time. */
	more?: SavedStreamDestination[];
}

/** Addresses after the first that one playlist can hold (the app sends to five in all). */
export const MAX_MORE_STREAM_OUTS = 4;

export interface LocalLivestreamRow {
	id: string;
	name: string;
	settings: PlaylistSettings;
	playhead: PlaylistPlayhead;
	createdAt: number;
	updatedAt: number;
	streamOut?: LocalStreamOut | null;
}

export interface LocalGroupRow extends MergeRowHint {
	values: Record<string, string>;
}

export interface LocalGroupMeta {
	name: string;
	rows: LocalGroupRow[];
	templatesByRatio: Record<string, string>;
}

/** A video template group on a pipeline saved in this browser, or null when it is gone (or is a folder). */
export type LocalGroupLookup = (pipelineId: string, groupId: string) => LocalGroupMeta | null;

export function newPlayhead(): PlaylistPlayhead {
	return { nowPlayingItemId: null, nowPlayingSlotIndex: 0, playheadSec: 0, skipEpoch: 0 };
}

export function newLocalLivestreamRow(id: string, name: string, now = Date.now()): LocalLivestreamRow {
	return {
		id,
		name,
		settings: defaultSettings(true),
		playhead: newPlayhead(),
		createdAt: now,
		updatedAt: now,
		streamOut: null,
	};
}

/** A stored row as it should be read: settings through the same parser the server uses. */
export function normalizeLocalLivestreamRow(raw: unknown): LocalLivestreamRow | null {
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	if (typeof o.id !== "string" || !o.id) return null;
	const head = (o.playhead && typeof o.playhead === "object" ? o.playhead : {}) as Record<string, unknown>;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
	const out = (o.streamOut && typeof o.streamOut === "object" ? o.streamOut : null) as Record<string, unknown> | null;
	return {
		id: o.id,
		name: typeof o.name === "string" && o.name.trim() ? o.name.trim() : "Livestream",
		settings: parseSettings(o.settings),
		playhead: {
			nowPlayingItemId: typeof head.nowPlayingItemId === "string" ? head.nowPlayingItemId : null,
			nowPlayingSlotIndex: Math.floor(num(head.nowPlayingSlotIndex)),
			playheadSec: num(head.playheadSec),
			skipEpoch: Math.floor(num(head.skipEpoch)),
		},
		createdAt: num(o.createdAt),
		updatedAt: num(o.updatedAt),
		streamOut: out && typeof out.url === "string" ? parseStreamOut(out, false) : null,
	};
}

/** The lookup over the pipelines saved in this browser (their `generation_settings.bulkGenerate.groups`). */
export function groupLookupFromPipelines(
	pipelines: ReadonlyArray<{ id: string; generation_settings?: Record<string, unknown> | null }>,
): LocalGroupLookup {
	return (pipelineId, groupId) => {
		const pipeline = pipelines.find((p) => p.id === pipelineId);
		const groups =
			((pipeline?.generation_settings as { bulkGenerate?: { groups?: Array<Record<string, unknown>> } } | null | undefined)
				?.bulkGenerate?.groups) ?? [];
		const group = groups.find((g) => String(g.id) === groupId);
		if (!group || group.kind === "folder") return null;
		const merge = group.mergeData as
			| { rows?: Array<{ id?: string; ignored?: boolean; values?: Record<string, string> }> }
			| undefined;
		const rows: LocalGroupRow[] = (merge?.rows ?? [])
			.filter((r) => !r.ignored)
			.map((r, i) => ({
				id: String(r.id ?? i),
				title: r.values?.HEADLINE || r.values?.TITLE || r.values?.CLIP_TITLE || `Row ${i + 1}`,
				values: r.values && typeof r.values === "object" ? r.values : {},
			}));
		return {
			name: typeof group.name === "string" ? group.name : "Group",
			rows,
			templatesByRatio: (group.templatesByRatio ?? {}) as Record<string, string>,
		};
	};
}

/** A source src a local playlist can play: a file on this computer, a local template's blob, or an https URL. */
export function isLocalPlayableUrl(url: string): boolean {
	return url.startsWith(LOCAL_SOURCE_SCHEME) || url.startsWith(LOCAL_MEDIA_SCHEME) || /^https:\/\//i.test(url);
}

/** The same checks the server makes on incoming items (assertIncomingItems), with this browser's srcs allowed. */
export function parseLocalItems(rawItems: readonly unknown[], lookup: LocalGroupLookup): PlaylistItem[] {
	const out: PlaylistItem[] = [];
	for (const raw of rawItems) {
		if (!raw || typeof raw !== "object") throw new Error("each item must be an object");
		const o = raw as Record<string, unknown>;
		const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : newItemId();
		const name = typeof o.name === "string" ? o.name : undefined;
		if (!isPlaylistItemKind(o.kind)) throw new Error(unknownItemKindMessage());
		out.push(LOCAL_ITEM_KINDS[o.kind].parseIncoming(o, { id, name }, lookup));
	}
	return out;
}

function groupRows(settings: PlaylistSettings, lookup: LocalGroupLookup): Record<string, LocalGroupRow[]> {
	const out: Record<string, LocalGroupRow[]> = {};
	const items = settings.endItem ? [...settings.items, settings.endItem] : settings.items;
	for (const item of items) {
		const rows = localKindOf(item).mergeRows(item, lookup);
		if (rows) out[item.id] = rows;
	}
	return out;
}

function templateIdFor(meta: LocalGroupMeta | null, canvas: string): string | null {
	if (!meta) return null;
	const hit = matchingRatioKey(Object.keys(meta.templatesByRatio), canvas);
	return (hit && meta.templatesByRatio[hit]?.trim()) || null;
}

export interface LocalPlaySlot extends ExpandedSlot {
	mode: "preview" | "source";
	/** As stored: `local-source://`, `local://` or https. The player turns the first two into blob URLs. */
	url: string | null;
	templateId: string | null;
	missing: boolean;
	mediaKind?: SourceMediaKind;
	durationSec?: number | null;
	/** The merge row this play fills the template with, when its group has rows. */
	rowValues?: Record<string, string> | null;
}

/** One row of the drawer's list: the fields the server's listPlaylistItems answers with. */
export interface LocalPlaylistItemRow {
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

/**
 * What a kind of item does in a playlist saved in this browser. The parts
 * every playlist shares (reading a stored item, the play order, a rename) are
 * in ./item-kinds.ts; these are the ones that need this browser's pipelines
 * and files, which an account playlist answers from the server instead
 * (ACCOUNT_ITEM_KINDS in playlists.ts).
 */
interface LocalItemKind<I extends PlaylistItem> {
	/** An item as a person or a tool sends it. Throws an Error whose message is for the person. */
	parseIncoming(o: Record<string, unknown>, base: ItemBase, lookup: LocalGroupLookup): I;
	/** Its merge rows, or null for a kind that has none. */
	mergeRows(item: I, lookup: LocalGroupLookup): LocalGroupRow[] | null;
	/** One play of it, as the player needs it. */
	playSlot(
		item: I,
		slot: ExpandedSlot,
		ctx: { settings: PlaylistSettings; rows: Record<string, LocalGroupRow[]>; lookup: LocalGroupLookup },
	): LocalPlaySlot;
	listRow(item: I, position: number, ctx: { canvas: string; lookup: LocalGroupLookup }): LocalPlaylistItemRow;
}

/** Typed by kind: a kind added to PlaylistItemKind does not compile until it is here. */
const LOCAL_ITEM_KINDS: { [K in PlaylistItemKind]: LocalItemKind<Extract<PlaylistItem, { kind: K }>> } = {
	source: {
		parseIncoming(o, { id, name }) {
			const url = typeof o.url === "string" ? o.url.trim() : "";
			const mediaKind = parseMediaKind(o.mediaKind) ?? classifySourceMedia(name ?? "", url);
			const item: SourcePlaylistItem = {
				id,
				kind: "source",
				name,
				pipelineId: null,
				fileId: typeof o.fileId === "string" && o.fileId.trim() ? o.fileId.trim() : null,
				url: url || null,
				mediaKind,
				durationSec: parseDurationSec(o.durationSec) ?? (mediaKind === "image" ? DEFAULT_IMAGE_HOLD_SEC : undefined),
			};
			if (!item.url || !sourceItemInputValid(item)) throw new Error("Pick a file to add.");
			if (!isLocalPlayableUrl(item.url)) throw new Error("A source is a file on this computer or an https address.");
			return item;
		},
		mergeRows: () => null,
		playSlot(item, slot) {
			const url = (item.url ?? "").trim() || null;
			const mediaKind = item.mediaKind ?? classifySourceMedia(item.name ?? "", url ?? "");
			return {
				...slot,
				mode: "source",
				url,
				templateId: null,
				missing: !url,
				mediaKind,
				durationSec: item.durationSec ?? (mediaKind === "image" ? DEFAULT_IMAGE_HOLD_SEC : null),
			};
		},
		listRow(item, position, { canvas }) {
			return {
				id: item.id,
				kind: item.kind,
				name: item.name ?? null,
				position,
				pipelineId: null,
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
	},
	template_group: {
		parseIncoming(o, { id, name }, lookup) {
			const pipelineId = typeof o.pipelineId === "string" ? o.pipelineId.trim() : "";
			const groupId = typeof o.groupId === "string" ? o.groupId.trim() : "";
			const meta = pipelineId && groupId ? lookup(pipelineId, groupId) : null;
			if (!meta) throw new Error("That template group is not on a pipeline in this browser.");
			return {
				id,
				kind: "template_group",
				name: name || meta.name,
				pipelineId,
				groupId,
				localGroupId: null,
			};
		},
		mergeRows: (item, lookup) => lookup(item.pipelineId, item.groupId)?.rows ?? [],
		playSlot(item, slot, { settings, rows, lookup }) {
			const meta = lookup(item.pipelineId, item.groupId);
			const templateId = templateIdFor(meta, settings.canvasRatio);
			return {
				...slot,
				mode: "preview",
				url: null,
				templateId,
				missing: !templateId,
				rowValues: slot.rowId ? (rows[item.id]?.find((r) => r.id === slot.rowId)?.values ?? null) : null,
			};
		},
		listRow(item, position, { canvas, lookup }) {
			const meta = lookup(item.pipelineId, item.groupId);
			const assignedRatios = Object.entries(meta?.templatesByRatio ?? {})
				.filter(([, id]) => !!id?.trim())
				.map(([r]) => r);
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
				localGroupId: null,
				rowCount: Math.max(1, meta?.rows.length ?? 1),
				missing: !meta,
				assignedRatios,
				templateId: templateIdFor(meta, canvas),
				previewUrl: null,
				mismatch: assignedRatios.length > 0 && !matchingRatioKey(assignedRatios, canvas),
				canvasRatio: canvas,
			};
		},
	},
};

function localKindOf<I extends PlaylistItem>(item: I): LocalItemKind<I> {
	return LOCAL_ITEM_KINDS[item.kind] as unknown as LocalItemKind<I>;
}

/** What the player plays, in order: a source is one slot, a template group one slot per merge row. */
export function localPlaySlots(row: Pick<LocalLivestreamRow, "settings">, lookup: LocalGroupLookup): LocalPlaySlot[] {
	const settings = row.settings;
	const rows = groupRows(settings, lookup);
	const itemById = new Map(
		[...settings.items, ...(settings.endItem ? [settings.endItem] : [])].map((i) => [i.id, i]),
	);
	return expandPlaylist(settings, rows).map((slot): LocalPlaySlot => {
		const item = itemById.get(slot.itemId);
		if (!item) return { ...slot, mode: "source", url: null, templateId: null, missing: true };
		return localKindOf(item).playSlot(item, slot, { settings, rows, lookup });
	});
}

/** The rows the drawer lists: the same fields the server's listPlaylistItems answers with. */
export function localPlaylistItems(
	row: Pick<LocalLivestreamRow, "settings">,
	lookup: LocalGroupLookup,
): LocalPlaylistItemRow[] {
	const canvas = row.settings.canvasRatio;
	return row.settings.items.map((item, position) => localKindOf(item).listRow(item, position, { canvas, lookup }));
}

/** What the drawer shows for one playlist: the body the account route answers a GET or PATCH with. */
export function localPlaylistPayload(row: LocalLivestreamRow, lookup: LocalGroupLookup) {
	return {
		id: row.id,
		name: row.name,
		settings: row.settings,
		playhead: row.playhead,
		items: localPlaylistItems(row, lookup),
	};
}

/** How often the player window reads the playlist again. A change in another window also tells it at once. */
export const LOCAL_PLAYER_POLL_MS = 3_000;

/** What the player window reads: the body /api/live/obs/state answers with, built here. */
export function localPlayerState(row: LocalLivestreamRow, lookup: LocalGroupLookup) {
	const size = playlistCanvasPixels(row.settings);
	return {
		playlistId: row.id,
		enabled: row.settings.enabled,
		sessionEpoch: row.settings.sessionEpoch,
		pollMs: LOCAL_PLAYER_POLL_MS,
		idleImageUrl: null,
		loop: row.settings.loop,
		canvasRatio: row.settings.canvasRatio,
		canvasWidth: size.width,
		canvasHeight: size.height,
		playhead: row.playhead,
		slots: row.settings.enabled ? localPlaySlots(row, lookup) : [],
	};
}

/** The restart clock, as the server runs it on each player poll. Returns the same row when nothing is due. */
export function tickLocalLivestream(row: LocalLivestreamRow, now = Date.now()): LocalLivestreamRow {
	const tick = tickLivestreamClock(row.settings, row.playhead, now);
	if (!tick.changed) return row;
	return { ...row, settings: tick.settings, playhead: tick.playhead, updatedAt: now };
}

/**
 * `trim` for what was just typed; a stored row is read as it was saved. Each
 * address is read by parseSavedDestination: one with no `provider` (every row
 * from before presets) comes back as the `{ url, key }` it was.
 */
function parseStreamOut(raw: unknown, trim = true): LocalStreamOut | null {
	const first = parseSavedDestination(raw, trim);
	if (!first) return null;
	const list = (raw as Record<string, unknown>).more;
	const more = (Array.isArray(list) ? list : [])
		// A further row with no address is dropped; the first row without one means no stream-out at all.
		.map((row) => parseSavedDestination(row, trim))
		.filter((row): row is SavedStreamDestination => row !== null)
		.slice(0, MAX_MORE_STREAM_OUTS);
	return more.length ? { ...first, more } : first;
}

/**
 * Apply one change and return the new row. `body` is what the drawer sends to
 * PATCH /api/livestream-playlists for an account playlist (minus `id`), plus
 * `streamOut`. Throws an Error whose message is for the person.
 */
export function patchLocalLivestream(
	row: LocalLivestreamRow,
	body: Record<string, unknown>,
	lookup: LocalGroupLookup,
	now = Date.now(),
): LocalLivestreamRow {
	const op = typeof body.op === "string" ? body.op : "update";
	const done = (patch: Partial<LocalLivestreamRow>): LocalLivestreamRow => ({ ...row, ...patch, updatedAt: now });
	const slotsOf = (settings: PlaylistSettings) => expandPlaylist(settings, groupRows(settings, lookup));

	if (op === "add" && Array.isArray(body.items)) {
		return done({ settings: addItems(row.settings, parseLocalItems(body.items, lookup)) });
	}
	if (op === "set" && Array.isArray(body.items)) {
		return done({ settings: { ...row.settings, items: parseLocalItems(body.items, lookup) } });
	}
	if (op === "remove" && Array.isArray(body.itemIds)) {
		const { settings, removedNowPlaying } = removeItems(row.settings, body.itemIds.map(String), row.playhead);
		return done({ settings, playhead: playheadAfterRemove(slotsOf(settings), row.playhead, removedNowPlaying) });
	}
	if (op === "reorder" && Array.isArray(body.itemIds)) {
		return done({ settings: reorderItems(row.settings, body.itemIds.map(String)) });
	}
	if (op === "skip" || op === "ended") {
		return done({
			playhead: advancePlayhead(slotsOf(row.settings), row.playhead, {
				skip: op === "skip",
				ended: op === "ended",
				loop: row.settings.loop,
			}),
		});
	}
	if (op === "restart") {
		return done(applyLivestreamRestart(row.settings, row.playhead, now));
	}
	if (op === "rename" && typeof body.itemId === "string") {
		const itemId = body.itemId;
		const name = typeof body.name === "string" ? body.name : undefined;
		const durationSec = typeof body.durationSec === "number" ? parseDurationSec(body.durationSec) : undefined;
		return done({
			settings: {
				...row.settings,
				items: row.settings.items.map((i) => (i.id === itemId ? renameItem(i, { name, durationSec }) : i)),
			},
		});
	}
	if (op === "fork" || op === "convert") {
		throw new Error("That needs an account: it copies or resizes a template on the server.");
	}

	// A settings change.
	const ratio = body.canvasRatio !== undefined ? parseCanvasRatio(body.canvasRatio) : row.settings.canvasRatio;
	if (!ratio) throw new Error('The canvas is a preset (9:16, 4:5, 1:1, 16:9, …) or a custom "w:h".');
	let endItem = row.settings.endItem;
	if (body.endItem === null) endItem = null;
	else if (body.endItem && typeof body.endItem === "object") endItem = parseLocalItems([body.endItem], lookup)[0] ?? null;
	const px = (raw: unknown, held: number | undefined) =>
		raw === null ? undefined : raw !== undefined ? parseCanvasPx(raw) : held;
	let settings: PlaylistSettings = {
		...row.settings,
		canvasRatio: ratio,
		canvasWidth: px(body.canvasWidth, row.settings.canvasWidth),
		canvasHeight: px(body.canvasHeight, row.settings.canvasHeight),
		loop: typeof body.loop === "boolean" ? body.loop : row.settings.loop,
		endItem,
		restartEveryHours:
			body.restartEveryHours === undefined
				? row.settings.restartEveryHours
				: parseRestartEveryHours(body.restartEveryHours, null),
		// The off slate is the text card here: a slate image needs an https URL.
		idleImageUrl: null,
		idleImageName: null,
	};
	assertLoopValid(settings);
	if (typeof body.enabled === "boolean") settings = applyEnabledChange(settings, body.enabled, now);
	if (Array.isArray(body.items)) settings = { ...settings, items: parseLocalItems(body.items, lookup) };
	const name = typeof body.name === "string" && body.name.trim() ? body.name.trim() : row.name;
	return done({
		name,
		settings,
		streamOut: body.streamOut === undefined ? (row.streamOut ?? null) : parseStreamOut(body.streamOut),
	});
}

/**
 * A template's edit with one merge row's values in place of its own: each
 * `{ find, replace }` whose `find` the row names takes the row's value, and a
 * key the template does not list yet is added. The edit handed in is not changed.
 */
export function editWithMergeRow<T extends Record<string, unknown>>(
	edit: T,
	values: Record<string, string> | null | undefined,
): T {
	if (!values || Object.keys(values).length === 0) return edit;
	const merge = Array.isArray(edit.merge) ? (edit.merge as Array<{ find?: unknown; replace?: unknown }>) : [];
	const seen = new Set<string>();
	const next = merge.map((entry) => {
		const find = typeof entry?.find === "string" ? entry.find : "";
		if (!find || !(find in values)) return entry;
		seen.add(find);
		return { ...entry, replace: values[find] };
	});
	for (const [find, replace] of Object.entries(values)) {
		if (!seen.has(find)) next.push({ find, replace });
	}
	return { ...edit, merge: next };
}
