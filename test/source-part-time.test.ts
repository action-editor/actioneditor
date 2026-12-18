/**
 * Time on a split file (lib/source/part-time.ts; plan Track C, C7): a
 * manifest's parts at their starts, a part's time on the whole file and back,
 * which part answers a time, and the overlap two parts both cover. Pure: no
 * database.
 *
 *   pnpm exec tsx --test test/source-part-time.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PART_OVERLAP_SEC, resolveWindowToPart, type SourcePart } from "../lib/bulk-generate/source-parts";
import {
	dedupeOverlap,
	type FilePart,
	MANIFEST_MAX_PARTS,
	type ManifestParts,
	nextStartMs,
	partAt,
	partEndMs,
	partsHolding,
	partsOfManifest,
	localSec,
	wholeMs,
	wholeSec,
} from "../lib/source/part-time";
import * as R from "../lib/source/store/records";
import { addressAt } from "../lib/source/store/store/scope";
import type { ScopeFile } from "../lib/source/store/store/types";

/** A two-hour upload split as lib/media/split.ts splits one: keyframe starts, 180 s of overlap. */
const SPLIT: SourcePart[] = [
	{ fileId: "talk", startSec: 0, endSec: 1617.35, overlapSec: 0, durationSec: 1617.35 },
	{ fileId: "talk.part2of3", startSec: 1437.3466666666666, endSec: 3054.69, overlapSec: 180, durationSec: 1617.343333 },
	{ fileId: "talk.part3of3", startSec: 2874.6933333333332, endSec: 4100, overlapSec: 180, durationSec: 1225.306667 },
];
const MANIFEST = { version: 1, totalDurationSec: 4100, totalBytes: 3_000_000_000, parts: SPLIT };

function planned(raw: unknown, first = "talk"): ManifestParts {
	const out = partsOfManifest(first, raw);
	assert.ok(!("refused" in out), `refused: ${JSON.stringify(out)}`);
	return out;
}

test("a manifest's parts: each at Math.round(startSec * 1000), part 1 at 0, ids trimmed, lengths kept", () => {
	const { parts, skipped } = planned(MANIFEST);
	assert.deepEqual(
		parts.map((p) => [p.part, p.fileId, p.offsetMs, p.durationMs]),
		[
			[1, "talk", 0, 1_617_350],
			[2, "talk.part2of3", 1_437_347, 1_617_343],
			[3, "talk.part3of3", 2_874_693, 1_225_307],
		],
	);
	assert.deepEqual(skipped, []);
	for (const p of parts) assert.equal(p.offsetMs, Math.round(SPLIT[p.part - 1].startSec * 1000));

	// A part with no id is skipped (nothing names it); its start still counts for the order.
	const holed = planned({ parts: [{ fileId: " talk ", startSec: 0 }, { fileId: "", startSec: 600, endSec: 1380 }, { startSec: 1200 }, { fileId: "c", startSec: 1800 }] });
	assert.deepEqual(
		holed.parts.map((p) => [p.part, p.fileId, p.offsetMs, p.durationMs]),
		[
			[1, "talk", 0, null],
			[4, "c", 1_800_000, null],
		],
	);
	assert.deepEqual(holed.skipped, [2, 3]);
	assert.equal(planned({ parts: [{ fileId: "talk", startSec: 0.0004 }, { fileId: "b", startSec: 1.0005 }] }).parts[1].offsetMs, 1001, "half a millisecond rounds up");
	assert.equal(planned({ parts: [{ fileId: "talk", startSec: 0, endSec: 10 }, { fileId: "b", startSec: 5, endSec: 20 }] }).parts[1].durationMs, 15_000, "length from the end when no duration");
});

