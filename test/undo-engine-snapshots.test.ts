/**
 * Five features kept their state in a module-level engine instead of on the
 * project — particles, background removal, adjustment layers, compound clips,
 * motion tracks. All five persisted, and none of them were undoable: adding an
 * emitter or nesting a selection recorded nothing, so Ctrl+Z afterwards reverted
 * whatever edit came before instead.
 *
 * The first half drives the real recorder against a stand-in engine, because the
 * behaviour that matters is timing and baselines rather than any one engine's
 * state shape: a load is not an edit, an undo is not an edit, and a change that
 * ends where it started is not an edit either.
 *
 * The second half reads the engines and the store, since a recorder wired to a
 * mutator that never announces itself is the bug being fixed.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ActionHistory } from "../packages/actioneditor-core/src/actions/action-history";
import type { Action } from "../packages/actioneditor-core/src/types/actions";
import {
	DEFAULT_MAX_SNAPSHOT_BYTES,
	EngineHistoryRecorder,
	HeldState,
	HOLD_AS_TEXT_BYTES,
	type EngineHistoryTarget,
} from "../packages/actioneditor-editor/stores/engine-history";
import { describeClipHistoryEntry } from "../packages/actioneditor-editor/stores/history-order";
import {
	deserializeHistory,
	MAX_PERSISTED_HISTORY_BYTES,
	serializeHistory,
} from "../packages/actioneditor-editor/stores/history-persistence";
import type { ClipHistoryEntry } from "../packages/actioneditor-editor/stores/project/types";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const action = (type: string, params: Record<string, unknown>): Action =>
	({
		type,
		id: `${type}-${Math.random()}`,
		timestamp: Date.now(),
		params,
	}) as Action;

/** A stand-in for one of the engines: some state, and a change announcement. */
function fakeEngine(initial: unknown[] = []) {
	let state = initial;
	const listeners = new Set<() => void>();
	return {
		set(next: unknown[]) {
			state = next;
			for (const l of listeners) l();
		},
		read: () => state,
		target: (type: string): EngineHistoryTarget => ({
			type: type as EngineHistoryTarget["type"],
			capture: () => state,
			restore: (snapshot) => {
				state = snapshot as unknown[];
				for (const l of listeners) l();
			},
			subscribe: (onChange) => {
				listeners.add(onChange);
				return () => listeners.delete(onChange);
			},
		}),
	};
}

function harness(
	engine: ReturnType<typeof fakeEngine>,
	options: { debounceMs?: number; maxSnapshotBytes?: number } = {},
) {
	const pushed: ClipHistoryEntry[] = [];
	const recorder = new EngineHistoryRecorder(
		[engine.target("engine:particles")],
		{
			debounceMs: options.debounceMs ?? 0,
			maxSnapshotBytes: options.maxSnapshotBytes,
			push: (entry) => pushed.push(entry),
		},
	);
	recorder.start();
	return { recorder, pushed };
}

test("an engine edit becomes one undoable step with both sides recorded", () => {
	const engine = fakeEngine([{ id: "a" }]);
	const { recorder, pushed } = harness(engine);

	engine.set([{ id: "a" }, { id: "b" }]);
	recorder.commitPending();

	assert.equal(pushed.length, 1, "the edit was recorded");
	const entry = pushed[0];
	assert.equal(entry.action, "property-change");
	assert.deepEqual(entry.beforeSnapshot, [{ id: "a" }]);
	assert.deepEqual(entry.afterSnapshot, [{ id: "a" }, { id: "b" }]);
	assert.ok(entry.timestamp > 0, "and it is timestamped, so it can be ordered");
});

test("a burst of edits during one gesture is a single step", () => {
	const engine = fakeEngine([{ n: 0 }]);
	const { recorder, pushed } = harness(engine, { debounceMs: 10_000 });

	// A slider drag: many announcements inside one window.
	for (let n = 1; n <= 20; n++) engine.set([{ n }]);
	recorder.commitPending();

	assert.equal(pushed.length, 1, "twenty announcements, one undo press");
	assert.deepEqual(pushed[0].beforeSnapshot, [{ n: 0 }]);
	assert.deepEqual(pushed[0].afterSnapshot, [{ n: 20 }]);
});

test("a change that ends where it started costs no undo press", () => {
	const engine = fakeEngine([{ n: 0 }]);
	const { recorder, pushed } = harness(engine, { debounceMs: 10_000 });

	engine.set([{ n: 5 }]);
	engine.set([{ n: 0 }]);
	recorder.commitPending();

	assert.equal(pushed.length, 0);
});

