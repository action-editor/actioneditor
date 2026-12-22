import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Undoing a media import used to do nothing at all, for two independent reasons.
 *
 * The inverse of `media/import` asked to delete `__LAST_IMPORTED__`, a marker the
 * executor never learned to resolve — it only resolves `__LAST_ADDED__` — so the
 * literal string reached the filter, matched no id, and the undo reported success
 * having changed nothing. And the import the editor actually performs never
 * reached the history in the first place: `importMedia` writes the library with a
 * bare `set()`, so Ctrl+Z after an import reverted whichever edit came before it.
 *
 * These exercise the real executor against the real inverse generator, plus source
 * assertions for the store path, which needs a browser to run.
 */

import { ActionExecutor } from "../packages/actioneditor-core/src/actions/action-executor";
import { InverseActionGenerator } from "../packages/actioneditor-core/src/actions/inverse-action-generator";
import { ActionHistory } from "../packages/actioneditor-core/src/actions/action-history";
import { LAST_ADDED } from "../packages/actioneditor-core/src/types/actions";
import type { Action } from "../packages/actioneditor-core/src/types/actions";
import type { MediaItem, Project } from "../packages/actioneditor-core/src/types/project";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();

function makeProject(): Project {
	return {
		id: "project-1",
		name: "Test",
		createdAt: 0,
		modifiedAt: 0,
		settings: {
			resolution: { width: 1920, height: 1080 },
			frameRate: 30,
			aspectRatio: "16:9",
			backgroundColor: "#000000",
			audioSampleRate: 48000,
		},
		timeline: {
			duration: 0,
			tracks: [],
			subtitles: [],
			markers: [],
		},
		mediaLibrary: { items: [], folders: [] },
	} as unknown as Project;
}

function makeMediaItem(id: string, name: string): MediaItem {
	return {
		id,
		name,
		type: "video",
		fileHandle: null,
		blob: null,
		metadata: {
			duration: 12.5,
			width: 1920,
			height: 1080,
			frameRate: 30,
			codec: "avc1",
			sampleRate: 48000,
			channels: 2,
			fileSize: 4096,
		},
		thumbnailUrl: "blob:thumb",
		waveformData: null,
	} as unknown as MediaItem;
}

function importAction(mediaItem: MediaItem): Action {
	return {
		type: "media/import",
		id: `action-${mediaItem.id}`,
		timestamp: Date.now(),
		params: { mediaItem },
	};
}

