/**
 * Undoing an import keeps the blob so redo is free. That is correct — until the
 * redo entry disappears (history cap trims it, a new edit clears the redo stack,
 * or the project reloads), at which point the blob is unreachable and permanent.
 * These tests pin the reachability rule and the bias: keep anything history
 * mentions, because a wrong delete costs footage while a wrong keep costs a
 * little disk until the next sweep.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	collectRecoverableMediaIds,
	planOrphanSweep,
} from "../packages/actioneditor-editor/services/media-orphan-sweep";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const rec = (id: string, size: number) => ({ id, blob: { size } as Blob });

test("a blob the library still lists is never touched", () => {
	const plan = planOrphanSweep({
		liveMediaIds: ["a"],
		recoverableMediaIds: [],
		records: [rec("a", 100)],
	});
	assert.deepEqual(plan.orphanIds, []);
	assert.equal(plan.examined, 1);
});

test("an undone import is kept while redo can still replay it", () => {
	const plan = planOrphanSweep({
		liveMediaIds: [],
		recoverableMediaIds: ["undone"],
		records: [rec("undone", 5_000_000)],
	});
	assert.deepEqual(
		plan.orphanIds,
		[],
		"redo must not have to re-decode the file",
	);
});

test("once history forgets it, the blob is collected", () => {
	const plan = planOrphanSweep({
		liveMediaIds: ["live"],
		recoverableMediaIds: [],
		records: [rec("live", 10), rec("trimmed-from-history", 2_000_000)],
	});
	assert.deepEqual(plan.orphanIds, ["trimmed-from-history"]);
	assert.equal(
		plan.orphanBytes,
		2_000_000,
		"and the log can say what it freed",
	);
});

test("reachability reads media ids out of either direction of an entry", () => {
	const ids = collectRecoverableMediaIds([
		{ params: { mediaId: "deleted-by-inverse" } },
		// media/import carries the whole MediaItem; its id is the blob key.
		{ params: { mediaItem: { id: "imported", name: "clip.mp4" } } },
		{ params: { trackId: "t1", mediaId: "used-by-clip", startTime: 0 } },
	]);
	assert.ok(ids.has("deleted-by-inverse"));
	assert.ok(ids.has("imported"));
	assert.ok(ids.has("used-by-clip"));
});

test("nested params are searched, not just the top level", () => {
	const ids = collectRecoverableMediaIds([
		{ params: { batch: [{ clip: { mediaId: "deep" } }] } },
	]);
	assert.ok(
		ids.has("deep"),
		"a grouped edit hides its media ids one level down",
	);
});

test("an entry with no params contributes nothing and does not throw", () => {
	assert.equal(collectRecoverableMediaIds([{}, { params: null }]).size, 0);
});

test("the plan is pure, so a dry run and a real run agree by construction", () => {
	const input = {
		liveMediaIds: ["a"],
		recoverableMediaIds: ["b"],
		records: [rec("a", 1), rec("b", 2), rec("c", 3)],
	};
	assert.deepEqual(planOrphanSweep(input), planOrphanSweep(input));

	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		/sweepOrphanMediaBlobs: async \(dryRun = false\)/.test(store),
		"the store exposes the dry run",
	);
	assert.ok(
		/if \(!dryRun\) \{\s*\n\s*await Promise\.all\(/.test(store),
		"and a dry run computes the same plan without deleting",
	);
});

test("the sweep runs when a project loads, and cannot break loading", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		/void get\(\)\.sweepOrphanMediaBlobs\(\);/.test(store),
		"loadProject triggers it — that is the moment both stacks reset",
	);
	assert.ok(
		/orphan sweep skipped:/.test(store),
		"housekeeping failures are logged, not thrown",
	);
	assert.ok(
		/getRedoEntries\(\)/.test(store),
		"the redo stack counts as reachable, not just undo",
	);
});
