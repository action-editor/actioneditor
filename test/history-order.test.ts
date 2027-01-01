import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Undo and redo have to walk the editor's two history stacks as one chronology.
 *
 * `clipUndoStack` holds edits to engine-owned things (titles, shapes, SVGs,
 * stickers, masks, speed ramps, marker and subtitle lists); `ActionHistory` holds
 * timeline actions. The store used to drain the clip stack first regardless of
 * when the edits happened, so Ctrl+Z reverted the wrong edit whenever the two
 * kinds were interleaved — which is most real editing sessions.
 */

import {
	shouldUndoClipEntry,
	shouldRedoClipEntry,
	redoPairsTrackWithClip,
	newestAppliedTimestamp,
	nextRedoableTimestamp,
	directionToTimestamp,
	mergeHistoryTimeline,
	describeClipHistoryEntry,
} from "../packages/actioneditor-editor/stores/history-order";
import { ActionHistory, historyTime } from "../packages/actioneditor-core/src/actions/action-history";
import type { Action } from "../packages/actioneditor-core/src/types/actions";
import { editorTools } from "../lib/mcp/tools/editor";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const t = (timestamp: number) => ({ timestamp });

let actionSeq = 0;
const action = (type: string): Action =>
	({
		id: `a${actionSeq++}`,
		type,
		params: {},
		timestamp: Date.now(),
	}) as Action;

// ── The newer edit is undone first, whichever stack holds it ──
{
	assert.equal(
		shouldUndoClipEntry(t(2000), t(1000)),
		true,
		"a newer clip edit is undone before an older timeline action",
	);
	assert.equal(
		shouldUndoClipEntry(t(1000), t(2000)),
		false,
		"a newer timeline action is undone before an older clip edit — the case that was broken",
	);
}

// ── An empty stack is never chosen ──
{
	assert.equal(shouldUndoClipEntry(null, t(1000)), false, "nothing to take from an empty clip stack");
	assert.equal(shouldUndoClipEntry(undefined, null), false, "both empty means neither");
	assert.equal(
		shouldUndoClipEntry(t(1000), null),
		true,
		"with no timeline actions left, the clip stack is all there is",
	);
	assert.equal(shouldRedoClipEntry(null, t(1000)), false, "same for redo");
	assert.equal(shouldRedoClipEntry(t(1000), null), true, "and the same for an empty action stack");
}

// ── Redo replays in the order the edits were made ──
{
	// Undo walks backwards from the newest edit, so redo walks forwards from the
	// oldest undone one. Taking the newest here would replay the run backwards.
	assert.equal(
		shouldRedoClipEntry(t(1000), t(2000)),
		true,
		"the older undone edit is redone first",
	);
	assert.equal(
		shouldRedoClipEntry(t(2000), t(1000)),
		false,
		"a newer clip edit waits for the older timeline action",
	);
}

// ── Undo and redo are exact inverses, including at a tie ──
{
	// Two edits in the same millisecond have no true order. Whatever order undo
	// picks, redo has to reverse it, or a same-millisecond pair would be applied
	// twice or skipped.
	assert.equal(shouldUndoClipEntry(t(500), t(500)), true, "ties go to the clip stack on undo");
	assert.equal(
		shouldRedoClipEntry(t(500), t(500)),
		false,
		"so redo must take the action stack first, restoring the reverse order",
	);
}