async function run(): Promise<void> {
	// --- the marker the generator emits is the one the executor resolves ---

	{
		const generator = new InverseActionGenerator();
		const withFile = {
			type: "media/import",
			id: "a1",
			timestamp: 1,
			params: { file: { name: "clip.mp4", size: 10, type: "video/mp4" } },
		} as unknown as Action;

		const inverse = generator.generate(withFile, makeProject());
		assert.ok(inverse, "an import has an inverse");
		assert.equal(inverse!.type, "media/delete");
		assert.equal(
			inverse!.params.mediaId,
			LAST_ADDED,
			"a fabricated import can only name the media by marker, and it must be the resolvable one",
		);

		const generatorSource = readFileSync(
			join(ROOT, "packages/actioneditor-core/src/actions/inverse-action-generator.ts"),
			"utf8",
		);
		assert.ok(
			!generatorSource.includes("__LAST_IMPORTED__"),
			"the unresolvable marker is gone",
		);
		assert.ok(
			!/["']__LAST_ADDED__["']/.test(generatorSource),
			"markers come from the shared constant so the two ends cannot drift again",
		);
	}

	// --- undo of an import removes that media, and redo brings the same item back ---

	{
		const history = new ActionHistory();
		const executor = new ActionExecutor(history);
		const project = makeProject();
		const item = makeMediaItem("media-a", "a.mp4");

		const result = await executor.execute(importAction(item), project);
		assert.ok(result.success, result.error?.message);
		assert.equal(project.mediaLibrary.items.length, 1);
		assert.equal(
			project.mediaLibrary.items[0].metadata.duration,
			12.5,
			"the decoded item is recorded verbatim, not re-derived with zeroed metadata",
		);

		const undone = await executor.undo(project);
		assert.ok(undone.success, undone.error?.message);
		assert.equal(project.mediaLibrary.items.length, 0, "the import is gone");

		const redone = await executor.redo(project);
		assert.ok(redone.success, redone.error?.message);
		assert.equal(project.mediaLibrary.items.length, 1);
		assert.equal(
			project.mediaLibrary.items[0].id,
			"media-a",
			"redo restores the same id, so clips referencing it still resolve",
		);
		assert.equal(project.mediaLibrary.items[0].metadata.duration, 12.5);
	}

	// --- two imports unwind in order; the marker alone would delete the newer twice ---

	{
		const history = new ActionHistory();
		const executor = new ActionExecutor(history);
		const project = makeProject();

		// Two deliberate edits rather than one bulk drop. Closing the window makes
		// that structural instead of a race against the clock.
		history.setAutoGroupWindow(0);
		await executor.execute(importAction(makeMediaItem("media-a", "a.mp4")), project);
		await executor.execute(importAction(makeMediaItem("media-b", "b.mp4")), project);
		assert.deepEqual(
			project.mediaLibrary.items.map((m) => m.id),
			["media-a", "media-b"],
		);

		await executor.undo(project);
		assert.deepEqual(
			project.mediaLibrary.items.map((m) => m.id),
			["media-a"],
			"the second import is undone first",
		);

		await executor.undo(project);
		assert.deepEqual(
			project.mediaLibrary.items.map((m) => m.id),
			[],
			"the first import is undone too — a marker would have resolved to media-b again",
		);
	}

	// --- a bulk drop is one group, and every item in it is named concretely ---

	{
		const history = new ActionHistory();
		const executor = new ActionExecutor(history);
		const project = makeProject();

		// A drop of three files is one group. The default window is 100 ms of wall
		// clock, which three executes can exceed on a loaded machine — that made this
		// assertion pass or fail depending on host speed rather than on grouping, so
		// widen the window and let the test check the behaviour it names.
		history.setAutoGroupWindow(60_000);
		for (const id of ["media-a", "media-b", "media-c"]) {
			await executor.execute(importAction(makeMediaItem(id, `${id}.mp4`)), project);
		}
		assert.equal(project.mediaLibrary.items.length, 3);
		const entries = history.getHistoryEntries();
		assert.equal(entries.length, 3, "three entries, not one merged entry");
		assert.equal(
			new Set(entries.map((e) => e.groupId)).size,
			1,
			"and all three share a single group, so one undo covers the drop",
		);

		await executor.undo(project);
		assert.deepEqual(
			project.mediaLibrary.items.map((m) => m.id),
			[],
			"one undo clears the whole drop — with a last-added marker two of the three would survive",
		);

		await executor.redo(project);
		assert.deepEqual(
			project.mediaLibrary.items.map((m) => m.id),
			["media-a", "media-b", "media-c"],
			"and redo brings the drop back in order",
		);
	}

	// --- redoing twice cannot duplicate a library entry ---

	{
		const history = new ActionHistory();
		const executor = new ActionExecutor(history);
		const project = makeProject();
		const item = makeMediaItem("media-a", "a.mp4");

		await executor.execute(importAction(item), project);
		await executor.undo(project);
		await executor.redo(project);
		await executor.redo(project);
		assert.equal(
			project.mediaLibrary.items.length,
			1,
			"an exhausted redo stack leaves the library alone",
		);
	}

	// --- an unresolvable marker fails loudly instead of reporting a no-op success ---

	{
		const history = new ActionHistory();
		const executor = new ActionExecutor(history);
		const project = makeProject();
		project.mediaLibrary.items.push(makeMediaItem("media-a", "a.mp4"));

		// Push an inverse naming the marker without ever having applied an import, so
		// nothing is recorded as last added.
		history.push(
			{ type: "media/rename", id: "x", timestamp: 1, params: { mediaId: "media-a", name: "new" } },
			{ type: "media/delete", id: "y", timestamp: 1, params: { mediaId: LAST_ADDED } },
		);

		const undone = await executor.undo(project);
		assert.equal(undone.success, false, "the undo does not claim to have worked");
		assert.match(String(undone.error?.message), /Cannot resolve __LAST_ADDED__/);
		assert.equal(
			project.mediaLibrary.items.length,
			1,
			"and it did not delete something else on the way out",
		);
	}

	// --- the import the editor performs is recorded on the history ---

	{
		const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
		const importBody = store.slice(
			store.indexOf("importMedia: async (file: File"),
			store.indexOf("deleteMedia: async (mediaId: string)"),
		);
		assert.ok(importBody.length > 0, "importMedia still exists");

		assert.ok(
			importBody.includes("actionHistory.push("),
			"importMedia records the import so Ctrl+Z reverts it rather than the edit before it",
		);
		assert.ok(
			importBody.includes('type: "media/import"') &&
				importBody.includes("params: { mediaItem: newMediaItem }"),
			"it records the decoded item, so redo restores the id the saved blob is keyed on",
		);
		assert.ok(
			importBody.includes('type: "media/delete"') &&
				importBody.includes("params: { mediaId: newMediaItem.id }"),
			"the inverse names the concrete id instead of relying on the last-added marker",
		);
		assert.ok(
			importBody.indexOf("saveMediaBlob(") < importBody.indexOf("actionHistory.push("),
			"the blob is stored before the entry that promises redo can find it",
		);
		assert.ok(
			!importBody.includes("deleteMediaBlob("),
			"undoing an import keeps the stored blob, which is what makes redo free",
		);
	}

	// --- the two import implementations agree on shape ---

	{
		const executorSource = readFileSync(
			join(ROOT, "packages/actioneditor-core/src/actions/action-executor.ts"),
			"utf8",
		);
		const importCase = executorSource.slice(
			executorSource.indexOf('case "media/import": {'),
			executorSource.indexOf('case "media/delete": {'),
		);
		assert.ok(
			importCase.includes("params.mediaItem"),
			"the executor prefers an already-decoded item over fabricating one",
		);
		assert.ok(
			importCase.includes("some((item: MediaItem) => item.id === newMediaItem.id)"),
			"re-applying an import is idempotent",
		);

		const validator = readFileSync(
			join(ROOT, "packages/actioneditor-core/src/actions/action-validator.ts"),
			"utf8",
		);
		assert.ok(
			validator.includes("!action.params.file && !action.params.mediaItem"),
			"validation accepts either shape",
		);
	}
}

run().then(() => console.log("media-import-undo tests passed"));
