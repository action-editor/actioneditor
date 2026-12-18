import assert from "node:assert/strict";

/**
 * Mask undo steps have to survive a reload like any other clip history entry.
 * They are the only entry type whose snapshots are *arrays* (a clip's whole mask
 * list) rather than a single clip object, and whose `clipData` can legitimately
 * be empty — creating a clip's first mask has an empty "before". Both of those
 * interact with the validation filter in `deserializeHistory`, so they are
 * covered explicitly here.
 */

import {
	serializeHistory,
	deserializeHistory,
	MAX_PERSISTED_HISTORY_ENTRIES,
	MAX_PERSISTED_HISTORY_BYTES,
} from "../packages/actioneditor-editor/stores/history-persistence";
import type { ClipHistoryEntry } from "../packages/actioneditor-editor/stores/project/types";

function mask(id: string, clipId: string, feathering = 0) {
	return {
		id,
		clipId,
		type: "drawn" as const,
		path: {
			points: [
				{ x: 0.1, y: 0.2 },
				{ x: 0.8, y: 0.2 },
				{ x: 0.5, y: 0.9 },
			],
			closed: true,
		},
		feathering,
		inverted: false,
		expansion: 0,
		opacity: 1,
		keyframes: [],
	};
}

function maskEntry(
	clipId: string,
	before: unknown[],
	after: unknown[],
	timestamp = 1_700_000_000_000,
): ClipHistoryEntry {
	return {
		type: "mask",
		action: "property-change",
		clipId,
		trackId: "track-1",
		clipData: before as never,
		beforeSnapshot: before,
		afterSnapshot: after,
		timestamp,
	};
}

// ── A mask edit round-trips intact ──
{
	const before = [mask("m1", "clip-1", 0)];
	const after = [mask("m1", "clip-1", 12)];
	const restored = deserializeHistory(serializeHistory([maskEntry("clip-1", before, after)]));

	assert.equal(restored.length, 1, "mask entry survives the round-trip");
	assert.equal(restored[0].type, "mask", "entry type is preserved");
	assert.equal(restored[0].action, "property-change", "action is preserved");
	assert.deepEqual(restored[0].beforeSnapshot, before, "before snapshot is intact");
	assert.deepEqual(restored[0].afterSnapshot, after, "after snapshot is intact");
}

// ── Creating a clip's first mask has an empty "before" ──
{
	// `deserializeHistory` requires `clipData != null`; an empty array must not
	// be treated as missing, or undoing "add the first mask" would be dropped.
	const restored = deserializeHistory(
		serializeHistory([maskEntry("clip-1", [], [mask("m1", "clip-1")])]),
	);
	assert.equal(restored.length, 1, "an empty before-snapshot survives");
	assert.deepEqual(restored[0].beforeSnapshot, [], "empty before is preserved as []");
}

// ── Deleting a clip's last mask has an empty "after" ──
{
	const restored = deserializeHistory(
		serializeHistory([maskEntry("clip-1", [mask("m1", "clip-1")], [])]),
	);
	assert.equal(restored.length, 1, "an empty after-snapshot survives");
	assert.deepEqual(restored[0].afterSnapshot, [], "empty after is preserved as []");
}

// ── Snapshots stay arrays, which is what the restore path requires ──
{
	// `restoreClipFromSnapshot` bails on a mask entry unless the snapshot is an
	// array, so a round-trip that degraded it to an object would silently break
	// undo after a reload.
	const restored = deserializeHistory(
		serializeHistory([maskEntry("clip-1", [mask("m1", "clip-1")], [])]),
	);
	assert.ok(Array.isArray(restored[0].beforeSnapshot), "before stays an array");
	assert.ok(Array.isArray(restored[0].afterSnapshot), "after stays an array");
}

// ── Mask entries mix with other clip types without disturbing them ──
{
	const textEntry: ClipHistoryEntry = {
		type: "text",
		action: "property-change",
		clipId: "text-1",
		trackId: "track-2",
		clipData: { id: "text-1" } as never,
		beforeSnapshot: { style: { fontSize: 40 } },
		afterSnapshot: { style: { fontSize: 60 } },
		timestamp: 1_700_000_000_001,
	};
	const restored = deserializeHistory(
		serializeHistory([
			textEntry,
			maskEntry("clip-1", [], [mask("m1", "clip-1")]),
			textEntry,
		]),
	);
	assert.equal(restored.length, 3, "mixed history survives");
	assert.deepEqual(
		restored.map((e) => e.type),
		["text", "mask", "text"],
		"order and types are preserved",
	);
}

// ── The cap keeps the most recent entries ──
{
	const many: ClipHistoryEntry[] = Array.from(
		{ length: MAX_PERSISTED_HISTORY_ENTRIES + 10 },
		(_unused, i) => maskEntry(`clip-${i}`, [], [mask(`m${i}`, `clip-${i}`)]),
	);
	const restored = deserializeHistory(serializeHistory(many));
	assert.equal(
		restored.length,
		MAX_PERSISTED_HISTORY_ENTRIES,
		"history is capped",
	);
	assert.equal(
		restored[restored.length - 1].clipId,
		`clip-${many.length - 1}`,
		"the most recent entry is kept",
	);
}