test("what the editor finds out about a clip by itself is no step of its own", () => {
	const engine = fakeEngine([{ id: "model" }]);
	const { recorder, pushed } = harness(engine, { debounceMs: 10_000 });

	recorder.carry("engine:particles", () => engine.set([{ id: "model", size: 2 }]));
	recorder.commitPending();
	assert.equal(pushed.length, 0, "opening a project to look at it gives nothing to undo");

	engine.set([{ id: "model", size: 2, x: 5 }]);
	recorder.commitPending();
	assert.equal(pushed.length, 1);
	assert.deepEqual(pushed[0].beforeSnapshot, [{ id: "model", size: 2 }], "and undoing the next edit keeps it");
});

test("what it finds out during an edit goes with that edit", () => {
	const engine = fakeEngine([]);
	const { recorder, pushed } = harness(engine, { debounceMs: 10_000 });

	engine.set([{ id: "model" }]);
	recorder.carry("engine:particles", () => engine.set([{ id: "model", size: 2 }]));
	recorder.commitPending();
	assert.equal(pushed.length, 1, "the edit is not lost, and is one step");
	assert.deepEqual(pushed[0].beforeSnapshot, []);
	assert.deepEqual(pushed[0].afterSnapshot, [{ id: "model", size: 2 }]);
});

test("the snapshots are detached from the engine's own objects", () => {
	const live = { id: "a", value: 1 };
	const engine = fakeEngine([live]);
	const { recorder, pushed } = harness(engine);

	engine.set([live, { id: "b", value: 2 }]);
	recorder.commitPending();
	// The engine hands back live objects in places; a mutation afterwards must not
	// rewrite history, or the "before" state drifts to match the "after" and undo
	// restores nothing.
	live.value = 99;

	assert.deepEqual(pushed[0].beforeSnapshot, [{ id: "a", value: 1 }]);
	assert.deepEqual(pushed[0].afterSnapshot, [
		{ id: "a", value: 1 },
		{ id: "b", value: 2 },
	]);
});

test("undoing puts the engine back and does not itself count as an edit", () => {
	const engine = fakeEngine([{ id: "a" }]);
	const { recorder, pushed } = harness(engine);

	engine.set([{ id: "a" }, { id: "b" }]);
	recorder.commitPending();
	assert.equal(pushed.length, 1);

	const restored = recorder.restore(
		"engine:particles",
		pushed[0].beforeSnapshot,
	);
	recorder.commitPending();

	assert.equal(restored, true);
	assert.deepEqual(engine.read(), [{ id: "a" }], "the engine went back");
	assert.equal(
		pushed.length,
		1,
		"the engines announce a change while loading; recording it would push the undo onto the undo stack",
	);
});

test("redo works from the same entry, and the next edit builds on it", () => {
	const engine = fakeEngine([{ id: "a" }]);
	const { recorder, pushed } = harness(engine);

	engine.set([{ id: "a" }, { id: "b" }]);
	recorder.commitPending();
	recorder.restore("engine:particles", pushed[0].beforeSnapshot);
	recorder.restore("engine:particles", pushed[0].afterSnapshot);
	assert.deepEqual(engine.read(), [{ id: "a" }, { id: "b" }]);

	engine.set([{ id: "a" }, { id: "b" }, { id: "c" }]);
	recorder.commitPending();

	assert.equal(pushed.length, 2);
	assert.deepEqual(
		pushed[1].beforeSnapshot,
		[{ id: "a" }, { id: "b" }],
		"the redone state is the baseline for the next edit, not the pre-undo one",
	);
});

test("opening a project is not an edit, however different the state", () => {
	const engine = fakeEngine([{ id: "old-project" }]);
	const { recorder, pushed } = harness(engine);

	// hydrateEnginesFromProject, then the store's resync.
	engine.set([{ id: "new-project" }]);
	recorder.resyncAll();
	recorder.commitPending();
	assert.equal(pushed.length, 0, "a load is not undoable");

	engine.set([{ id: "new-project" }, { id: "first-real-edit" }]);
	recorder.commitPending();
	assert.deepEqual(
		pushed[0].beforeSnapshot,
		[{ id: "new-project" }],
		"and the first edit afterwards undoes to the loaded state, not the previous project's",
	);
});

