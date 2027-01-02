/**
 * The executor has always had working inverses for effects and keyframes; the store
 * simply never used them. Adding a video effect, removing one, disabling one,
 * reordering the chain, and every animation edit (the keyframe editor, motion
 * presets, motion paths, entry/exit transitions — they all compile to keyframes)
 * were applied straight to the project and recorded nowhere, so Ctrl+Z skipped
 * silently past them to some earlier edit.
 *
 * Two halves here. The first runs the real executor and generator over the three
 * action types this needed (`effect/setEnabled`, the whole-chain `effect/reorder`,
 * `keyframe/setAll`) plus `recordApplied`, the path a store action takes when it
 * has already applied the mutation itself. The second half reads the store, since
 * an inverse that exists but is never reached is the bug being fixed.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ActionExecutor } from "../packages/actioneditor-core/src/actions/action-executor";
import { ActionHistory } from "../packages/actioneditor-core/src/actions/action-history";
import { ActionValidator } from "../packages/actioneditor-core/src/actions/action-validator";
import type { Action } from "../packages/actioneditor-core/src/types/actions";
import type { Project } from "../packages/actioneditor-core/src/types/project";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const action = (type: string, params: Record<string, unknown>): Action =>
	({ type, id: `${type}-1`, timestamp: Date.now(), params }) as Action;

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
			duration: 10,
			tracks: [
				{
					id: "track-1",
					name: "V1",
					type: "video",
					clips: [
						{
							id: "clip-1",
							trackId: "track-1",
							mediaId: "media-1",
							type: "video",
							startTime: 0,
							inPoint: 0,
							outPoint: 10,
							duration: 10,
							transform: {},
							volume: 1,
							keyframes: [
								{ id: "kf-1", time: 0, property: "opacity", value: 0 },
								{ id: "kf-2", time: 1, property: "opacity", value: 1 },
							],
							effects: [
								{ id: "fx-blur", type: "blur", enabled: true, params: { radius: 4 } },
								{ id: "fx-sharpen", type: "sharpen", enabled: true, params: {} },
								{ id: "fx-sat", type: "saturation", enabled: false, params: {} },
							],
						},
					],
				},
			],
			subtitles: [],
			markers: [],
		},
		mediaLibrary: {
			items: [{ id: "media-1", name: "a.mp4", type: "video" }],
			folders: [],
		},
	} as unknown as Project;
}

const effectsOf = (project: Project) =>
	project.timeline.tracks[0].clips[0].effects.map((e) => ({
		id: e.id,
		enabled: e.enabled,
	}));

const keyframesOf = (project: Project) =>
	project.timeline.tracks[0].clips[0].keyframes.map((k) => `${k.property}@${k.time}=${k.value}`);

// ── the action types the store now records ──────────────────────────────────

test("disabling an effect is one undoable step, not a lost edit", async () => {
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());
	const before = effectsOf(project);

	const applied = await executor.execute(
		action("effect/setEnabled", {
			clipId: "clip-1",
			effectId: "fx-blur",
			enabled: false,
		}),
		project,
	);
	assert.ok(applied.success, applied.error?.message);
	assert.equal(effectsOf(project)[0].enabled, false);

	await executor.undo(project);
	assert.deepEqual(
		effectsOf(project),
		before,
		"undo has to put the effect back the way it was, enabled flag included",
	);

	await executor.redo(project);
	assert.equal(effectsOf(project)[0].enabled, false, "redo re-disables it");
});

test("re-enabling something already enabled undoes to enabled, not to off", async () => {
	// The inverse reads the state before the action rather than negating the flag,
	// which is the difference that matters when the two agree.
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());

	await executor.execute(
		action("effect/setEnabled", {
			clipId: "clip-1",
			effectId: "fx-blur",
			enabled: true,
		}),
		project,
	);
	await executor.undo(project);
	assert.equal(effectsOf(project)[0].enabled, true);
});

test("reordering the whole chain undoes to the order it had", async () => {
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());
	const before = effectsOf(project).map((e) => e.id);

	const applied = await executor.execute(
		action("effect/reorder", {
			clipId: "clip-1",
			effectIds: ["fx-sat", "fx-blur", "fx-sharpen"],
		}),
		project,
	);
	assert.ok(applied.success, applied.error?.message);
	assert.deepEqual(effectsOf(project).map((e) => e.id), [
		"fx-sat",
		"fx-blur",
		"fx-sharpen",
	]);

	await executor.undo(project);
	assert.deepEqual(
		effectsOf(project).map((e) => e.id),
		before,
		"effects do not commute, so the previous order is the thing to restore",
	);
});

test("an order that omits an effect must not delete it", async () => {
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());

	await executor.execute(
		action("effect/reorder", { clipId: "clip-1", effectIds: ["fx-sharpen"] }),
		project,
	);
	assert.deepEqual(
		effectsOf(project).map((e) => e.id),
		["fx-sharpen", "fx-blur", "fx-sat"],
		"a stale order from the UI is a reordering, never a removal",
	);
});

test("an animation edit is one step, and clearing one is undoable", async () => {
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());
	const before = keyframesOf(project);

	const applied = await executor.execute(
		action("keyframe/setAll", {
			clipId: "clip-1",
			keyframes: [
				{ id: "kf-entry-opacity-0", time: 0, property: "opacity", value: 0 },
				{ id: "kf-entry-opacity-1", time: 0.5, property: "opacity", value: 1 },
				{ id: "kf-exit-opacity-0", time: 9.5, property: "opacity", value: 0 },
			],
		}),
		project,
	);
	assert.ok(applied.success, applied.error?.message);
	assert.equal(keyframesOf(project).length, 3);

	await executor.undo(project);
	assert.deepEqual(
		keyframesOf(project),
		before,
		"a whole-list write undoes to the whole list it replaced",
	);

	// Clearing is a real edit and the most painful one to lose.
	await executor.execute(
		action("keyframe/setAll", { clipId: "clip-1", keyframes: [] }),
		project,
	);
	assert.equal(keyframesOf(project).length, 0);
	await executor.undo(project);
	assert.deepEqual(keyframesOf(project), before, "undo brings a cleared animation back");
});

test("history names the animation edit rather than falling back to the action type", () => {
	const history = new ActionHistory();
	history.push(
		action("keyframe/setAll", { clipId: "clip-1", keyframes: [{ id: "k" }] }),
		null,
	);
	history.push(action("keyframe/setAll", { clipId: "clip-1", keyframes: [] }), null);
	const [edited, cleared] = history.getHistoryEntries().slice(-2);
	assert.equal(edited.description, "Edit animation");
	assert.equal(cleared.description, "Clear animation");
});

test("an edit the store already applied still gets a real inverse", async () => {
	// The bridge mints the effect id and merges the type's defaults, so the store
	// applies the add itself and hands the action over afterwards. The inverse has
	// to remove that exact effect — an unresolved __LAST_ADDED__ would match
	// nothing and report a successful undo having changed nothing.
	const project = makeProject();
	const executor = new ActionExecutor(new ActionHistory());
	const clip = project.timeline.tracks[0].clips[0] as {
		effects: unknown[];
	};
	const added = {
		id: "fx-from-bridge",
		type: "vignette",
		enabled: true,
		params: { amount: 0.3 },
	};
	const before = JSON.parse(JSON.stringify(project)) as Project;
	clip.effects = [...clip.effects, added];

	executor.recordApplied(
		action("effect/add", {
			clipId: "clip-1",
			effectType: "vignette",
			effect: added,
		}),
		before,
		added.id,
	);
	assert.equal(executor.getHistory().getUndoStackSize(), 1);

	const undone = await executor.undo(project);
	assert.ok(undone.success, undone.error?.message);
	assert.equal(
		effectsOf(project).some((e) => e.id === "fx-from-bridge"),
		false,
		"undo removes the effect the bridge created",
	);

	const redone = await executor.redo(project);
	assert.ok(redone.success, redone.error?.message);
	const restored = project.timeline.tracks[0].clips[0].effects.find(
		(e) => e.id === "fx-from-bridge",
	);
	assert.deepEqual(
		restored,
		added,
		"redo restores the bridge's effect verbatim — a fresh id would leave preview and export pointing at different effects",
	);
});

test("the validator accepts the new forms and still rejects nonsense", () => {
	const validator = new ActionValidator();
	const project = makeProject();

	assert.equal(
		validator.validate(
			action("effect/reorder", {
				clipId: "clip-1",
				effectIds: ["fx-sat", "fx-blur", "fx-sharpen"],
			}),
			project,
		).valid,
		true,
	);
	const unknownId = validator.validate(
		action("effect/reorder", { clipId: "clip-1", effectIds: ["fx-nope"] }),
		project,
	);
	assert.equal(unknownId.valid, false);
	assert.match(unknownId.errors[0].message, /fx-nope/);

	assert.equal(
		validator.validate(
			action("keyframe/setAll", { clipId: "clip-1", keyframes: [] }),
			project,
		).valid,
		true,
		"an empty list is how an animation is cleared, not a malformed call",
	);
	assert.equal(
		validator.validate(action("keyframe/setAll", { clipId: "clip-1" }), project)
			.valid,
		false,
	);
	assert.equal(
		validator.validate(
			action("effect/setEnabled", {
				clipId: "clip-1",
				effectId: "fx-gone",
				enabled: false,
			}),
			project,
		).valid,
		false,
	);
});

// ── the store actually reaches those inverses ───────────────────────────────

test("every effect mutation in the store records something", () => {
	const src = readSource("packages/actioneditor-editor/stores/project-store.ts");

	// The four-space indent picks the implementation in its slice rather than the
	// interface declaration of the same name in state.ts.
	const between = (start: string, end: string) => {
		const from = src.indexOf(`    ${start}`);
		assert.ok(from > 0, `${start} implementation not found`);
		const to = src.indexOf(`    ${end}`, from);
		assert.ok(to > from, `${end} not found after ${start}`);
		return src.slice(from, to);
	};

	const add = between("addVideoEffect: (", "updateVideoEffect: (");
	assert.match(add, /recordApplied\(/);
	assert.match(add, /type: "effect\/add"/);
	assert.match(
		add,
		/effect: coreEffect/,
		"the bridge's effect has to travel with the action so redo restores that one",
	);

	const update = between("updateVideoEffect: (", "removeVideoEffect: (");
	assert.match(
		update,
		/beginPropertySnapshot\(clipId\)/,
		"effect params come off sliders, so this one debounces instead of recording per event",
	);

	const remove = between("removeVideoEffect: (", "reorderVideoEffects: (");
	assert.match(remove, /type: "effect\/remove"/);
	assert.match(
		remove,
		/recordApplied\([\s\S]*?\n\s*project,\n/,
		"the inverse reads the effect and its index out of the pre-removal project",
	);

	const reorder = between("reorderVideoEffects: (", "getVideoEffects: (");
	assert.match(reorder, /type: "effect\/reorder"/);
	assert.match(reorder, /effectIds/);
	assert.match(
		reorder,
		/updateClipInPlaceWithoutHistory/,
		"the debounced snapshot as well would put this edit on both stacks",
	);
	const toggle = between("toggleVideoEffect: (", "getVideoEffects: (");
	assert.match(toggle, /type: "effect\/setEnabled"/);
	assert.match(toggle, /updateClipInPlaceWithoutHistory/);
});

test("keyframe writes are recorded wherever the clip lives", () => {
	const src = readSource("packages/actioneditor-editor/stores/project-store.ts");

	const media = src.slice(src.indexOf("updateClipKeyframes: ("));
	assert.match(media, /type: "keyframe\/setAll"/);
	assert.match(media, /updateClipInPlaceWithoutHistory/);

	const text = src.slice(
		src.indexOf("updateTextClipKeyframes: (clipId"),
		src.indexOf("updateGraphicClipKeyframes: (clipId"),
	);
	assert.match(
		text,
		/beginPropertySnapshot\(clipId\)/,
		"a text clip lives in the TitleEngine, which the executor's keyframe actions cannot reach",
	);

	assert.match(
		src,
		/updateGraphicClipKeyframes: \(clipId[\s\S]{0,900}?beginPropertySnapshot\(clipId\)/,
		"same for shape/svg/sticker clips in the GraphicsEngine",
	);
});

test("the entry/exit panel no longer writes through the engine's own object", () => {
	const src = read("packages/actioneditor-editor/editor/inspector/ClipTransitionSection.tsx");
	assert.match(src, /updateGraphicClipKeyframes\(clipId, allKeyframes\)/);
	assert.doesNotMatch(
		src,
		/\.keyframes = allKeyframes/,
		"assigning onto the engine's clip recorded nothing and left the animation un-undoable",
	);
	assert.doesNotMatch(
		src,
		/useProjectStore\.setState/,
		"and bumping modifiedAt by hand is what made it look like it had been saved",
	);
});

test("undo puts the effects bridge back in step with the clip", () => {
	const src = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.match(src, /function syncEffectsBridgeFromProject/);

	// Both history paths: the executor stacks and the clip snapshots.
	// `undo`/`redo` only loop over a group; the steps hold the bodies.
	const undo = src.slice(src.indexOf("    undoStep: async ()"), src.indexOf("    redoStep: async ()"));
	assert.match(undo, /syncEffectsBridgeFromProject\(\)/);
	const redo = src.slice(src.indexOf("    redoStep: async ()"), src.indexOf("    canUndo:"));
	assert.match(redo, /syncEffectsBridgeFromProject\(\)/);

	const restore = src.slice(
		src.indexOf("function restoreClipFromSnapshot"),
		src.indexOf('if (clipType === "markers"'),
	);
	assert.match(
		restore,
		/effectsBridge\.replaceEffects\(clipId, clip\.effects/,
		"preview renders from the bridge; restoring only the clip leaves a removed effect on the canvas",
	);
});

test("the bridge replacement keeps ids and order and leaves grading alone", () => {
	const src = read("packages/actioneditor-editor/bridges/effects-bridge.ts");
	const body = src.slice(
		src.indexOf("replaceEffects("),
		src.indexOf("clearEffects(clipId: string)"),
	);
	assert.match(body, /id: e\.id/, "a new id here would orphan every toggle and removal");
	assert.match(body, /order: index/);
	assert.doesNotMatch(
		body,
		/setColorGradingSettings|clearColorGradingSettings/,
		"a chain edit says nothing about color grading, which is stored separately",
	);
	assert.match(body, /notifyEffectsChanged\(clipId\)/, "the canvas has to re-render");
});

test("bulk subtitle edits are recorded as one list-level step", () => {
	// addSubtitle / importSRT / applySubtitleStylePreset rewrite the whole cue list.
	// One entry per cue would make undoing a restyle of 200 captions unusable.
	const src = readSource("packages/actioneditor-editor/stores/project-store.ts");
	for (const name of ["addSubtitle: async", "importSRT: async", "applySubtitleStylePreset: async"]) {
		const from = src.indexOf(name);
		assert.ok(from > 0, `${name} not found`);
		const body = src.slice(from, from + 3000);
		assert.match(
			body,
			/pushTimelineListEntry\("subtitles", before\)/,
			`${name} must record the cue list as it stood`,
		);
	}
});

test("clip levels stay on the debounced snapshot, which restores them whole", () => {
	const src = readSource("packages/actioneditor-editor/stores/project-store.ts");

	// setClipVolume / setClipPan / setClipVolumeAutomation go through the clip
	// snapshot rather than audio/setVolume: they are dragged, and a full project
	// clone per pointer event is the cost the debounce exists to avoid.
	assert.match(
		src,
		/setClipVolume: \(clipId: string, volume: number\) => \{[\s\S]{0,400}?updateClipInPlace\(/,
	);
	assert.match(
		src,
		/setClipPan: \(clipId: string, pan: number\) => \{[\s\S]{0,400}?updateClipInPlace\(/,
	);
	assert.match(
		src,
		/setClipVolumeAutomation: \([\s\S]{0,600}?beginPropertySnapshot\(clipId\)/,
	);

	// And what makes that sufficient: the restore writes the whole snapshot back, but for what a table row set since.
	assert.match(
		src,
		/restored = \{ \.\.\.newClips\[clipIndex\], \.\.\.besideTheRow\(clipId, snap as Partial<Clip>, current\), id: clipId \}/,
	);

	// updateClipInPlace must keep taking the snapshot, or every caller loses undo.
	assert.match(
		src,
		/function updateClipInPlace\([\s\S]{0,400}?beginPropertySnapshot\(clipId\);\n\s*return updateClipInPlaceWithoutHistory/,
	);
});

console.log("undo-routing: all assertions passed");