// ── Large mask paths are held to a byte budget ──
{
	// A freehand mask can hold 300 points, and each entry stores the clip's mask
	// list twice. 50 such entries measure ~1.6 MB, which would bloat the
	// ShotStack edit JSON that every save writes.
	const fatPoints = Array.from({ length: 300 }, (_unused, i) => ({
		x: 0.1234567 + i * 1e-6,
		y: 0.7654321 + i * 1e-6,
	}));
	const fatMask = (id: string) => ({
		...mask(id, "clip-1"),
		path: { points: fatPoints, closed: true },
	});
	// Entries must be distinguishable, or dropping from either end would look
	// identical and the test could not tell oldest-first from newest-first.
	const fat: ClipHistoryEntry[] = Array.from({ length: 50 }, (_unused, i) =>
		maskEntry(`clip-${i}`, [fatMask(`m${i}`)], [fatMask(`m${i}`)]),
	);

	const json = serializeHistory(fat);
	assert.ok(
		json.length <= MAX_PERSISTED_HISTORY_BYTES,
		`serialized history must stay within the budget (was ${json.length})`,
	);

	const restored = deserializeHistory(json);
	assert.ok(restored.length > 0, "some recent history still survives");
	assert.ok(restored.length < 50, "oversized history is trimmed");
	assert.ok(
		Array.isArray(restored[0].beforeSnapshot),
		"surviving entries are whole, not truncated mid-entry",
	);
	assert.equal(
		restored[restored.length - 1].clipId,
		"clip-49",
		"trimming drops oldest first, so the newest edit is the one kept",
	);
	assert.deepEqual(
		restored[restored.length - 1].afterSnapshot,
		[fatMask("m49")],
		"the most recent entry is kept intact, not truncated",
	);
}

// ── A single pathologically large entry is dropped, not persisted ──
{
	const hugePoints = Array.from({ length: 300 }, (_unused, i) => ({
		x: i / 300,
		y: i / 300,
	}));
	const hugeSnapshot = Array.from({ length: 40 }, (_unused, i) => ({
		...mask(`m${i}`, "clip-1"),
		path: { points: hugePoints, closed: true },
	}));
	const json = serializeHistory([maskEntry("clip-1", hugeSnapshot, hugeSnapshot)]);
	assert.ok(
		json.length <= MAX_PERSISTED_HISTORY_BYTES,
		"one oversized entry does not blow the budget",
	);
	assert.deepEqual(deserializeHistory(json), [], "it is dropped rather than saved");
}

// ── Small histories are not trimmed ──
{
	// The budget must not silently cost depth for ordinary edits.
	const small: ClipHistoryEntry[] = Array.from({ length: 40 }, (_unused, i) =>
		maskEntry(`clip-${i}`, [], [mask(`m${i}`, `clip-${i}`)]),
	);
	const restored = deserializeHistory(serializeHistory(small));
	assert.equal(restored.length, 40, "a modest history is kept in full");
}

// ── Malformed mask entries are rejected rather than crashing undo ──
{
	const restored = deserializeHistory(
		JSON.stringify([
			{ type: "mask", action: "property-change", clipId: "c1" }, // no clipData
			{ type: "mask", action: "property-change", clipData: [] }, // no clipId
			maskEntry("clip-ok", [], [mask("m1", "clip-ok")]),
		]),
	);
	assert.equal(restored.length, 1, "only the well-formed entry survives");
	assert.equal(restored[0].clipId, "clip-ok", "the valid entry is the one kept");
}

// ── A recorded timestamp survives the round-trip ──
{
	const restored = deserializeHistory(
		serializeHistory([maskEntry("clip-1", [], [mask("m1", "clip-1")], 1_699_999_999_999)]),
	);
	assert.equal(
		restored[0].timestamp,
		1_699_999_999_999,
		"undo picks between two stacks by timestamp, so it has to persist exactly",
	);
}

// ── A history written before entries carried a timestamp still loads ──
{
	// Undo compares timestamps across the clip and action stacks; an entry without
	// one would sort nowhere and never win the comparison, so a project saved by an
	// older build would come back with its history present but unreachable.
	const legacy = [
		{ type: "mask", action: "property-change", clipId: "c1", trackId: "t", clipData: [] },
		{ type: "text", action: "create", clipId: "c2", trackId: "t", clipData: { id: "c2" } },
	];
	const before = Date.now();
	const restored = deserializeHistory(JSON.stringify(legacy));
	assert.equal(restored.length, 2, "legacy entries are not rejected");
	for (const entry of restored) {
		assert.equal(typeof entry.timestamp, "number", "every entry gets a timestamp");
		assert.ok(Number.isFinite(entry.timestamp), "and it is a real number");
		assert.ok(
			entry.timestamp <= before,
			"a restored edit predates anything this session records",
		);
	}
	assert.ok(
		restored[0].timestamp < restored[1].timestamp,
		"array order is the only ordering evidence available, so it is preserved",
	);
}

// ── Corrupt JSON degrades to empty rather than throwing ──
{
	assert.deepEqual(deserializeHistory("{not json"), [], "bad JSON yields no history");
	assert.deepEqual(deserializeHistory(""), [], "empty string yields no history");
	assert.deepEqual(deserializeHistory(null), [], "null yields no history");
}

console.log("mask-history-persistence.test.ts: all assertions passed");