test("a state too large to keep is refused rather than kept", () => {
	const engine = fakeEngine([]);
	const { recorder, pushed } = harness(engine, { maxSnapshotBytes: 200 });

	engine.set([{ pad: "x".repeat(500) }]);
	recorder.commitPending();
	assert.equal(
		pushed.length,
		0,
		"the stack is not allowed to grow without bound",
	);

	// And once the state is small again the recorder resumes: the guard is per
	// entry, not a latch that disables the engine for the session.
	engine.set([{ small: true }]);
	recorder.resyncAll();
	engine.set([{ small: true }, { alsoSmall: true }]);
	recorder.commitPending();
	assert.equal(pushed.length, 1);
});

test("a tracking result of many megabytes is undone and redone, and its text is kept once", () => {
	const track = (x: number) => [{ path: `${x}`.repeat(HOLD_AS_TEXT_BYTES + 10) }];
	const engine = fakeEngine([]);
	const { recorder, pushed } = harness(engine);
	engine.set(track(1));
	recorder.commitPending();
	engine.set(track(2));
	recorder.commitPending();
	assert.equal(pushed.length, 2);
	assert.ok(pushed[0].afterSnapshot instanceof HeldState);
	assert.equal(pushed[1].beforeSnapshot, pushed[0].afterSnapshot);

	recorder.restore("engine:particles", pushed[1].beforeSnapshot);
	assert.deepEqual(engine.read(), track(1));
	recorder.restore("engine:particles", pushed[0].beforeSnapshot);
	assert.deepEqual(engine.read(), []);
	recorder.restore("engine:particles", pushed[1].afterSnapshot);
	assert.deepEqual(engine.read(), track(2));
	assert.equal(serializeHistory(pushed), "[]", "the saved history leaves it out, as before");
});

test("the size limit leaves room for a real edit", () => {
	assert.ok(
		DEFAULT_MAX_SNAPSHOT_BYTES >= 1024 * 1024,
		"a per-frame motion track of a normal clip has to fit",
	);
});

test("only the engines that were wired are claimed", () => {
	const engine = fakeEngine([]);
	const { recorder } = harness(engine);
	assert.equal(recorder.owns("engine:particles"), true);
	assert.equal(
		recorder.owns("timeline"),
		false,
		"restore has to fall through to the clip paths for everything else",
	);
	assert.equal(recorder.restore("timeline", []), false);
});

// ── the wiring: every persisted engine has a recorder, every mutator announces ──

