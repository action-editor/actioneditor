import assert from "node:assert/strict";

/**
 * Regression tests for chunked-source size aggregation:
 *   lib/bulk-generate/source-parts.ts → foldChunkParts
 *
 * A source above SPLIT_THRESHOLD_BYTES is uploaded as N provider files: part 1
 * under the original name, parts 2..N suffixed `.partNofM`. The Sources list
 * shows part 1 only, so without folding, an ~800 MB upload reports the ~270 MB
 * the provider holds for its first part.
 */

import {
	activeWordIndex,
	findPartForFile,
	foldChunkParts,
	foldersBeforeFiles,
	globalToLocal,
	localToGlobal,
	logicalSourceName,
	parseManifest,
	playableParts,
	replaceWordsInRange,
	resolveTranscriptOwnerId,
	totalManifestBytes,
	wordsForPart,
} from "@/lib/bulk-generate/source-parts";

const MB = 1024 * 1024;

/** Mirrors the browser's BoxItem, narrowed to what folding reads. */
type Item = { type: string; name: string; size?: number };

// ── 1. Parts are hidden and their bytes roll into part 1 ─────────────────────
{
	const folded = foldChunkParts<Item>([
		{ type: "file", name: "RWP-Webinar.mp4", size: 270 * MB },
		{ type: "file", name: "RWP-Webinar.part2of3.mp4", size: 280 * MB },
		{ type: "file", name: "RWP-Webinar.part3of3.mp4", size: 255 * MB },
	]);
	assert.equal(folded.length, 1, "parts 2..N stay hidden");
	assert.equal(folded[0].name, "RWP-Webinar.mp4");
	assert.equal(folded[0].size, 805 * MB, "row reports the whole upload");
}

// ── 2. Unsplit listings pass through untouched ───────────────────────────────
{
	const items: Item[] = [
		{ type: "file", name: "clip.mp4", size: 12 * MB },
		{ type: "folder", name: "Archive" },
	];
	assert.equal(foldChunkParts(items), items, "no parts → same array reference");
}

// ── 2b. Folders stay above files, and each group's order is kept ────────────
{
	const ordered = foldersBeforeFiles<Item>([
		{ type: "file", name: "b.mp4" },
		{ type: "folder", name: "Later" },
		{ type: "file", name: "a.mp4" },
		{ type: "folder", name: "Earlier" },
	]);
	assert.deepEqual(
		ordered.map((item) => item.name),
		["Later", "Earlier", "b.mp4", "a.mp4"],
	);
	const filesOnly: Item[] = [{ type: "file", name: "a.mp4" }];
	assert.equal(foldersBeforeFiles(filesOnly), filesOnly);
}

// ── 3. A folder is never mistaken for a part ─────────────────────────────────
{
	const folded = foldChunkParts<Item>([
		{ type: "folder", name: "Webinar.part2of3.mp4" },
		{ type: "file", name: "Webinar.mp4", size: 100 * MB },
	]);
	assert.equal(folded.length, 2, "folder survives the fold");
	assert.equal(folded[1].size, 100 * MB, "folder bytes never counted");
}

// ── 4. Two split sources in one folder don't cross-contaminate ───────────────
{
	const folded = foldChunkParts<Item>([
		{ type: "file", name: "A.mp4", size: 100 * MB },
		{ type: "file", name: "A.part2of2.mp4", size: 50 * MB },
		{ type: "file", name: "B.mp4", size: 200 * MB },
		{ type: "file", name: "B.part2of2.mp4", size: 25 * MB },
	]);
	assert.deepEqual(
		folded.map((f) => [f.name, f.size]),
		[
			["A.mp4", 150 * MB],
			["B.mp4", 225 * MB],
		],
	);
}

// ── 5. A part sharing a basename but a different extension is its own source ─
{
	const folded = foldChunkParts<Item>([
		{ type: "file", name: "talk.mp4", size: 100 * MB },
		{ type: "file", name: "talk.part2of2.mov", size: 40 * MB },
	]);
	assert.deepEqual(
		folded.map((f) => [f.name, f.size]),
		[["talk.mp4", 100 * MB]],
		"only same-extension parts fold in",
	);
}