test("a manifest that proves nothing is refused with its reason, as source_file_join_parts refuses it", () => {
	const refusal = (raw: unknown, first = "a") => {
		const out = partsOfManifest(first, raw);
		return "refused" in out ? out.refused : "parts";
	};
	const two = (b: Record<string, unknown>) => ({ parts: [{ fileId: "a", startSec: 0 }, b] });
	assert.equal(refusal(null), "no-manifest");
	assert.equal(refusal({ parts: "x" }), "no-manifest");
	assert.equal(refusal([{ fileId: "a", startSec: 0 }]), "no-manifest", "a bare list is not a manifest");
	assert.equal(refusal({ parts: [{ fileId: "a", startSec: 0 }] }), "single");
	assert.equal(refusal({ parts: [{ fileId: "a.part1of2", startSec: 0 }, { fileId: "a.part2of2", startSec: 40 }] }), "not-own", "a re-chunk lists new copies of a file that stays whole");
	assert.equal(refusal(two({ fileId: "b", startSec: 40 }), " "), "not-own");
	assert.equal(refusal(two({ fileId: "b", startSec: "40" })), "bad");
	assert.equal(refusal(two({ fileId: "b" })), "bad");
	assert.equal(refusal(two({ fileId: "b", startSec: -1 })), "bad");
	assert.equal(refusal(two({ fileId: "b", startSec: Number.NaN })), "bad");
	assert.equal(refusal(two({ fileId: "b", startSec: 2_147_483.648 })), "bad", "past what offset_ms holds");
	assert.equal(refusal(two({ fileId: "b", startSec: 2_147_483.647 })), "parts", "the last start offset_ms holds");
	assert.equal(refusal({ parts: [{ fileId: "a", startSec: 0 }, "b"] }), "bad");
	assert.equal(refusal({ parts: [{ fileId: "a", startSec: 5 }, { fileId: "b", startSec: 40 }] }), "bad", "part 1 must start the file");
	assert.equal(refusal({ parts: [{ fileId: "a", startSec: 0 }, { fileId: "b", startSec: 40 }, { fileId: "c", startSec: 40.0001 }] }), "bad", "the same millisecond twice");
	assert.equal(refusal({ parts: [{ fileId: "a", startSec: 0 }, { fileId: "b", startSec: 40 }, { fileId: "b", startSec: 80 }] }), "bad");
	assert.equal(refusal({ parts: [{ fileId: "a", startSec: 0 }, { fileId: "a", startSec: 40 }] }), "bad");
	const many = Array.from({ length: MANIFEST_MAX_PARTS + 1 }, (_, i) => ({ fileId: i ? `p${i}` : "a", startSec: i }));
	assert.equal(refusal({ parts: many }), "bad");
	assert.equal(refusal({ parts: many.slice(0, MANIFEST_MAX_PARTS) }), "parts");
});

test("a part's time on the whole file is the records' time: ms(local) + offset, and back", async () => {
	const file = await R.recordFile("00000000-0000-4000-8000-00000000c7c7");
	const part = { fileId: "talk.part2of3", offsetMs: 1_437_347 };
	for (const local of [0, 0.0004, 0.0005, 1.0005, 30, 30.25, 179.9995, 1617.343]) {
		const [frame] = R.framesFromRows(file, { moments: [{ t_sec: local, model: "qwen3vl-8b", kind: "caption", caption: "Two people at a desk" }] }, { offsetMs: part.offsetMs });
		assert.equal(wholeMs(part, local), frame.t0_ms, `local ${local}`);
	}
	assert.equal(wholeMs(part, -3), part.offsetMs, "a time before the part is its start");
	assert.equal(wholeSec(part, 30), 1467.347);
	assert.ok(Math.abs(localSec(part, 1467.347) - 30) < 1e-9);
	assert.ok(Math.abs(localSec(part, wholeSec(part, 812.5)) - 812.5) < 1e-9);
	assert.equal(localSec(part, 1000), 0, "before the part: 0");
	assert.equal(wholeSec({ offsetMs: 0 }, 12.5), 12.5);
});

test("the part that answers a time is the latest that starts at or before it", () => {
	const { parts } = planned(MANIFEST);
	const [one, two, three] = parts;
	assert.equal(partAt(parts, 0), one);
	assert.equal(partAt(parts, two.offsetMs - 1), one, "the overlap before part 2 starts is part 1's");
	assert.equal(partAt(parts, two.offsetMs), two, "a part answers from its own start");
	assert.equal(partAt(parts, three.offsetMs - 1), two, "part 2's overlap past part 3's start is part 3's");
	assert.equal(partAt(parts, three.offsetMs), three);
	assert.equal(partAt(parts, 99_000_000), three, "past the end: the last part");
	assert.equal(partAt(parts.slice(1), 1000), null, "before the first part given");
	const copy = { fileId: "talk-copy", offsetMs: 0 };
	assert.equal(partAt([one, copy, two], 5), one, "of parts that start together, the first given");
	assert.equal(partAt([copy, one, two], 5), copy);
	assert.equal(nextStartMs(parts, 0), two.offsetMs);
	assert.equal(nextStartMs(parts, two.offsetMs), three.offsetMs);
	assert.equal(nextStartMs(parts, three.offsetMs), null);
});