test("every engine the save path persists can also be undone", () => {
	const persisted = read("packages/actioneditor-editor/stores/engine-project-state.ts");
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");

	// The save path is the definition of "state the user can lose", so it is the
	// list history has to match. Masks and speed predate this and use their own
	// per-clip snapshot maps; colour grading rides on clip.effects.
	const ownSnapshotMaps = ["masks", "speed", "colorGrading"];
	const engineKeys = Array.from(
		persisted.matchAll(/^\t\t(\w+): read\(/gm),
		(m) => m[1],
	).filter((key) => !ownSnapshotMaps.includes(key));

	assert.ok(
		engineKeys.length >= 5,
		`found engine keys: ${engineKeys.join(", ")}`,
	);
	for (const key of engineKeys) {
		assert.match(
			store,
			new RegExp(`type: "engine:${key}"`),
			`${key} is saved to the project but has no undo recorder`,
		);
	}
});

test("each recorder reads and writes the same shape the save path does", () => {
	const persisted = read("packages/actioneditor-editor/stores/engine-project-state.ts");
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");

	// A recorder capturing through a different getter than the save path is how a
	// snapshot ends up missing half the state it claims to restore.
	for (const [getter] of persisted.matchAll(
		/(?:getAllEffects|getAllSettings|getAllLayers|serializeState)\(\)/g,
	)) {
		assert.ok(
			store.includes(getter),
			`the save path collects with ${getter} but no recorder captures with it`,
		);
	}
	for (const loader of [
		"loadEffects",
		"loadSettings",
		"loadLayers",
		"loadState",
	]) {
		assert.ok(
			store.includes(`${loader}(`),
			`nothing restores through ${loader}, so that engine's undo is a no-op`,
		);
	}
});

test("the engines announce their edits, so nothing depends on call sites", () => {
	const engines = {
		"packages/actioneditor-core/src/effects/particle-engine.ts": "onEffectsChange",
		"packages/actioneditor-core/src/ai/background-removal-engine.ts":
			"onStateChange",
		"packages/actioneditor-core/src/video/adjustment-layer-engine.ts":
			"onStateChange",
		"packages/actioneditor-core/src/timeline/nested-sequence-engine.ts":
			"onStateChange",
		"packages/actioneditor-core/src/video/motion-tracking-engine.ts":
			"onStateChange",
	};
	for (const [path, hook] of Object.entries(engines)) {
		const src = read(path);
		assert.ok(src.includes(`${hook}(listener`), `${path} exposes no ${hook}`);
		assert.ok(
			(src.match(/this\.notifyChange\(\)/g) ?? []).length >= 2,
			`${path} announces at most one mutation, so the rest are unrecorded`,
		);
		// The loader has to announce too, since restore is what undo calls.
		assert.match(
			src,
			/load(State|Effects|Settings|Layers)\([\s\S]*?notifyChange\(\)/,
			`${path} does not announce a load, so undo leaves the recorder's baseline stale`,
		);
	}
});

test("the store starts the recorders where a session can begin", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	// Both entry points: opening a saved project, and an editor session on a new
	// one that was never loaded.
	assert.equal(
		(store.match(/startEngineHistory\(\)/g) ?? []).length >= 4,
		true,
		"startEngineHistory has to run after every hydrate and at session start",
	);
	const hydrateThenStart =
		/hydrateEnginesFromProject\([\s\S]{0,400}?startEngineHistory\(\)/g;
	assert.equal(
		(store.match(hydrateThenStart) ?? []).length,
		2,
		"every hydrate call has to be followed by a re-baseline",
	);
	assert.match(
		store,
		/engineHistory\.commitPending\(\)/,
		"commitPendingClipHistory must flush engine edits before history is read",
	);
});

test("a pending engine edit is flushed before anything reads history", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const fn = store.slice(
		store.indexOf("export function commitPendingClipHistory"),
		store.indexOf("// ── Runtime-engine undo"),
	);
	for (const flush of [
		"commitPropertySnapshot",
		"commitMaskSnapshot",
		"commitSpeedSnapshot",
		"engineHistory.commitPending",
	]) {
		assert.ok(
			fn.includes(flush),
			`${flush} is not flushed, so an edit inside the debounce window is invisible to undo`,
		);
	}
});

test("undo restores an engine entry instead of falling through", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const restore = store.slice(
		store.indexOf("function restoreClipFromSnapshot"),
		store.indexOf('if (clipType === "subtitle")'),
	);
	assert.match(restore, /engineHistory\.owns\(clipType\)/);
	assert.match(
		restore,
		/engineHistory\.restore\(clipType, snapshot\)/,
		"the engine branch has to actually load the snapshot",
	);
	assert.match(
		restore,
		/engineHistory\.owns[\s\S]*?modifiedAt: Date\.now\(\)/,
		"none of it lives on the project, so the preview only re-renders if modifiedAt moves",
	);
});

test("a null snapshot is a state, not a missing one", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	// `if (entry.beforeSnapshot)` skipped the entry when the previous state was
	// "no speed data at all" / "engine empty", leaving those edits un-undoable.
	assert.match(store, /entry\.beforeSnapshot !== undefined/);
	assert.match(store, /entry\.afterSnapshot !== undefined/);
});

test("the history panel names the engine instead of saying 'properties'", () => {
	for (const type of [
		"engine:particles",
		"engine:backgroundRemoval",
		"engine:adjustmentLayers",
		"engine:nestedSequences",
		"engine:motionTracking",
	]) {
		const label = describeClipHistoryEntry(type, "property-change");
		assert.notEqual(
			label,
			"Edit properties",
			`${type} has no label of its own`,
		);
		assert.ok(label.length > 4);
	}
});

// ── the new entry types survive a reload ─────────────────────────────────────

test("an engine edit is still undoable after a reload", () => {
	const entry: ClipHistoryEntry = {
		type: "engine:adjustmentLayers",
		action: "property-change",
		clipId: "__timeline__",
		trackId: "__timeline__",
		clipData: [] as never,
		beforeSnapshot: [],
		afterSnapshot: [{ id: "layer-1", opacity: 0.5, effects: [] }],
		timestamp: 1_700_000_000_000,
	};
	const restored = deserializeHistory(serializeHistory([entry]));

	assert.equal(restored.length, 1, "the entry is not filtered out on load");
	assert.equal(restored[0].type, "engine:adjustmentLayers");
	assert.deepEqual(
		restored[0].beforeSnapshot,
		[],
		"an empty before — the engine had nothing — must survive as [] and not as missing",
	);
	assert.deepEqual(restored[0].afterSnapshot, [
		{ id: "layer-1", opacity: 0.5, effects: [] },
	]);
	assert.equal(restored[0].timestamp, 1_700_000_000_000);
});

