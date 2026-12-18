/**
 * PLUGGABLE SEAM: livestream playlist item kinds (index: docs/PLUGGABLE-SEAMS.md)
 *
 * What a playlist item can be, as a table: one descriptor per kind, holding
 * what differs between kinds and nothing else. settings.ts (stored rows, the
 * play order), playlists.ts (an account playlist) and local-playlist.ts (one
 * saved in this browser) look a kind up here instead of each branching on it.
 *
 * There are two kinds, and this file adds none. A third is a new member of
 * `PlaylistItemKind` and `PlaylistItem` (settings.ts) plus a descriptor here:
 * the table's type then fails to compile until the descriptor exists, and so
 * do ACCOUNT_ITEM_KINDS in playlists.ts (what needs the account's pipelines,
 * templates and queue) and LOCAL_ITEM_KINDS in local-playlist.ts (what needs
 * this browser's). What else a new kind touches (the players, the MCP
 * schemas, the drawer) is not reached from these tables.
 *
 * Pure: no server, no browser. It imports settings.ts and settings.ts imports
 * it; that is safe because neither uses the other while it is loading (every
 * use is inside a function).
 *
 * What plugs in: built-in code only. No plugin, site or pack adds a kind,
 * and there is no register call: the table is fixed when the file loads.
 *
 * To add a kind: the steps above (the `PlaylistItemKind` and `PlaylistItem`
 * types in settings.ts, a descriptor here, an entry in ACCOUNT_ITEM_KINDS in
 * playlists.ts and in LOCAL_ITEM_KINDS in local-playlist.ts). The id is saved
 * in every playlist, so it is never renamed.
 *
 * Keep in step: the three tables are apart because of where they run (this
 * file is pure, playlists.ts is server code, local-playlist.ts reads a
 * browser's own pipelines), so a behaviour that differs by kind goes in the
 * one that can run it.
 *
 * Not on the seam yet: these still branch on `kind` and are found by hand,
 * keep in step with this table:
 * - packages/actioneditor-editor/editor/LivestreamDetailDrawer.tsx (the rows
 *   it draws and the buttons it offers per kind);
 * - the tool descriptions in lib/mcp/tools/livestream.ts, which spell the
 *   two kinds out for an agent (test/livestream-playlists.test.ts pins one).
 *
 * Do not: add another `item.kind === …` where the answer could be a field
 * of the descriptor (as `usesMergeRows` is). Add the field and read it
 * through `itemKindOf`.
 *
 * Tests: test/livestream-item-kinds.test.ts (with
 * test/livestream-item-kinds.fixtures.ts, the answers from before the table)
 * and test/livestream-account-kinds.test.ts (an account playlist's answers,
 * against test/livestream-account-kinds.expected.json).
 */

import {
	classifySourceMedia,
	DEFAULT_IMAGE_HOLD_SEC,
	type ExpandedSlot,
	type MergeRowHint,
	parseDurationSec,
	parseMediaKind,
	type PlaylistItem,
	type PlaylistItemKind,
	type SourcePlaylistItem,
	type TemplateGroupPlaylistItem,
} from "./settings";

/** One play of an item, before its place in the order is known. */
export type SlotSeed = Pick<ExpandedSlot, "kind" | "rowId" | "rowIndex" | "title">;

/** What every stored item has, read before the kind is looked at. */
export interface ItemBase {
	id: string;
	name: string | undefined;
}

export interface PlaylistItemKindDescriptor<I extends PlaylistItem = PlaylistItem> {
	id: I["kind"];
	/** A short English name, for a message or a list. */
	label: string;
	/** Plays once per merge row of a template group: its rows must be loaded before the order is known. */
	usesMergeRows: boolean;
	/**
	 * A stored item as it is read back (tolerant: null drops the item, nothing
	 * throws). `o` is the stored object. Checking what a person or a tool sends
	 * is stricter and differs by where the playlist lives: `parseIncoming` in
	 * ACCOUNT_ITEM_KINDS (playlists.ts) and in LOCAL_ITEM_KINDS (local-playlist.ts).
	 */
	parseStored(o: Record<string, unknown>, base: ItemBase): I | null;
	/** The plays this item makes, in order. `rows` are its merge rows (none for a kind without them). */
	expand(item: I, rows: readonly MergeRowHint[]): SlotSeed[];
	/** A new name and/or hold length. `durationSec` is already checked (parseDurationSec) or undefined. */
	rename(item: I, patch: { name?: string; durationSec?: number }): I;
}

