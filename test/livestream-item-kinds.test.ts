/**
 * The kinds of playlist item as a table (lib/livestream/item-kinds.ts): what
 * the lookups give is what the per-kind branches gave. The expected values in
 * ./livestream-item-kinds.fixtures.ts were printed by the code before the
 * change.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	expandItem,
	isPlaylistItemKind,
	PLAYLIST_ITEM_KIND_IDS,
	PLAYLIST_ITEM_KINDS,
	parseStoredItem,
	renameItem,
	unknownItemKindMessage,
} from "../lib/livestream/item-kinds";
import {
	groupLookupFromPipelines,
	localPlaylistItems,
	localPlaySlots,
	newLocalLivestreamRow,
	patchLocalLivestream,
} from "../lib/livestream/local-playlist";
import { expandPlaylist, type PlaylistItem, parseSettings } from "../lib/livestream/settings";
import { EXPECTED, GROUP_ROWS, INCOMING, PIPELINES, STORED } from "./livestream-item-kinds.fixtures";

/** As the expected values were printed: through JSON, so a key that is undefined is absent. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const lookup = groupLookupFromPipelines(PIPELINES);
const settings = parseSettings(STORED);
const added = () =>
	patchLocalLivestream(newLocalLivestreamRow("llive_abc123abc123", "L", 1000), { op: "set", items: INCOMING }, lookup, 2000);

test("the table holds the two kinds there are, and no more", () => {
	assert.deepEqual(PLAYLIST_ITEM_KIND_IDS, ["source", "template_group"]);
	for (const id of PLAYLIST_ITEM_KIND_IDS) assert.equal(PLAYLIST_ITEM_KINDS[id].id, id);
	assert.equal(isPlaylistItemKind("source"), true);
	assert.equal(isPlaylistItemKind("camera"), false);
	// A name every object has is not a kind.
	for (const name of ["toString", "constructor", "__proto__", "", null, 1]) assert.equal(isPlaylistItemKind(name), false);
	assert.equal(unknownItemKindMessage(), 'item.kind must be "source" or "template_group"');
	assert.equal(PLAYLIST_ITEM_KINDS.source.usesMergeRows, false);
	assert.equal(PLAYLIST_ITEM_KINDS.template_group.usesMergeRows, true);
});

test("stored settings read as they did", () => {
	assert.deepEqual(plain(settings), EXPECTED.parsed);
	// An item of a kind there is not, or one its kind refuses, is dropped and nothing throws.
	assert.equal(parseStoredItem({ kind: "camera" }, { id: "x", name: undefined }), null);
	assert.equal(parseStoredItem({ kind: "toString" }, { id: "x", name: undefined }), null);
	assert.equal(parseStoredItem({ kind: "template_group", pipelineId: "p" }, { id: "x", name: undefined }), null);
	assert.equal(settings.items.some((i) => i.id === "cam" || i.id === "g-bad"), false);
});

test("the play order is what it was: looping, once through with the end item, and with no rows loaded", () => {
	assert.deepEqual(plain(expandPlaylist(settings, GROUP_ROWS)), EXPECTED.expandedLoop);
	assert.deepEqual(plain(expandPlaylist({ ...settings, loop: false }, GROUP_ROWS)), EXPECTED.expandedOnce);
	assert.deepEqual(plain(expandPlaylist({ ...settings, loop: false }, {})), EXPECTED.expandedNoRows);
});

test("one item expands to the same plays the whole playlist gives it", () => {
	const all = expandPlaylist(settings, GROUP_ROWS);
	for (const item of settings.items) {
		const seeds = expandItem(item, GROUP_ROWS[item.id as keyof typeof GROUP_ROWS] ?? []);
		const mine = all.filter((s) => s.itemId === item.id).map(({ kind, rowId, rowIndex, title }) => ({ kind, rowId, rowIndex, title }));
		assert.deepEqual(seeds, mine);
		assert.ok(seeds.length >= 1);
	}
});

test("a playlist saved in this browser: slots and listed rows are what they were", () => {
	const row = { settings: { ...settings, loop: false } };
	assert.deepEqual(plain(localPlaySlots(row, lookup)), EXPECTED.localSlots);
	assert.deepEqual(plain(localPlaylistItems(row, lookup)), EXPECTED.localItems);
});

test("items sent to a playlist in this browser are checked as they were", () => {
	const row = added();
	assert.deepEqual(plain(row.settings.items), EXPECTED.localIncoming);
	const said: string[] = [];
	const bad = [
		{ kind: "camera" },
		{ kind: "source" },
		{ kind: "source", url: "blob:x" },
		{ kind: "template_group", pipelineId: "lpipe_one", groupId: "f1" },
		null,
	];
	for (const item of bad) {
		try {
			patchLocalLivestream(row, { op: "add", items: [item] }, lookup);
			said.push("no error");
		} catch (e) {
			said.push((e as Error).message);
		}
	}
	assert.deepEqual(said, EXPECTED.localErrors);
});

test("a rename changes a source's name and hold length, and a template group's name only", () => {
	let row = added();
	row = patchLocalLivestream(row, { op: "rename", itemId: "in-photo", name: "New", durationSec: 12 }, lookup, 3000);
	row = patchLocalLivestream(row, { op: "rename", itemId: "in-group", name: "G2", durationSec: 12 }, lookup, 3000);
	row = patchLocalLivestream(row, { op: "rename", itemId: "in-video", durationSec: 5 }, lookup, 3000);
	assert.deepEqual(plain(row.settings.items), EXPECTED.localRenamed);

	const group: PlaylistItem = { id: "g", kind: "template_group", name: "A", pipelineId: "p", groupId: "g1" };
	// Nothing to change: the same object, as before.
	assert.equal(renameItem(group, { durationSec: 9 }), group);
	assert.deepEqual(renameItem(group, { name: "" }), { ...group, name: "" });
	const source: PlaylistItem = { id: "s", kind: "source", name: "A", url: "https://x/a.png", durationSec: 8 };
	assert.deepEqual(renameItem(source, {}), source);
	assert.deepEqual(renameItem(source, { name: "", durationSec: 3 }), { ...source, name: "", durationSec: 3 });
});