test("one enormous engine snapshot does not evict the rest of the history", () => {
	const engineEntry = (id: string, points: number): ClipHistoryEntry => ({
		type: "engine:motionTracking",
		action: "property-change",
		clipId: "__timeline__",
		trackId: "__timeline__",
		clipData: [] as never,
		beforeSnapshot: { tracks: [], attachments: [] },
		afterSnapshot: {
			tracks: [
				{
					id,
					keyframes: Array.from({ length: points }, (_u, i) => ({
						time: i / 30,
						x: i / points,
						y: i / points,
						scale: 1,
						rotation: 0,
						confidence: 0.9,
					})),
				},
			],
			attachments: [],
		},
		timestamp: 1_700_000_000_000,
	});
	const small: ClipHistoryEntry = {
		type: "engine:particles",
		action: "property-change",
		clipId: "__timeline__",
		trackId: "__timeline__",
		clipData: [] as never,
		beforeSnapshot: [],
		afterSnapshot: [{ id: "fx-1" }],
		timestamp: 1_700_000_000_001,
	};

	// A per-frame track of a two-minute clip. Without a per-entry cap this one
	// entry ate the whole budget and every other undo step went with it.
	const json = serializeHistory([small, engineEntry("track-1", 3600), small]);
	assert.ok(json.length <= MAX_PERSISTED_HISTORY_BYTES);

	const restored = deserializeHistory(json);
	assert.equal(restored.length, 2, "the small entries survive");
	assert.ok(
		restored.every((e) => e.type === "engine:particles"),
		"and it is the oversized one that was dropped",
	);
});

// ── batch operations are one step ────────────────────────────────────────────

test("adding a sticker is undoable like adding a shape", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const create = store.slice(
		store.indexOf("    createStickerClip:"),
		store.indexOf("    getStickerClip:"),
	);
	assert.match(create, /type: "sticker"/);
	assert.match(create, /action: "create"/);
	assert.match(create, /clipUndoStack: \[/, "the entry has to reach the stack");
	assert.match(create, /clipRedoStack: \[\]/, "a new edit invalidates redo");
});

test("a text animation preset can be taken back off", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const fn = store.slice(
		store.indexOf("    applyTextAnimationPreset:"),
		store.indexOf("    getAvailableAnimationPresets:"),
	);
	assert.match(fn, /beginPropertySnapshot\(clipId\)/);
	assert.ok(
		fn.indexOf("beginPropertySnapshot") < fn.indexOf("updateTextClip"),
		"the snapshot has to be taken before the write, or it captures the new state",
	);
});