// ── A full interleaved session unwinds and rewinds in order ──
{
	// Simulates the stacks: undo pops the chosen side, redo puts it back. Edits are
	// labelled with their timestamp so the visited order is checkable.
	type Entry = { timestamp: number; label: string };
	const edits: Entry[] = [
		{ timestamp: 10, label: "clip:title" },
		{ timestamp: 20, label: "action:move" },
		{ timestamp: 30, label: "action:trim" },
		{ timestamp: 40, label: "clip:mask" },
		{ timestamp: 50, label: "action:split" },
	];
	const isClip = (e: Entry) => e.label.startsWith("clip:");

	const clipUndo = edits.filter(isClip);
	const actionUndo = edits.filter((e) => !isClip(e));
	const clipRedo: Entry[] = [];
	const actionRedo: Entry[] = [];
	const undone: string[] = [];

	while (clipUndo.length > 0 || actionUndo.length > 0) {
		if (shouldUndoClipEntry(clipUndo.at(-1), actionUndo.at(-1))) {
			const entry = clipUndo.pop()!;
			clipRedo.push(entry);
			undone.push(entry.label);
		} else {
			const entry = actionUndo.pop()!;
			actionRedo.push(entry);
			undone.push(entry.label);
		}
	}

	assert.deepEqual(
		undone,
		["action:split", "clip:mask", "action:trim", "action:move", "clip:title"],
		"undo unwinds newest-first across both stacks",
	);

	const redone: string[] = [];
	while (clipRedo.length > 0 || actionRedo.length > 0) {
		if (shouldRedoClipEntry(clipRedo.at(-1), actionRedo.at(-1))) {
			redone.push(clipRedo.pop()!.label);
		} else {
			redone.push(actionRedo.pop()!.label);
		}
	}

	assert.deepEqual(
		redone,
		[...undone].reverse(),
		"redo replays exactly the reverse of what undo reverted",
	);
}