const source: PlaylistItemKindDescriptor<SourcePlaylistItem> = {
	id: "source",
	label: "Source",
	usesMergeRows: false,
	parseStored(o, { id, name }) {
		const url = typeof o.url === "string" ? o.url.trim() : "";
		const fileId = typeof o.fileId === "string" ? o.fileId.trim() : "";
		const mediaKind = parseMediaKind(o.mediaKind) ?? classifySourceMedia(name ?? "", url);
		const durationSec = parseDurationSec(o.durationSec);
		return {
			id,
			kind: "source",
			name,
			pipelineId: typeof o.pipelineId === "string" ? o.pipelineId : null,
			fileId: fileId || null,
			url: url || null,
			mediaKind,
			durationSec: durationSec ?? (mediaKind === "image" ? DEFAULT_IMAGE_HOLD_SEC : undefined),
		};
	},
	expand(item) {
		return [{ kind: "source", rowId: null, rowIndex: null, title: item.name?.trim() || "Source" }];
	},
	rename(item, patch) {
		return {
			...item,
			name: patch.name !== undefined ? patch.name : item.name,
			durationSec: patch.durationSec ?? item.durationSec,
		};
	},
};

const templateGroup: PlaylistItemKindDescriptor<TemplateGroupPlaylistItem> = {
	id: "template_group",
	label: "Template group",
	usesMergeRows: true,
	parseStored(o, { id, name }) {
		const pipelineId = typeof o.pipelineId === "string" ? o.pipelineId.trim() : "";
		const groupId = typeof o.groupId === "string" ? o.groupId.trim() : "";
		if (!pipelineId || !groupId) return null;
		return {
			id,
			kind: "template_group",
			name,
			pipelineId,
			groupId,
			localGroupId: typeof o.localGroupId === "string" ? o.localGroupId : null,
		};
	},
	expand(item, allRows) {
		const rows = allRows.filter((r) => !r.ignored);
		if (rows.length === 0) {
			return [{ kind: "template_group", rowId: null, rowIndex: null, title: item.name?.trim() || "Template" }];
		}
		return rows.map((row, rowIndex) => ({
			kind: "template_group",
			rowId: row.id,
			rowIndex,
			title: row.title || item.name?.trim() || `Row ${rowIndex + 1}`,
		}));
	},
	rename(item, patch) {
		// A template group has no hold length: only its name changes.
		return patch.name !== undefined ? { ...item, name: patch.name } : item;
	},
};

/** Every kind, by id. The mapped type makes a kind without a descriptor a compile error. */
export const PLAYLIST_ITEM_KINDS: {
	[K in PlaylistItemKind]: PlaylistItemKindDescriptor<Extract<PlaylistItem, { kind: K }>>;
} = {
	source,
	template_group: templateGroup,
};

export const PLAYLIST_ITEM_KIND_IDS = Object.keys(PLAYLIST_ITEM_KINDS) as PlaylistItemKind[];

export function isPlaylistItemKind(value: unknown): value is PlaylistItemKind {
	return typeof value === "string" && Object.hasOwn(PLAYLIST_ITEM_KINDS, value);
}

/** The descriptor for an item, typed to that item. */
export function itemKindOf<I extends PlaylistItem>(item: I): PlaylistItemKindDescriptor<I> {
	return PLAYLIST_ITEM_KINDS[item.kind] as unknown as PlaylistItemKindDescriptor<I>;
}

/** What is said when an item names a kind that is not one: `item.kind must be "source" or "template_group"`. */
export function unknownItemKindMessage(): string {
	return `item.kind must be ${PLAYLIST_ITEM_KIND_IDS.map((id) => `"${id}"`).join(" or ")}`;
}

/** A stored item, or null when it names no kind or its kind refuses it. */
export function parseStoredItem(o: Record<string, unknown>, base: ItemBase): PlaylistItem | null {
	return isPlaylistItemKind(o.kind) ? PLAYLIST_ITEM_KINDS[o.kind].parseStored(o, base) : null;
}

export function expandItem(item: PlaylistItem, rows: readonly MergeRowHint[]): SlotSeed[] {
	return itemKindOf(item).expand(item, rows);
}

export function renameItem<I extends PlaylistItem>(item: I, patch: { name?: string; durationSec?: number }): I {
	return itemKindOf(item).rename(item, patch);
}