test("pasting a selection is one undo press, not one per clip", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const fn = store.slice(
		store.indexOf("    pasteClips:"),
		store.indexOf("    duplicateClip:"),
	);
	assert.match(fn, /beginGroup\(/);
	assert.match(fn, /endGroup\(\)/);
	assert.ok(
		fn.indexOf("beginGroup") < fn.indexOf("actionExecutor.execute"),
		"the group has to open before the first clip is added",
	);
	assert.match(
		fn,
		/finally \{/,
		"an executor failure must not leave a group open",
	);
});

test("captioning a clip is one undo press, not one per cue", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");

	const bulk = store.slice(
		store.indexOf("    addSubtitles:"),
		store.indexOf("    /**\n     * Remove a subtitle"),
	);
	assert.match(bulk, /pushTimelineListEntry\("subtitles", before\)/);
	assert.equal(
		(bulk.match(/pushTimelineListEntry/g) ?? []).length,
		1,
		"one entry for the batch",
	);
	assert.ok(
		bulk.indexOf('addTrack("captions")') <
			bulk.indexOf("pushTimelineListEntry"),
		"creating the lane is itself recorded, so it has to happen before the batch",
	);

	assert.ok(
		!/for \(const sub of subs\) await store\.getState\(\)\.addSubtitle\(/.test(
			ops,
		),
		"a caption pass still adds cues one at a time",
	);
	assert.equal(
		(ops.match(/addSubtitles\(subs as never\)/g) ?? []).length + (ops.match(/await addOnRow\(store, \w+,/g) ?? []).length,
		4,
		"all four caption paths (from words, from audio, from a Sources transcript, from a voiceover) batch",
	);
	const onRow = ops.slice(ops.indexOf("async function addOnRow"), ops.indexOf("export function buildSubtitlesFromWords"));
	assert.match(onRow, /beginGroup\([\s\S]*addSubtitles\([\s\S]*finally \{\s*actionHistory\.endGroup\(\)/, "the captions and their new row are one step");
});

test("a batch built out of smaller batches is still one step", () => {
	const history = new ActionHistory();
	// The shape of the real problem: adding a voiceover clears the captions, and
	// clearing captions is itself a group. The inner endGroup used to close the
	// outer group as well, so the second half of the voiceover landed outside it.
	history.beginGroup("Add voiceover");
	history.push(action("track/add", { trackId: "audio-1" }));
	history.beginGroup("Clear captions");
	history.push(action("track/remove", { trackId: "captions-1" }));
	history.endGroup();
	history.push(action("clip/add", { trackId: "audio-1" }));
	history.endGroup();

	const groups = new Set(history.getHistoryEntries().map((e) => e.groupId));
	assert.equal(groups.size, 1, "every action belongs to the one gesture");
	const [groupId] = Array.from(groups);
	assert.ok(groupId);
	assert.equal(
		history.getGroupDescription(groupId),
		"Add voiceover",
		"the outermost group names the gesture; the inner label would be misleading",
	);
});

test("an edit after a nested group closes is on its own again", () => {
	const history = new ActionHistory();
	history.beginGroup("Cut silence");
	history.push(action("clip/split", { clipId: "clip-1" }));
	history.endGroup();
	history.push(action("clip/move", { clipId: "clip-1" }));

	const entries = history.getHistoryEntries();
	assert.ok(entries[0].groupId, "the batch is grouped");
	assert.equal(
		entries[1].groupId,
		undefined,
		"a later unrelated edit must not be swallowed by the closed group",
	);
});

test("auto-reframe is one step across the resize, keyframes and crop", () => {
	const automation = read("lib/editor/automation.ts");
	const fn = automation.slice(
		automation.indexOf("export async function applyReframeToClip"),
		automation.indexOf("function subsampleReframeKeyframes"),
	);
	assert.match(fn, /beginGroup\(/);
	assert.match(fn, /finally \{[\s\S]*?endGroup\(\)/);
	assert.ok(
		fn.indexOf("beginGroup") < fn.indexOf("updateSettings"),
		"the project resize is part of the reframe, so it belongs inside the group",
	);
	for (const mutation of [
		"updateSettings",
		"updateClipKeyframes",
		"updateClipTransform",
	]) {
		assert.ok(
			fn.indexOf(mutation) < fn.indexOf("endGroup"),
			`${mutation} is left outside the group, so undo takes an extra press`,
		);
	}
});

test("adding a presenter is one step across its track, video and audio", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const fn = ops.slice(
		ops.indexOf("export async function editorAddPresenter"),
		ops.indexOf("async function clearExistingCaptions"),
	);
	assert.match(fn, /beginGroup\(/);
	assert.ok(
		fn.indexOf("beginGroup") < fn.indexOf("addPresenterOverlay(store"),
		"the group has to open before the overlay is built",
	);
	assert.match(fn, /finally \{[\s\S]*?endGroup\(\)/);
});

test("adding a voiceover is one step across audio, captions and cues", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const fn = ops.slice(
		ops.indexOf("export async function editorAddVoiceover"),
		ops.indexOf("const VOICE_NAME_BY_ID"),
	);
	assert.match(fn, /beginGroup\("Add voiceover"\)/);
	assert.match(fn, /finally \{[\s\S]*?endGroup\(\)/);
	for (const mutation of ["addTrackAndGet", "addClipAndGet", "addSubtitles"]) {
		assert.ok(
			fn.indexOf(mutation) < fn.indexOf("endGroup"),
			`${mutation} is outside the group`,
		);
	}
});

test("clearing captions before a voiceover is one undo press", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const fn = ops.slice(
		ops.indexOf("async function clearExistingCaptions"),
		ops.indexOf("async function wordTimingsForVoiceover"),
	);
	assert.match(fn, /beginGroup\("Clear captions"\)/);
	assert.match(fn, /endGroup\(\)/);
	assert.match(
		fn,
		/removeSubtitles\(/,
		"orphan cues were removed one at a time, one undo entry each",
	);
});
