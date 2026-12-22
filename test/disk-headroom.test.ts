/**
 * A 5 GB split on a machine with little free disk used to fail somewhere in the
 * middle, with whatever error the browser raised and a partial OPFS file left
 * pinning the very quota the retry needed. These tests pin the three properties
 * that fix costs nothing to keep: an unknown quota never blocks, a real shortfall
 * blocks with numbers a user can act on, and every failure path removes what it
 * staged.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	checkHeadroom,
	formatBytes,
	HEADROOM_SLACK_BYTES,
	isQuotaExceeded,
} from "../packages/actioneditor-core/src/storage/disk-headroom";
import { parseLeadingTimestamp } from "../packages/actioneditor-core/src/storage/opfs-staging";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const GB = 1e9;
const headroom = (available: number) => ({
	supported: true,
	usage: 0,
	quota: available,
	available,
});

test("a browser that will not report a quota is never a reason to refuse", () => {
	const check = checkHeadroom({
		requiredBytes: 500 * GB,
		headroom: { supported: false, usage: 0, quota: 0, available: 0 },
		operation: "re-chunk this source",
	});
	assert.equal(check.ok, true, "an unknown quota must not block the feature");
	assert.equal(check.shortfallBytes, 0);
});

test("room for the source plus slack proceeds", () => {
	const check = checkHeadroom({
		requiredBytes: 5 * GB,
		headroom: headroom(5 * GB + HEADROOM_SLACK_BYTES),
		operation: "re-chunk this source",
	});
	assert.equal(check.ok, true);
});

test("a source that fits only by consuming the last byte is refused", () => {
	// Exactly the source size and not a byte more: the write would succeed and
	// leave nothing for autosave, thumbnails or the project record.
	const check = checkHeadroom({
		requiredBytes: 5 * GB,
		headroom: headroom(5 * GB),
		operation: "re-chunk this source",
	});
	assert.equal(check.ok, false);
	assert.equal(check.shortfallBytes, HEADROOM_SLACK_BYTES);
});

test("the refusal names the need, what is free, and the one action that fixes it", () => {
	const check = checkHeadroom({
		requiredBytes: 5 * GB,
		headroom: headroom(1.3 * GB),
		operation: "re-chunk this source",
	});
	assert.equal(check.ok, false);
	assert.match(check.message, /5\.3 GB/, "must state what it needs");
	assert.match(check.message, /1\.3 GB/, "must state what is free");
	assert.match(
		check.message,
		/free up/i,
		"a number without an action is not actionable",
	);
	assert.match(check.message, /re-chunk this source/, "must name what failed");
});

test("bytes read the way a person reads them", () => {
	assert.equal(formatBytes(5.25 * GB), "5.3 GB");
	assert.equal(formatBytes(400 * 1e6), "400 MB");
	assert.equal(formatBytes(0), "0 MB");
	assert.equal(formatBytes(-1), "0 MB");
});

test("out-of-space is recognised however the engine spells it", () => {
	assert.equal(isQuotaExceeded({ name: "QuotaExceededError" }), true);
	assert.equal(isQuotaExceeded({ code: 22 }), true);
	assert.equal(
		isQuotaExceeded(new Error("The quota has been exceeded.")),
		true,
		"engines that only put it in the message must still be caught",
	);
	assert.equal(isQuotaExceeded(new Error("NetworkError")), false);
	assert.equal(isQuotaExceeded(null), false);
});

// ─── the call sites, so the check cannot be quietly bypassed again ───────────

test("the staged split preflights before writing a byte", () => {
	const src = read("lib/media/split.ts");
	const preflight = src.indexOf("assertRoomToStage(");
	const firstWrite = src.indexOf(
		"streamUrlToOpfsFile(",
		src.indexOf("splitUrlIntoParts"),
	);
	assert.ok(preflight > 0, "splitUrlIntoParts must check headroom");
	assert.ok(
		preflight < firstWrite,
		"the check is worthless after the download has started",
	);
	assert.match(
		src,
		/checkHeadroom\(\{[\s\S]*?requiredBytes: sourceBytes \+ partBytes/,
		"staging needs room for the whole source plus one output part",
	);
});

test("every failure path removes the staged file", () => {
	const src = read("lib/media/split.ts");
	const body = src.slice(
		src.indexOf("export async function streamUrlToOpfsFile"),
		src.indexOf("export async function splitUrlIntoParts"),
	);
	// One per throwing path: createWritable, a bad response, and a failed write.
	const removals = body.match(/removeEntry\(safeName\)/g) ?? [];
	assert.ok(
		removals.length >= 3,
		`expected cleanup on each failure path, found ${removals.length}`,
	);
	assert.match(
		body,
		/isQuotaExceeded\(err\)/,
		"a full disk needs its own message",
	);
});

test("a staged file's age comes from its name, and an unreadable name is left alone", () => {
	const now = 1_754_500_000_000;
	assert.equal(
		parseLeadingTimestamp(`rechunk_${now}_clip.mp4`, "rechunk_"),
		now,
	);
	assert.equal(parseLeadingTimestamp(`${now}-clip.mp4`), now);
	assert.equal(
		parseLeadingTimestamp("clip.mp4"),
		null,
		"no timestamp means do not delete: these files are gigabytes of someone's footage",
	);
	assert.equal(
		parseLeadingTimestamp("rechunk_clip.mp4", "rechunk_"),
		null,
		"the prefix alone is not a licence to delete",
	);
});

test("transcribe stages whole sources too, so it preflights before the memory fallback", () => {
	const src = read("lib/transcript/browser.ts");
	const body = src.slice(
		src.indexOf("async function downloadResponseToFile"),
		src.indexOf("async function transcribeLargeFile"),
	);
	const preflight = body.indexOf("checkHeadroom(");
	const fallbackTry = body.indexOf("\ttry {");
	assert.ok(preflight > 0, "the staged transcribe path must check headroom");
	assert.ok(
		preflight < fallbackTry,
		"inside the try, a shortfall would be swallowed and buffered into memory instead",
	);
	assert.match(
		body,
		/throw new Error\(room\.message\)/,
		"a >1.2GB in-memory fallback takes the tab down; fail with the message instead",
	);
});

test("interrupted runs are swept, since nothing else reclaims them", () => {
	const src = read("lib/media/split.ts");
	assert.match(src, /export async function sweepStaleStagedFiles/);
	assert.match(
		src,
		/const swept = await sweepStaleStagedFiles\(\);[\s\S]{0,400}?checkHeadroom/,
		"sweep before measuring, or a past crash decides the next attempt",
	);
});

test("saveMedia distinguishes out-of-space from a generic database error", () => {
	const src = read("packages/actioneditor-core/src/storage/storage-engine.ts");
	assert.match(
		src,
		/isQuotaExceeded\(error\)/,
		"quota errors must be classified",
	);
	assert.match(
		src,
		/async saveMedia[\s\S]*?QUOTA_EXCEEDED[\s\S]*?quotaInfo|async saveMedia[\s\S]*?requested,/,
		"saveMedia must report the numbers behind the failure",
	);
	assert.match(
		src,
		/tx\.onabort/,
		"a full disk aborts the transaction; without this the caller hangs forever",
	);
});

test("an import that cannot be persisted is not reported as a clean success", () => {
	const src = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const importBody = src.slice(
		src.indexOf("importMedia: async (file: File"),
		src.indexOf("deleteMedia: async (mediaId: string)"),
	);
	assert.match(
		importBody,
		/checkHeadroom\(\{[\s\S]*?requiredBytes: file\.size/,
		"decode then discover there is no room is the wrong order",
	);
	assert.match(
		importBody,
		/STORAGE_FULL/,
		"the unused error code is the right one here",
	);
	assert.match(
		importBody,
		/warnings\.push\(/,
		"a blob lost between check and write must still reach the user",
	);
	assert.ok(
		!/catch \(err\) \{\s*console\.error\("\[ProjectStore\] Failed to persist media blob:", err\);\s*\}/.test(
			importBody,
		),
		"the silent console.error swallow must be gone",
	);
});
