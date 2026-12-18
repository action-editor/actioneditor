/**
 * A guest's Run later: work kept in this
 * browser, made by an open tab at its time. These are the rules the tab's
 * runner and the bar's list follow.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	applyLocalFieldChanges,
	dueLocalItems,
	keptFilesNote,
	keptJobValues,
	localEditableFields,
	KEEP_FINISHED_MS,
	type LocalScheduledItem,
	orderLocalItems,
	STUCK_RUNNING_MS,
	sweepLocalItems,
} from "../packages/actioneditor-editor/services/local-scheduled-work";

const NOW = Date.parse("2026-12-01T12:00:00Z");

function item(id: string, over: Partial<LocalScheduledItem>): LocalScheduledItem {
	return {
		id,
		kind: "export_video",
		label: id,
		detail: null,
		at: NOW,
		args: {},
		status: "scheduled",
		note: null,
		error: null,
		createdAt: NOW - 1000,
		updatedAt: NOW - 1000,
		...over,
	};
}

test("a tab runs only due, waiting work of a kind it can make, oldest first", () => {
	const items = [
		item("later", { at: NOW + 60_000 }),
		item("due2", { at: NOW - 1000 }),
		item("due1", { at: NOW - 5000 }),
		item("otherKind", { at: NOW - 5000, kind: "gpu_image" }),
		item("ran", { at: NOW - 5000, status: "done" }),
	];
	assert.deepEqual(
		dueLocalItems(items, NOW, new Set(["export_video"])).map((i) => i.id),
		["due1", "due2"],
	);
	assert.deepEqual(
		dueLocalItems(items, NOW, new Set(["export_video", "gpu_image"])).map((i) => i.id),
		["due1", "otherKind", "due2"],
	);
});

test("a run cut off by a closed tab becomes an error; finished rows go after a day", () => {
	const items = [
		item("stuck", { status: "running", updatedAt: NOW - STUCK_RUNNING_MS - 1 }),
		item("busy", { status: "running", updatedAt: NOW - 1000 }),
		item("oldDone", { status: "done", updatedAt: NOW - KEEP_FINISHED_MS - 1 }),
		item("newError", { status: "error", updatedAt: NOW - 1000 }),
	];
	const { stuck, expired } = sweepLocalItems(items, NOW);
	assert.deepEqual(stuck.map((i) => i.id), ["stuck"]);
	assert.deepEqual(expired.map((i) => i.id), ["oldDone"]);
});

test("the bar lists what will run by time, then what ran, newest first", () => {
	const items = [
		item("done-old", { status: "done", updatedAt: NOW - 5000 }),
		item("b", { at: NOW + 2000 }),
		item("done-new", { status: "error", updatedAt: NOW - 1000 }),
		item("a", { at: NOW + 1000, status: "running" }),
	];
	assert.deepEqual(orderLocalItems(items).map((i) => i.id), ["a", "b", "done-new", "done-old"]);
});

test("Run later hides from a guest unless the entry point keeps the work in this browser", () => {
	const src = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/editor/RunLater.tsx"), "utf8");
	assert.match(src, /if \(!guest && !getEditorHost\(\)\.compute\.cloud\) return null;/);
	const toolbar = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/editor/Toolbar.tsx"), "utf8");
	assert.match(toolbar, /registerLocalScheduledRunner\("export_video"/);
	const bar = readFileSync(join(import.meta.dirname, "../components/guest-editor/guest-work-bar.tsx"), "utf8");
	assert.match(bar, /startLocalScheduledTicker\(\)/);
});

test("a paused item waits in the list but no tab runs it", () => {
	const items = [
		item("held", { status: "paused", at: NOW - 60_000 }),
		item("due", { at: NOW - 30_000 }),
	];
	assert.deepEqual(dueLocalItems(items, NOW, new Set(["export_video"])).map((i) => i.id), ["due"]);
	assert.deepEqual(orderLocalItems(items).map((i) => i.id), ["held", "due"]);
	// It is neither stuck nor expired, however long it waits.
	const old = [item("held", { status: "paused", updatedAt: NOW - 10 * KEEP_FINISHED_MS })];
	assert.deepEqual(sweepLocalItems(old, NOW), { stuck: [], expired: [] });
});

test("a waiting item's settings can change, what it works on cannot", () => {
	const gpu = { prompt: "a red bike", count: 2, width: 1024, height: 1024, removeBackground: true };
	assert.deepEqual(
		localEditableFields(gpu).map((f) => f.path.join(".")),
		["prompt", "count", "width", "height", "removeBackground"],
	);
	const exportArgs = { projectId: "p1", projectName: "Ad", settings: { fps: 30, format: "mp4", preset: { a: 1 } } };
	assert.deepEqual(
		localEditableFields(exportArgs).map((f) => f.path.join(".")),
		["settings.fps", "settings.format"],
	);
	const next = applyLocalFieldChanges(exportArgs, [
		{ path: ["settings", "fps"], value: 60 },
		// A value of another type is not written.
		{ path: ["settings", "format"], value: 7 },
		{ path: ["projectId"], value: "p2" },
	]);
	assert.deepEqual(next.settings, { fps: 60, format: "mp4", preset: { a: 1 } });
	assert.equal(exportArgs.settings.fps, 30, "the stored args are not changed in place");
	assert.equal(applyLocalFieldChanges(gpu, [{ path: ["prompt"], value: "a blue bike" }]).prompt, "a blue bike");
});

test("a machine job waits with its texts, numbers and pictures; an empty or unknown value is left out", () => {
	const picture = new File(["png"], "a.png", { type: "image/png" });
	const second = new File(["png"], "b.png", { type: "image/png" });
	const kept = keptJobValues({
		prompt: "a lighthouse",
		durationSec: 3,
		removeBackground: false,
		image: picture,
		images: [second],
		empty: "",
		missing: undefined,
		bad: Number.NaN,
		mixed: [second, "x"],
		none: [],
		object: { a: 1 },
	});
	assert.deepEqual(Object.keys(kept).sort(), ["durationSec", "image", "images", "prompt", "removeBackground"]);
	assert.equal(kept.image, picture);
	assert.deepEqual(kept.images, [second]);
	assert.equal(keptFilesNote(1), "1 file in Sources → This computer.");
	assert.equal(keptFilesNote(2), "2 files in Sources → This computer.");
	// Its prompt and numbers can be changed from the bar; which job it is cannot.
	const fields = localEditableFields({ kindId: "i2v", kindName: "Image to video", values: kept }).map((f) => f.path.join("."));
	assert.deepEqual(fields.sort(), ["values.durationSec", "values.prompt", "values.removeBackground"]);
});

test("a guest can keep From images, any machine job and a post to send for later", () => {
	const runners = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/services/local-scheduled-runners.ts"), "utf8");
	for (const kind of ["GPU_IMAGE_KIND", "GPU_JOB_KIND", "SEND_POST_KIND"]) {
		assert.match(runners, new RegExp(`registerLocalScheduledRunner\\(${kind}, `), kind);
	}
	// A page that cannot send to an account waits instead of failing.
	assert.match(runners, /if \(!currentSendRoute\(true\)\) \{\s*throw new LocalScheduledWait\(/);
	const image = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/editor/GenerateImagePanel.tsx"), "utf8");
	assert.match(image, /mode === "refs" && onOwnMachine && \(keepsOnDevice \|\| onLocalAi\) \? \(\s*<RunLater[\s\S]*?kind: GPU_JOB_KIND,[\s\S]*?kindId: "image_edit"/);
	const machine = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/editor/settings/GpuMachinePanel.tsx"), "utf8");
	assert.match(machine, /\{localOnly && kind \? \(\s*<RunLater\s+guest/);
	const posts = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/editor/LocalPostsPanel.tsx"), "utf8");
	assert.match(posts, /sendTarget\?\.guest && !post\.sentToQueueId \? \(\s*<RunLater\s+guest/);
});