// ── 6. A provider that omits size never yields NaN ───────────────────────────
{
	const folded = foldChunkParts<Item>([
		{ type: "file", name: "big.mp4" },
		{ type: "file", name: "big.part2of2.mp4", size: 30 * MB },
	]);
	assert.equal(folded[0].size, 30 * MB, "missing part-1 size counts as zero");

	const noPartSize = foldChunkParts<Item>([
		{ type: "file", name: "big.mp4", size: 10 * MB },
		{ type: "file", name: "big.part2of2.mp4" },
	]);
	assert.equal(noPartSize[0].size, 10 * MB, "missing part size counts as zero");
}

// ── 7. Manifest sizes survive a round-trip and total up ──────────────────────
{
	const manifest = parseManifest({
		version: 1,
		totalDurationSec: 2760,
		parts: [
			{ fileId: "a", url: "u", startSec: 0, endSec: 1440, bytes: 400 * MB },
			{ fileId: "b", url: "u", startSec: 1320, endSec: 2760, bytes: 405 * MB },
		],
	});
	assert.ok(manifest);
	assert.equal(manifest.parts[0].bytes, 400 * MB, "per-part bytes preserved");
	assert.equal(manifest.totalBytes, 805 * MB, "total derived when not stored");
}

// ── 8. A stored total wins over re-deriving it ───────────────────────────────
{
	const manifest = parseManifest({
		version: 1,
		totalDurationSec: 100,
		totalBytes: 999 * MB,
		parts: [{ fileId: "a", startSec: 0, endSec: 100, bytes: 400 * MB }],
	});
	assert.equal(manifest?.totalBytes, 999 * MB);
}

// ── 9. Manifests written before sizes existed report no total ────────────────
{
	const legacy = parseManifest({
		version: 1,
		totalDurationSec: 2760,
		parts: [
			{ fileId: "a", startSec: 0, endSec: 1440 },
			{ fileId: "b", startSec: 1320, endSec: 2760 },
		],
	});
	assert.ok(legacy);
	assert.equal(legacy.parts[0].bytes, undefined, "no size invented");
	assert.equal(legacy.totalBytes, undefined, "absent, not zero");
}

// ── 10. One unsized part voids the total rather than understating it ─────────
{
	assert.equal(
		totalManifestBytes([
			{ fileId: "a", startSec: 0, endSec: 10, overlapSec: 0, durationSec: 10, bytes: 5 },
			{ fileId: "b", startSec: 10, endSec: 20, overlapSec: 0, durationSec: 10 },
		]),
		undefined,
		"a partial sum would understate the source",
	);
	assert.equal(totalManifestBytes([]), undefined);
}

// ── 11. wordsForPart slices by start in [startSec, endSec) ───────────────────
{
	const words = [
		{ text: "a", start: 0, end: 0.4 },
		{ text: "b", start: 10, end: 10.3 },
		{ text: "c", start: 1439.5, end: 1440.2 },
		{ text: "d", start: 1440, end: 1440.4 },
		{ text: "e", start: 2000, end: 2000.5 },
	];
	const part1 = { startSec: 0, endSec: 1440, overlapSec: 0, durationSec: 1440, fileId: "a" };
	const part2 = { startSec: 1320, endSec: 2760, overlapSec: 180, durationSec: 1440, fileId: "b" };
	assert.deepEqual(
		wordsForPart(words, part1).map((w) => w.text),
		["a", "b", "c"],
		"part 1 keeps words that start before its end",
	);
	assert.deepEqual(
		wordsForPart(words, part2).map((w) => w.text),
		["c", "d", "e"],
		"part 2 includes the overlap token that starts at 1439.5",
	);
}