// ── The store actually uses the predicates ──
{
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		store.includes("shouldUndoClipEntry(") && store.includes("shouldRedoClipEntry("),
		"undo/redo route their stack choice through the predicates",
	);
	assert.ok(
		!/if \(clipUndoStack\.length > 0\) \{/.test(store),
		"the unconditional clip-stack-first branch is gone",
	);
	assert.ok(
		!/if \(clipRedoStack\.length > 0\) \{/.test(store),
		"and so is its redo counterpart",
	);
}

// ── Every clip history entry is stamped when it is recorded ──
{
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	// The type makes `timestamp` required, so an unstamped entry cannot compile.
	// What the type cannot enforce is *which* time the debounced paths record: a
	// property, mask or speed edit is committed up to 600ms after the user's last
	// touch — or by an explicit flush, which can be much later — so stamping the
	// commit would order the edit after things that really came after it.
	assert.equal(
		(store.match(/timestamp: editState\.lastEditAt/g) ?? []).length,
		3,
		"properties, masks and speed all stamp from the last edit in the window",
	);
	assert.equal(
		(store.match(/lastEditAt = historyTime\(\)/g) ?? []).length,
		3,
		"and all three refresh it while the user keeps editing",
	);
}

// ── HistoryPanel shows recorded times, not invented ones ──
{
	const panel = read("packages/actioneditor-editor/editor/inspector/HistoryPanel.tsx");
	assert.ok(
		!panel.includes("Date.now() - (clipUndoStack.length"),
		"the panel no longer fabricates clip timestamps at render, which sorted every clip edit after every timeline action and drifted forward on each re-render",
	);
	assert.ok(
		panel.includes("formatTime(item.timestamp)"),
		"it renders the timestamp the store recorded",
	);
	assert.ok(
		readSource("packages/actioneditor-editor/stores/project-store.ts").includes("timestamp: entry.timestamp"),
		"which the store takes straight off the history entry",
	);
	assert.ok(
		!panel.includes("console.log("),
		"and does not log on every history update",
	);
}

// ── Steps of one millisecond keep their order, whichever stack they are on ──
{
	const real = Date.now;
	const still = real();
	Date.now = () => still;
	try {
		const history = new ActionHistory();
		const made: number[] = [];
		for (let i = 0; i < 4; i++) {
			// A clip edit and an action in turns, as an AI makes them.
			made.push(historyTime());
			history.push(action("clip/move"));
			made.push(history.peekUndo()?.timestamp ?? 0);
		}
		assert.deepEqual([...made].sort((a, b) => a - b), made, "each is later than the one before");
		assert.equal(new Set(made).size, made.length, "and no two are the same");
		assert.ok(shouldUndoClipEntry(t(historyTime()), history.peekUndo()), "a clip edit after an action is undone before it");
		assert.ok(Math.max(...made) - still < 1, "a time is still the time of day");
		const snapshot = history.createSnapshot("here");
		assert.ok(snapshot.timestamp > (history.peekUndo()?.timestamp ?? 0), "a snapshot is after what it holds");
	} finally {
		Date.now = real;
	}
}

// ── A new edit invalidates the redo future on both stacks ──
{
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		store.includes("subscribeToPush(") && store.includes("clearRedo()"),
		"the two stacks cross-invalidate, so Ctrl+Y cannot replay a stale action from before the newest edit",
	);
	const history = read("packages/actioneditor-core/src/actions/action-history.ts");
	assert.ok(
		/subscribeToPush\(/.test(history) && /clearRedo\(\): void/.test(history),
		"ActionHistory exposes both halves",
	);
	// subscribe() fires on undo and redo too, so the invalidation hook cannot use
	// it — it would clear the other stack mid-traversal and swallow the rest of a
	// redo run.
	assert.ok(
		/pushListeners\.forEach/.test(history),
		"push notifies its own listener set",
	);
	assert.ok(
		!/undo\(\): Action \| null \{[\s\S]*?pushListeners/.test(history),
		"undo does not notify push listeners",
	);
}

// ── Every history reset wires the store's listeners ──
{
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const constructions = (store.match(/new ActionHistory\(\)/g) ?? []).length;
	const wirings = (store.match(/wireHistory\(/g) ?? []).length;
	assert.ok(constructions >= 4, "new project, load, and recovery each reset the history");
	assert.equal(
		wirings,
		constructions + 1,
		"every construction is wired (plus the one function definition); the crash-recovery path used to skip it and froze the undo buttons",
	);
}

// ── The merged timeline is the order the user edited in ──
{
	const timeline = mergeHistoryTimeline({
		actionApplied: [{ timestamp: 20, description: "Move clip", kind: "clip/move" }],
		clipApplied: [{ timestamp: 10, description: "Create text clip", kind: "text" }],
		actionUndone: [{ timestamp: 40, description: "Split clip", kind: "clip/split" }],
		clipUndone: [{ timestamp: 30, description: "Edit mask", kind: "mask" }],
	});

	assert.deepEqual(
		timeline.map((e) => e.description),
		["Create text clip", "Move clip", "Edit mask", "Split clip"],
		"applied and undone edits merge into one chronology",
	);
	assert.deepEqual(
		timeline.map((e) => e.index),
		[0, 1, 2, 3],
		"indices are positions in that chronology, which is what a jump targets",
	);
	assert.deepEqual(
		timeline.map((e) => e.applied),
		[true, true, false, false],
		"undone edits are listed as the redoable future, not hidden",
	);
	assert.deepEqual(
		timeline.map((e) => e.isCurrent),
		[false, true, false, false],
		"the newest applied edit is the current position",
	);
}

// ── Current position with nothing applied, and with nothing undone ──
{
	const allUndone = mergeHistoryTimeline({
		actionApplied: [],
		clipApplied: [],
		actionUndone: [{ timestamp: 5, description: "Move clip", kind: "clip/move" }],
		clipUndone: [],
	});
	assert.equal(
		allUndone.filter((e) => e.isCurrent).length,
		0,
		"undone back to the start means no entry is current",
	);

	const empty = mergeHistoryTimeline({
		actionApplied: [],
		clipApplied: [],
		actionUndone: [],
		clipUndone: [],
	});
	assert.deepEqual(empty, [], "an untouched project has no history");
}

// ── Index order matches the order undo walks, even at a tie ──
{
	const tied = mergeHistoryTimeline({
		actionApplied: [{ timestamp: 100, description: "Move clip", kind: "clip/move" }],
		clipApplied: [{ timestamp: 100, description: "Edit mask", kind: "mask" }],
		actionUndone: [],
		clipUndone: [],
	});
	// shouldUndoClipEntry gives a tie to the clip stack, so the clip edit is undone
	// first and must therefore be the *later* index.
	assert.deepEqual(
		tied.map((e) => e.description),
		["Move clip", "Edit mask"],
		"a same-millisecond pair is indexed in the order undo unwinds it",
	);
}

// ── A create and the edit that positioned the new clip list in that order ──
{
	// Adding a shape creates it and then sets its transform, both inside one
	// millisecond. Listed the other way round, "restore index" walks forward into
	// replaying the edit before the create, which cannot find the clip.
	const applied = mergeHistoryTimeline({
		actionApplied: [],
		clipApplied: [
			{ timestamp: 700, description: "Create shape", kind: "shape" },
			{ timestamp: 700, description: "Edit shape properties", kind: "shape" },
		],
		actionUndone: [],
		clipUndone: [],
	});
	assert.deepEqual(
		applied.map((e) => e.description),
		["Create shape", "Edit shape properties"],
		"a same-millisecond pair keeps the order it was recorded in",
	);

	// The store hands the redo stack over reversed for exactly this reason: the
	// stack itself is ordered by when each edit was undone, so it runs newest-first.
	const clipRedoStack = [
		{ timestamp: 700, description: "Edit shape properties", kind: "shape" },
		{ timestamp: 700, description: "Create shape", kind: "shape" },
	];
	const undone = mergeHistoryTimeline({
		actionApplied: [],
		clipApplied: [],
		actionUndone: [],
		clipUndone: [...clipRedoStack].reverse(),
	});
	assert.deepEqual(
		undone.map((e) => e.description),
		["Create shape", "Edit shape properties"],
		"an undone pair lists in the order it was made, not the order it was undone",
	);

	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		/clipUndone: fromClip\(\[\.\.\.clipRedoStack\]\.reverse\(\)\)/.test(store),
		"the store reverses the redo stack rather than relying on the merge to sort a tie it cannot see",
	);
}

// ── Adding a graphic is one undo step, not two ──
{
	// A property edit on a clip that was just created folds into that create entry.
	// Two entries in the same millisecond have no order a timestamp can recover, and
	// the pair is what made redo report "Nothing to redo" with a full stack.
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		/top\.action === "create" &&\s*\n?\s*top\.clipId === clipId/.test(store),
		"commitPropertySnapshot folds into an immediately preceding create for the same clip",
	);
	assert.ok(
		/clipData: afterCapture\.snapshot as ClipHistoryEntry\["clipData"\]/.test(store),
		"and the create entry carries the clip as it ended up, so redoing it restores the positioned clip",
	);
	assert.ok(
		/top\.type === editState\.clipType/.test(store),
		"folding checks the entry is for the same kind of clip",
	);
}

// ── Redoing a create keeps the clip's id ──
{
	// Re-creating minted a fresh id, so the entry — and every later entry naming
	// that clip — pointed at something that no longer existed. The next undo could
	// not delete it and the next property-change redo failed.
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const redoBody = store.slice(
		store.indexOf("    redo: async () => {"),
		store.indexOf("    canUndo: () => {"),
	);
	assert.ok(redoBody.length > 0, "found the redo implementation");
	for (const restore of [
		"restoreShapeClip",
		"restoreTextClip",
		"restoreSVGClip",
		"restoreStickerClip",
	]) {
		assert.ok(
			redoBody.includes(restore),
			`redo puts the clip back with ${restore}, which preserves its id`,
		);
	}
	for (const mint of ["createShape(", "createTextClip(", "importSVG("]) {
		assert.ok(
			!redoBody.includes(mint),
			`redo does not call ${mint} — that mints a new id and orphans the history entry`,
		);
	}
	assert.ok(
		/withShapeSideband\(get\(\)\.project, shapeData\)/.test(redoBody),
		"a redone shape is written back to the side-band the export reads",
	);
}

// ── A clip entry that cannot be replayed says so ──
{
	// canRedo counts both stacks, so falling through to an empty action stack
	// reported "Nothing to redo" while clipRedoStack was full — which reads as redo
	// being broken rather than one entry being unusable.
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const redoBody = store.slice(
		store.indexOf("    redo: async () => {"),
		store.indexOf("    canUndo: () => {"),
	);
	assert.ok(
		/Could not redo/.test(redoBody),
		"the clip branch reports its own failure instead of borrowing the action executor's",
	);
	assert.ok(
		/entry\.action !== "create"/.test(redoBody),
		"and a property-change never falls into the create path, which would replay the state from before the edit",
	);
	const executor = read("packages/actioneditor-core/src/actions/action-executor.ts");
	assert.ok(
		executor.includes("Nothing to redo"),
		"the misleading message belongs to the action executor, which is now only reached when the action stack really is next",
	);
}

// ── Position readouts ──
{
	assert.equal(newestAppliedTimestamp(t(10), t(20)), 20, "the newest applied edit wins");
	assert.equal(newestAppliedTimestamp(t(30), null), 30, "one stack is enough");
	assert.equal(newestAppliedTimestamp(null, null), null, "nothing applied reads as null, not 0");
	assert.equal(nextRedoableTimestamp(t(10), t(20)), 10, "the oldest undone edit is redone next");
	assert.equal(nextRedoableTimestamp(null, t(20)), 20, "one stack is enough here too");
	assert.equal(nextRedoableTimestamp(null, null), null, "nothing to redo reads as null");
}

// ── Walking to a target position ──
{
	assert.equal(
		directionToTimestamp(50, 90, null),
		"undo",
		"an edit newer than the target has to be reverted",
	);
	assert.equal(
		directionToTimestamp(50, 50, null),
		"done",
		"the target edit itself stays applied — jumping to a row keeps that row's edit",
	);
	assert.equal(
		directionToTimestamp(50, 10, 30),
		"redo",
		"an undone edit at or before the target has to be replayed",
	);
	assert.equal(
		directionToTimestamp(50, 10, 80),
		"done",
		"an undone edit after the target stays undone",
	);
	assert.equal(directionToTimestamp(50, null, null), "done", "an empty history is already there");
}

// ── A walk lands exactly on the requested row, from either side ──
{
	// Same simulation as the interleaved session above, driven by the walk decision
	// rather than by pressing undo a fixed number of times.
	type Entry = { timestamp: number };
	const walk = (target: number, applied: Entry[], undone: Entry[]) => {
		// `undone` is ordered newest-last, matching a redo stack.
		for (let guard = 0; guard < 50; guard++) {
			const newest = applied.length > 0 ? applied[applied.length - 1].timestamp : null;
			const next = undone.length > 0 ? undone[undone.length - 1].timestamp : null;
			const direction = directionToTimestamp(target, newest, next);
			if (direction === "done") break;
			if (direction === "undo") undone.push(applied.pop()!);
			else applied.push(undone.pop()!);
		}
		return applied.map((e) => e.timestamp);
	};

	assert.deepEqual(
		walk(30, [{ timestamp: 10 }, { timestamp: 20 }, { timestamp: 30 }, { timestamp: 40 }], []),
		[10, 20, 30],
		"walking back leaves the target edit applied and drops the ones after it",
	);
	assert.deepEqual(
		walk(30, [{ timestamp: 10 }], [{ timestamp: 40 }, { timestamp: 30 }, { timestamp: 20 }]),
		[10, 20, 30],
		"walking forward reaches the same position from the other side",
	);
	assert.deepEqual(
		walk(5, [{ timestamp: 10 }, { timestamp: 20 }], []),
		[],
		"a target older than every edit unwinds the whole history",
	);
}

// ── Clip edits get labels outside the panel ──
{
	assert.equal(
		describeClipHistoryEntry("mask", "property-change"),
		"Edit mask",
		"clip labels live next to the merge so the MCP can report them too",
	);
	assert.equal(describeClipHistoryEntry("svg", "delete"), "Delete SVG");
	assert.equal(
		describeClipHistoryEntry("speed", "property-change"),
		"Retime clip",
		"entry types added after the panel was written are labelled, not left as 'Edit properties'",
	);
	assert.equal(
		describeClipHistoryEntry("markers", "property-change"),
		"Edit markers",
	);
}

// ── Snapshots can be restored, not just created and deleted ──
{
	const history = read("packages/actioneditor-core/src/actions/action-history.ts");
	assert.ok(/getSnapshot\(id: string\)/.test(history), "a snapshot can be looked up by id");
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		store.includes("restoreHistorySnapshot:") && store.includes("jumpToHistoryIndex:"),
		"the store can walk to a snapshot or to a listed position",
	);
	assert.ok(
		/walkHistoryTo\([\s\S]{0,400}maxSteps/.test(store),
		"the walk is bounded, so a step that cannot move cannot spin",
	);
	assert.ok(
		store.includes("commitPendingClipHistory();"),
		"a pending debounced edit is landed before walking, or it would survive the jump",
	);

	const panel = read("packages/actioneditor-editor/editor/inspector/HistoryPanel.tsx");
	assert.ok(
		panel.includes("handleRestoreSnapshot") && panel.includes("jumpToHistoryIndex"),
		"the panel exposes both",
	);
	assert.ok(
		panel.includes("getHistoryTimeline()"),
		"and reads the merged timeline rather than merging its own",
	);
}

// ── A group keeps the description it was opened with ──
{
	const history = new ActionHistory();
	const groupId = history.beginGroup("Apply beat sync");
	history.push(action("keyframe/add"), action("keyframe/remove"));
	history.push(action("keyframe/add"), action("keyframe/remove"));
	history.endGroup();

	assert.equal(
		history.getGroupDescription(groupId),
		"Apply beat sync",
		"beginGroup used to accept a description and drop it, leaving a group of twenty keyframe writes labelled from its first action",
	);

	const rows = history.getDisplayHistory();
	assert.equal(rows.length, 1, "a group is one row, because it undoes as one step");
	assert.equal(rows[0].entry.description, "Apply beat sync", "labelled with the group's name");
	assert.equal(rows[0].isCurrent, true, "and it is the current position");

	history.clear();
	assert.equal(
		history.getGroupDescription(groupId),
		undefined,
		"labels are cleared with the history, so they cannot leak into the next project",
	);
}

// ── An auto-formed group falls back to the action's own description ──
{
	// Rapid identical actions group themselves; nobody named them.
	const history = new ActionHistory();
	history.setAutoGroupWindow(10_000);
	history.push(action("clip/move"), action("clip/move"));
	history.push(action("clip/move"), action("clip/move"));

	const rows = history.getDisplayHistory();
	assert.equal(rows.length, 1, "the pair collapses to one row");
	assert.equal(rows[0].entry.description, "Move clip", "and keeps the action's description");
}

// ── A group's row is timestamped where the group ends ──
{
	// The walk compares a row's timestamp against peekUndo(), so a group's row has to
	// agree with the position undo reports for it — its newest member.
	const history = new ActionHistory();
	history.beginGroup("Retime to beats");
	history.push(action("clip/trim"), action("clip/trim"));
	history.push(action("clip/trim"), action("clip/trim"));
	history.endGroup();

	const row = history.getDisplayHistory()[0];
	assert.equal(
		row.entry.timestamp,
		history.peekUndo()!.timestamp,
		"the row sits where undo says the group is",
	);
}

// ── Undone actions are listed, so the redoable future is visible ──
{
	const history = new ActionHistory();
	history.push(action("clip/move"), action("clip/move"));
	history.push(action("clip/split"), action("clip/split"));
	history.undo();

	assert.deepEqual(
		history.getDisplayHistory().map((r) => r.entry.action.type),
		["clip/move"],
		"the applied side holds what is still applied",
	);
	assert.deepEqual(
		history.getDisplayRedoHistory().map((e) => e.action.type),
		["clip/split"],
		"and the undone action is reported rather than dropped from view",
	);
}

// ── A new edit drops the redo future here and on the clip stack ──
{
	const history = new ActionHistory();
	let pushes = 0;
	history.subscribeToPush(() => pushes++);
	history.push(action("clip/move"), action("clip/move"));
	history.undo();
	assert.equal(history.canRedo(), true, "the undone action is redoable");
	assert.equal(pushes, 1, "push notified once");

	history.undo();
	history.redo();
	assert.equal(pushes, 1, "traversal does not look like a new edit, or it would clear the other stack mid-run");

	history.push(action("clip/trim"), action("clip/trim"));
	assert.equal(history.canRedo(), false, "a new edit discards its own redo future");
	assert.equal(pushes, 2, "and notifies, so the clip stack can discard its future too");

	history.push(action("clip/trim"), action("clip/trim"));
	history.undo();
	history.clearRedo();
	assert.equal(history.canRedo(), false, "clearRedo drops the future on request");
	assert.equal(history.canUndo(), true, "without touching what is still applied");
}

// ── editor_history is declared, wired, and honest about its ops ──
{
	const tool = editorTools.find((t) => t.name === "editor_history");
	assert.ok(tool, "editor_history must be declared, or agents cannot see it");
	const properties = (tool!.inputSchema as { properties: Record<string, unknown> })
		.properties;
	const ops = ((properties.op as { enum?: string[] }).enum ?? []) as string[];
	assert.deepEqual(
		[...ops].sort(),
		["list", "listSnapshots", "redo", "restore", "snapshot", "undo"],
		"the advertised ops are the ones the handler implements",
	);

	const opsSource = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	for (const op of ops) {
		assert.ok(
			new RegExp(`case "${op}"`).test(opsSource),
			`editor_history advertises "${op}" but the op has no branch`,
		);
	}
	assert.ok(
		opsSource.includes('requireOneOf(args.op, HISTORY_OPS, "op", "editor_history")'),
		"op is validated server-side, not just described in the schema",
	);
	assert.ok(
		/editorHistory[\s\S]{0,1200}commitPendingClipHistory\(\);/.test(opsSource),
		"a debounced edit is landed first, or an agent that edits then undoes reverts the wrong step",
	);
	assert.ok(
		/steps[\s\S]{0,120}Math\.min\(200/.test(opsSource),
		"steps is bounded, so one call cannot walk an unbounded history",
	);

	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.ok(
		/editor_history: editorHistory/.test(handlers),
		"the tool is registered, or calling it fails at the relay",
	);
	assert.ok(
		!/editorHistory: McpRelayHandler = async \(args, onProgress\)/.test(handlers),
		"history walking is fast and synchronous; it does not need the long-running path",
	);
}

// ── MCP edits are recorded exactly like a person's ──
{
	// An agent's edits have to be undoable by the user, and the user's have to be
	// visible to the agent. That only holds if there is one history, so nothing in
	// the MCP path may skip, batch, or tag recording — the tools go through the same
	// store actions, and this guards against a "don't record my writes" flag being
	// added later to quieten a noisy agent run.
	const opsSource = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const storeSource = readSource("packages/actioneditor-editor/stores/project-store.ts");
	for (const escapeHatch of [
		"suppressHistory",
		"skipHistory",
		"noHistory",
		"recordHistory",
	]) {
		assert.ok(
			!opsSource.includes(escapeHatch) && !storeSource.includes(escapeHatch),
			`${escapeHatch} would split MCP edits off from the user's history`,
		);
	}
	assert.ok(
		/__mcpEditorOwnsStore/.test(opsSource),
		"markMcpOwnsStore exists (it holds the store against a late loadProject)",
	);
	assert.ok(
		!/__mcpEditorOwnsStore[\s\S]{0,400}(clipUndoStack|actionHistory)/.test(opsSource),
		"but it has nothing to do with history — owning the store must not mean recording less",
	);
	const entryTypes = read("packages/actioneditor-editor/stores/project/types.ts");
	assert.ok(
		!/\|\s*"batch"/.test(entryTypes),
		"no synthetic 'batch' entry type: a run of agent edits is undone one edit at a time, like anyone else's",
	);
}

// ── Both stacks are capped, and both drop the oldest ──
{
	// A long agent run records hundreds of entries, each able to carry a whole clip
	// or mask-list snapshot. A cap that refused new entries would make the newest
	// edit the one you cannot undo, so both stacks trim from the old end.
	const history = new ActionHistory(3);
	const pushed: string[] = [];
	for (let i = 0; i < 5; i++) {
		const a = action("clip/move");
		pushed.push(a.id);
		history.push(a, action("clip/move"));
	}
	assert.equal(history.getUndoStackSize(), 3, "the action stack holds its cap");
	assert.equal(
		history.canUndo(),
		true,
		"and still accepts edits at the cap rather than refusing to record",
	);
	assert.deepEqual(
		history.getHistoryEntries().map((e) => e.action.id),
		pushed.slice(-3),
		"the three most recent edits are the ones kept",
	);
	assert.equal(
		history.peekUndo()!.action.id,
		pushed[pushed.length - 1],
		"the newest edit is on top, so the next undo reverts the last thing done",
	);

	const storeSource = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		/MAX_CLIP_HISTORY_ENTRIES = \d+/.test(storeSource),
		"the clip stack has a cap too; it used to grow without bound",
	);
	assert.ok(
		/clipUndoStack: clipUndoStack\.slice\(clipUndoStack\.length - MAX_CLIP_HISTORY_ENTRIES\)/.test(storeSource),
		"and trims the oldest entries, keeping the most recent",
	);
}

// ── A group spans both stacks ──
//
// A graphic insert records its shape clips on the clip stack and its tracks and
// keyframes on ActionHistory under one group. One Ctrl+Z used to pop a single
// clip entry and leave the rest of the graphic on screen.
{
	const history = new ActionHistory();
	assert.equal(history.getCurrentGroupId(), null, "no group open at rest");
	const id = history.beginGroup("Insert Floating clip");
	assert.equal(history.getCurrentGroupId(), id, "the open group is readable, so clip edits can join it");
	const inner = history.beginGroup("Motion");
	assert.equal(inner, id, "a nested group collapses into the outer one");
	history.endGroup();
	assert.equal(history.getCurrentGroupId(), id, "closing the inner group keeps the outer one open");
	history.endGroup();
	assert.equal(history.getCurrentGroupId(), null, "closed");

	// Debounced clip snapshots commit at the group boundary, while the group is
	// still current, so they are stamped with it instead of landing ungrouped
	// 600 ms after the insert returned.
	const seen: Array<string | null> = [];
	const off = history.onGroupClose(() => seen.push(history.getCurrentGroupId()));
	const outer = history.beginGroup("Insert");
	history.beginGroup("inner");
	history.endGroup();
	assert.deepEqual(seen, [], "an inner close does not flush");
	history.endGroup();
	assert.deepEqual(seen, [outer], "the outermost close flushes once, with the group still open");
	off();
	history.beginGroup("again");
	history.endGroup();
	assert.deepEqual(seen, [outer], "unsubscribed");

	const storeSource = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		/history\.onGroupClose\(commitPendingClipHistory\)/.test(storeSource),
		"the store commits pending clip snapshots as a group closes",
	);
	assert.ok(
		/const openGroup = actionHistory\.getCurrentGroupId\(\)/.test(storeSource),
		"the clip history watcher stamps new clip entries with the open group",
	);
	assert.ok(
		/while \(nextHistoryGroup\(get, "undo"\) === group\)/.test(storeSource) &&
			/while \(nextHistoryGroup\(get, "redo"\) === group\)/.test(storeSource),
		"undo and redo keep stepping while the next edit on either stack belongs to the same group",
	);
	const types = read("packages/actioneditor-editor/stores/project/types.ts");
	assert.ok(/groupId\?: string;/.test(types), "clip history entries carry the group id");
	assert.equal(
		storeSource.match(/\/\/ [^\n]*(?:\n[^\n]*){0,3}if \(entry\.groupId\) \{/g)?.length,
		3,
		"a group member with no clip left to restore steps past itself (undo of a property change, undo of a create, redo), rather than undoing an older action",
	);
	assert.ok(
		storeSource.includes("if (!trackHasClips && !entry.groupId)"),
		"a group member's emptied track never takes an older edit's track/add",
	);
}

// ── One redo puts back a clip and the track its undo took with it ──
{
	const clip = { timestamp: 2000, action: "create", hadEmptyTrackUndo: true, trackType: "text" };
	const addTrack = (trackType: string, timestamp = 1000) => ({
		timestamp,
		action: { type: "track/add", params: { trackType } },
	});
	assert.equal(redoPairsTrackWithClip(clip, addTrack("text")), true, "the pair goes together");
	assert.equal(redoPairsTrackWithClip(clip, addTrack("audio")), false, "another kind of track is its own edit");
	assert.equal(
		redoPairsTrackWithClip(clip, { timestamp: 1000, action: { type: "clip/add" } }),
		false,
		"so is any other action",
	);
	assert.equal(
		redoPairsTrackWithClip({ ...clip, hadEmptyTrackUndo: false }, addTrack("text")),
		false,
		"a clip whose undo left the track alone redoes alone",
	);
	assert.equal(
		redoPairsTrackWithClip({ ...clip, action: "delete" }, addTrack("text")),
		false,
		"a shape delete carries the flag too, and has no track to put back",
	);
	assert.equal(redoPairsTrackWithClip(clip, addTrack("text", 3000)), false, "the clip goes first, so nothing to pair");
	assert.equal(redoPairsTrackWithClip(clip, null), false, "no action left to redo");
	assert.equal(redoPairsTrackWithClip(null, addTrack("text")), false, "no clip to redo");
}

// ── Docs an agent reads before choosing a tool mention it ──
{
	const reference = read("docs/mcp/tool-reference.md");
	assert.ok(reference.includes("`editor_history`"), "listed in the tool reference");
	const authoring = read("docs/mcp/template-authoring.md");
	assert.ok(
		authoring.includes("editor_history") && /snapshot/.test(authoring),
		"the authoring guide explains when to snapshot and restore",
	);
}

console.log("history-order.test.ts: all assertions passed");