test("the answering part agrees with resolveWindowToPart inside the file and with the scope's addressAt", () => {
	const { parts } = planned(MANIFEST);
	const scopeFile: ScopeFile = {
		key: "0123456789abcdef0123",
		canonical: "00000000-0000-4000-8000-00000000c7c7",
		addresses: parts.map((p) => ({ provider: "HighLevel", fileId: p.fileId, offsetMs: p.offsetMs })),
	};
	for (let t = 0; t < MANIFEST.totalDurationSec; t += 7) {
		const mine = partAt(parts, Math.round(t * 1000));
		assert.equal(mine?.fileId, resolveWindowToPart(SPLIT, t, t)?.part.fileId, `t ${t}`);
		assert.equal(mine?.fileId, addressAt(scopeFile, Math.round(t * 1000))?.fileId, `t ${t}`);
	}
});

test("where a part's footage ends, and the overlap two parts hold", () => {
	const { parts } = planned(MANIFEST);
	const [one, two, three] = parts;
	assert.equal(partEndMs(parts, one), 1_617_350, "start plus its running time");
	const bare: FilePart[] = parts.map(({ fileId, offsetMs }) => ({ fileId, offsetMs }));
	assert.equal(partEndMs(bare, bare[0]), two.offsetMs + DEFAULT_PART_OVERLAP_SEC * 1000, "without one: the next start plus the overlap");
	assert.equal(partEndMs(bare, bare[0], 120), two.offsetMs + 120_000, "an upload split with another overlap");
	assert.equal(partEndMs(bare, bare[2]), null, "a last part of unknown length");
	assert.deepEqual(partsHolding(parts, two.offsetMs - 1), [one]);
	assert.deepEqual(partsHolding(parts, two.offsetMs), [one, two], "the overlap: both parts hold it");
	assert.deepEqual(partsHolding(parts, one.offsetMs + 1_617_349), [one, two]);
	assert.deepEqual(partsHolding(parts, one.offsetMs + 1_617_350), [two], "part 1's footage ends");
	assert.deepEqual(partsHolding(parts, 4_100_000), [], "past the last part's end");
	assert.deepEqual(partsHolding(bare, 99_000_000), [bare[2]], "a last part of unknown length holds what follows");
	assert.equal(partAt(parts, three.offsetMs), three);
});

test("records two parts made of their overlap are kept once, from the answering part, in order", () => {
	const { parts } = planned(MANIFEST);
	const [one, two] = parts;
	// One still every 10 s of each part's own footage, part 1 then part 2.
	type Still = { part: FilePart; local: number };
	const stills: Still[] = [];
	for (const p of [one, two]) {
		for (let local = 0; local * 1000 < (p.durationMs ?? 0); local += 10) stills.push({ part: p, local });
	}
	const at = (s: Still) => ({ part: s.part, t0Ms: wholeMs(s.part, s.local) });
	// The parts whose stills are merged: part 3's are not here, so it answers nothing.
	const merged = [one, two];
	const kept = dedupeOverlap(merged, stills, at);
	const overlap = stills.filter((s) => partsHolding(merged, at(s).t0Ms).length === 2);
	assert.ok(overlap.length > 30, "the 180 s overlap holds stills of both parts");
	for (const s of kept) assert.equal(partAt(merged, at(s).t0Ms), s.part, "each kept still is its answering part's");
	assert.ok(kept.every((s) => s.part === one ? at(s).t0Ms < two.offsetMs : at(s).t0Ms >= two.offsetMs));
	assert.equal(kept.length, stills.length - stills.filter((s) => s.part === one && at(s).t0Ms >= two.offsetMs).length);
	assert.deepEqual(kept, stills.filter((s) => kept.includes(s)), "order kept");
	const times = kept.map((s) => at(s).t0Ms);
	assert.deepEqual(times, [...times].sort((a, b) => a - b), "one timeline, no time twice");
	assert.equal(new Set(times).size, times.length);

	// A part left out answers nothing: the part before it keeps its overlap. Given, it answers its stretch.
	assert.equal(dedupeOverlap([one], stills.filter((s) => s.part === one), at).length, stills.filter((s) => s.part === one).length);
	const twoOnly = stills.filter((s) => s.part === two);
	assert.equal(dedupeOverlap(parts, twoOnly, at).length, twoOnly.filter((s) => at(s).t0Ms < parts[2].offsetMs).length, "part 3 given: part 2's overlap past its start is part 3's");
	// A part and a copy of it answer alike.
	const copy = { fileId: "talk-copy", offsetMs: 0 };
	assert.equal(dedupeOverlap([one, copy, two], [{ part: copy, local: 5 }], at).length, 1);
});