// Recheck overlap: word 'c' at 1439.5 is in BOTH parts (start in [1320, 1440)).
{
	const words = [
		{ text: "c", start: 1439.5, end: 1440.2 },
		{ text: "d", start: 1440, end: 1440.4 },
	];
	assert.deepEqual(
		wordsForPart(words, { startSec: 0, endSec: 1440 }).map((w) => w.text),
		["c"],
	);
	assert.deepEqual(
		wordsForPart(words, { startSec: 1320, endSec: 2760 }).map((w) => w.text),
		["c", "d"],
		"overlap words appear on both sides of the seam",
	);
}

// ── 12. replaceWordsInRange splices a part edit back; last write wins ────────
{
	const all = [
		{ text: "hello", start: 0, end: 0.4 },
		{ text: "world", start: 10, end: 10.4 },
		{ text: "overlap", start: 1350, end: 1350.4 },
		{ text: "later", start: 2000, end: 2000.4 },
	];
	const edited = [
		{ text: "hello", start: 0, end: 0.4 },
		{ text: "WORLD", start: 10, end: 10.4 },
		{ text: "overlap", start: 1350, end: 1350.4 },
	];
	const next = replaceWordsInRange(all, 0, 1440, edited);
	assert.deepEqual(
		next.map((w) => w.text),
		["hello", "WORLD", "overlap", "later"],
	);
	const part2fix = replaceWordsInRange(next, 1320, 2760, [
		{ text: "OVERLAP", start: 1350, end: 1350.4 },
		{ text: "later", start: 2000, end: 2000.4 },
	]);
	assert.deepEqual(
		part2fix.map((w) => w.text),
		["hello", "WORLD", "OVERLAP", "later"],
		"seam splice from part 2 overwrites the overlap token",
	);
}

// ── 13. activeWordIndex prefers containment, else last word that started ─────
{
	const words = [
		{ text: "a", start: 1, end: 1.4 },
		{ text: "b", start: 2, end: 2.5 },
		{ text: "c", start: 5, end: 5.3 },
	];
	assert.equal(activeWordIndex(words, 0.5), -1, "before first word");
	assert.equal(activeWordIndex(words, 1.2), 0);
	assert.equal(activeWordIndex(words, 2.1), 1);
	assert.equal(activeWordIndex(words, 3), 1, "gap after b still highlights b");
	assert.equal(activeWordIndex(words, 5.1), 2);
	assert.equal(activeWordIndex([], 1), -1);
}

// ── 14. local ↔ global ───────────────────────────────────────────────────────
{
	const part = { startSec: 1320 };
	assert.equal(localToGlobal(part, 10), 1330);
	assert.equal(globalToLocal(part, 1330), 10);
	assert.equal(globalToLocal(part, 1000), 0, "clamped");
}

// ── 15. Playable parts drop empty slots; part 2 file maps to the owner ───────
{
	const parts = [
		{ fileId: "p1", url: "u1", startSec: 0, endSec: 100, overlapSec: 0, durationSec: 100 },
		{ fileId: "p2", url: "u2", startSec: 80, endSec: 200, overlapSec: 20, durationSec: 120 },
		{ fileId: "", url: undefined, startSec: 180, endSec: 280, overlapSec: 20, durationSec: 100 },
	];
	assert.equal(playableParts(parts).length, 2, "unplayable 3/3 is omitted");
	assert.equal(findPartForFile(parts, { fileId: "p2", name: "talk.part2of3.mp4" })?.fileId, "p2");
	assert.equal(logicalSourceName("talk.part2of3.mp4"), "talk.mp4");
	assert.equal(
		resolveTranscriptOwnerId(
			{ fileId: "p2", name: "talk.part2of3.mp4" },
			{
				p1: {
					transcript_status: "done",
					parts_json: { parts },
				},
			},
			[{ fileId: "p1", name: "talk.mp4" }],
		),
		"p1",
		"part 2 reads the logical source's transcript",
	);
}

console.log("source-part-sizes.test.ts: all assertions passed");
