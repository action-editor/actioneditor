/**
 * 3D scene and object tracks.
 *
 * The thing worth pinning here is that there is no bake. A `scene3d` track is
 * drawn by the same Three.js renderer in the editor preview and inside
 * `VideoEngine.renderFrame`, so the pixels an agent sees in `editor_render_preview`
 * are the pixels that get encoded. That only holds while three separate wires
 * stay connected:
 *
 *   1. `VideoEngine` composites `scene3d` tracks through its injected frame
 *      provider — otherwise the export writes a hole where the 3D was.
 *   2. The provider is registered from the engine store, not from `Preview`,
 *      so a headless export with no Preview mounted still gets one.
 *   3. `ExportEngine` counts scene clips when it measures the project, or a
 *      3D-only project exports as zero-length.
 *
 * The engine itself is pure data, so that part is tested directly. WebGL is not
 * available here, so the wiring is asserted over the source.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { SceneEngine } from "../packages/actioneditor-core/src/scene3d/scene-engine";
import {
	DEFAULT_OBJECT_TRANSFORM_3D,
	type Object3DSource,
} from "../packages/actioneditor-core/src/scene3d/types";
import { viewportRect } from "../packages/actioneditor-core/src/scene3d/viewport-layout";
import {
	sampleAlongPath,
	takeToClipData,
} from "../packages/actioneditor-core/src/scene3d/take-recorder";
import { visemesFromAudio } from "../packages/actioneditor-core/src/scene3d/audio-visemes";
import type { Timeline } from "../packages/actioneditor-core/src/types/timeline";
import { editorTools } from "../lib/mcp/tools/editor";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const timeline = (
	tracks: Array<{ id: string; type: string; hidden?: boolean }>,
): Timeline =>
	({
		tracks: tracks.map((t) => ({ ...t, clips: [] })),
	}) as unknown as Timeline;

// ── Objects live inside a scene, and only while both are on screen ──────────

{
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({
		trackId: "track-scene",
		startTime: 2,
		duration: 6,
	});
	const object = engine.createObjectClip({
		trackId: "track-object",
		sceneId: scene.id,
		source: { kind: "primitive", primitive: "box", color: "#fff" },
		startTime: 3,
		duration: 2,
	});

	const tl = timeline([
		{ id: "track-scene", type: "scene3d" },
		{ id: "track-object", type: "object3d" },
	]);

	assert.equal(engine.getActiveScenes(tl, 1).length, 0, "scene has not started");
	assert.equal(engine.getActiveScenes(tl, 4).length, 1);
	assert.equal(engine.getActiveScenes(tl, 8).length, 0, "scene's end is exclusive");

	// The object's own span is what makes a character walk in and leave again.
	assert.equal(engine.getActiveObjectsForScene(tl, scene.id, 2.5).length, 0);
	assert.equal(engine.getActiveObjectsForScene(tl, scene.id, 3.5).length, 1);
	assert.equal(engine.getActiveObjectsForScene(tl, scene.id, 5.5).length, 0);

	// A hidden track hides its contents, the same as every other track type.
	const hidden = timeline([
		{ id: "track-scene", type: "scene3d" },
		{ id: "track-object", type: "object3d", hidden: true },
	]);
	assert.equal(engine.getActiveObjectsForScene(hidden, scene.id, 3.5).length, 0);

	// Deleting a scene rehomes its objects rather than deleting the user's work,
	// but with nowhere to go the object is left unbound and renders nothing —
	// which editor_state has to surface rather than leaving it a mystery.
	engine.removeSceneClip(scene.id);
	assert.equal(engine.getObjectClip(object.id)?.sceneId, "");
}

// ── Keyframes interpolate the transform, component by component ─────────────

{
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 10 });
	const object = engine.createObjectClip({
		trackId: "t2",
		sceneId: scene.id,
		source: { kind: "primitive", primitive: "box", color: "#fff" },
		duration: 10,
		transform: { ...DEFAULT_OBJECT_TRANSFORM_3D, position: { x: 0, y: 0, z: 0 } },
	});

	engine.setObjectKeyframe(object.id, "transform.position", 0, {
		x: 0,
		y: 0,
		z: 0,
	});
	engine.setObjectKeyframe(object.id, "transform.position", 4, {
		x: 4,
		y: 0,
		z: 0,
	});

	const keyed = engine.getObjectClip(object.id)!;
	assert.equal(keyed.keyframes.length, 2);
	assert.equal(engine.getObjectTransformAtTime(keyed, 0).position.x, 0);
	assert.equal(engine.getObjectTransformAtTime(keyed, 4).position.x, 4);

	// A vector interpolates per axis; easing means the midpoint need only be
	// strictly between the two keys, not exactly halfway.
	const mid = engine.getObjectTransformAtTime(keyed, 2).position;
	assert.ok(mid.x > 0 && mid.x < 4, `midpoint should be travelling, got ${mid.x}`);
	assert.equal(mid.y, 0, "an unkeyed axis must not drift");

	// Past the last key the value holds, so an object does not fly off after its
	// animation ends.
	assert.equal(engine.getObjectTransformAtTime(keyed, 9).position.x, 4);

	// Keying the same channel at the same time replaces rather than stacks, so
	// nudging a value twice does not leave a dead key behind.
	engine.setObjectKeyframe(object.id, "transform.position", 4, {
		x: 6,
		y: 0,
		z: 0,
	});
	const rekeyed = engine.getObjectClip(object.id)!;
	assert.equal(rekeyed.keyframes.length, 2);
	assert.equal(engine.getObjectTransformAtTime(rekeyed, 4).position.x, 6);

	// The MCP keyframe API carries one number per key, so what an agent writes
	// is a single axis rather than the whole vector the inspector keys.
	const lift = engine.createObjectClip({
		trackId: "t2",
		sceneId: scene.id,
		source: { kind: "primitive", primitive: "box", color: "#fff" },
		duration: 10,
		transform: { ...DEFAULT_OBJECT_TRANSFORM_3D, position: { x: 0, y: 0, z: 0 } },
	});
	engine.setObjectKeyframe(lift.id, "transform.position.y", 0, 0);
	engine.setObjectKeyframe(lift.id, "transform.position.y", 2, 3);
	const lifted = engine.getObjectClip(lift.id)!;
	assert.equal(engine.getObjectTransformAtTime(lifted, 2).position.y, 3);
	assert.equal(
		engine.getObjectTransformAtTime(lifted, 2).position.x,
		0,
		"keying one axis must leave the others where they were",
	);
}

// ── Camera keyframes ride on the scene ──────────────────────────────────────

{
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 10 });

	engine.setSceneKeyframe(scene.id, "camera.fov", 0, 20);
	engine.setSceneKeyframe(scene.id, "camera.fov", 2, 60);

	const keyed = engine.getSceneClip(scene.id)!;
	assert.equal(engine.getSceneCameraAtTime(keyed, 0).fov, 20);
	assert.equal(engine.getSceneCameraAtTime(keyed, 2).fov, 60);
	const mid = engine.getSceneCameraAtTime(keyed, 1).fov;
	assert.ok(mid > 20 && mid < 60, `fov should be moving, got ${mid}`);
}

// ── Presence is not speech ──────────────────────────────────────────────────

{
	// A character stays in the shot with a closed mouth while the other talks.
	// Tying the mouth to the clip's own span instead is what made both presenters
	// in a two-hander appear to speak at once.
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 20 });
	const speaker = engine.createObjectClip({
		trackId: "t2",
		sceneId: scene.id,
		duration: 20,
		source: {
			kind: "avatar",
			url: "https://example.test/a.vrm",
			speech: [
				{
					id: "turn-1",
					start: 5,
					duration: 2,
					visemes: [
						{ t: 0, d: 0.5, v: "aa" },
						{ t: 0.5, d: 0.5, v: "oh" },
					],
				},
			],
		},
	});

	assert.equal(engine.getVisemeAtTime(speaker, 1), "sil", "silent before the turn");
	assert.equal(engine.getVisemeAtTime(speaker, 5.2), "aa");
	assert.equal(engine.getVisemeAtTime(speaker, 5.7), "oh");
	assert.equal(engine.getVisemeAtTime(speaker, 9), "sil", "silent after the turn");
	assert.equal(
		engine.getActiveSpeechTurn(speaker, 9),
		null,
		"listening is the absence of a turn, not the absence of the character",
	);

	// A dialogue is built one line at a time against the same character. The
	// alternative — a fresh presenter per line — puts two copies of the same
	// person in the shot, each visible only while they speak.
	const withReply = engine.addSpeechTurn(speaker.id, {
		id: "turn-2",
		start: 12,
		duration: 3,
		visemes: [{ t: 0, d: 3, v: "ee" }],
	});
	assert.ok(withReply);
	assert.equal(withReply!.id, speaker.id, "the line joins the existing character");
	const turnsOf = (clip: { source: Object3DSource }) =>
		clip.source.kind === "avatar" ? (clip.source.speech ?? []) : [];
	assert.equal(turnsOf(withReply!).length, 2);
	assert.equal(
		engine.getVisemeAtTime(withReply!, 5.2),
		"aa",
		"the first line survives",
	);
	assert.equal(engine.getVisemeAtTime(withReply!, 13), "ee");
	assert.equal(engine.getVisemeAtTime(withReply!, 10), "sil", "silent between lines");

	// A line running past the end of the clip would cut the character off
	// mid-sentence, which reads as a bug rather than as a timing choice.
	const overrun = engine.addSpeechTurn(speaker.id, {
		id: "turn-3",
		start: 18,
		duration: 6,
		visemes: [],
	});
	assert.equal(overrun!.startTime + overrun!.duration, 24);

	// Turns are kept in time order however they arrive, so an out-of-order
	// insertion does not shadow a later one during lookup.
	const outOfOrder = engine.addSpeechTurn(speaker.id, {
		id: "turn-0",
		start: 1,
		duration: 1,
		visemes: [{ t: 0, d: 1, v: "ou" }],
	});
	assert.deepEqual(
		turnsOf(outOfOrder!).map((t) => t.id),
		["turn-0", "turn-1", "turn-2", "turn-3"],
	);

	// Only a character can be given a line; scenery has no mouth.
	const prop = engine.createObjectClip({
		trackId: "t3",
		sceneId: scene.id,
		source: { kind: "primitive", primitive: "box", color: "#fff" },
	});
	assert.equal(
		engine.addSpeechTurn(prop.id, {
			id: "x",
			start: 0,
			duration: 1,
			visemes: [],
		}),
		undefined,
	);
}

// ── Two characters have to look at each other, not down the lens ────────────

{
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 10 });
	const avatar = (x: number) =>
		engine.createObjectClip({
			trackId: "t2",
			sceneId: scene.id,
			duration: 10,
			source: { kind: "avatar", url: `https://example.test/${x}.vrm` },
			transform: { ...DEFAULT_OBJECT_TRANSFORM_3D, position: { x, y: 0, z: 0 } },
		});
	const host = avatar(-0.6);
	const guest = avatar(0.6);

	// Defaulting to the camera is right for a piece to camera and wrong for a
	// two-hander, so it has to be addressable per character.
	assert.equal(host.lookAt, undefined, "unset means the camera");
	const facing = engine.updateObjectClip(host.id, {
		lookAt: { clipId: guest.id },
	});
	assert.deepEqual(facing?.lookAt, { clipId: guest.id });
	assert.equal(engine.updateObjectClip(guest.id, { lookAt: "none" })?.lookAt, "none");

	const renderer = read("packages/actioneditor-editor/editor/preview/scene3d-renderer.ts");
	assert.ok(
		renderer.includes("setLookAtTarget"),
		"the renderer must actually aim the head, not just carry the field",
	);
	assert.ok(
		renderer.includes("character.poseIdleAt(time)"),
		"a character with no active action must return to idle, or a one-shot wave clamps and they hold the pose all shot",
	);
	assert.ok(
		/resolveClipByName\([^)]*\)\s*\?\?\s*[\s\S]{0,40}resolveAction/.test(renderer),
		"an action named by canonical verb must fall back to the rig's pattern match",
	);
	// Aiming at the clip's origin points both people at the floor: a character
	// stands with their feet at y = 0.
	assert.ok(
		/boundsMeters\.y\s*\*/.test(renderer),
		"look-at must aim at head height, derived from the other character's bounds",
	);
}

{
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 10 });
	const host = engine.createObjectClip({
		trackId: "t2",
		sceneId: scene.id,
		duration: 10,
		source: { kind: "avatar", url: "https://example.test/host.glb" },
	});
	const cup = engine.createObjectClip({
		trackId: "t2",
		sceneId: scene.id,
		duration: 10,
		source: { kind: "glb", url: "https://example.test/cup.glb" },
		attachTo: { clipId: host.id, bone: "RightHand" },
	});
	assert.deepEqual(cup.attachTo, { clipId: host.id, bone: "RightHand" });
	assert.equal(
		engine.updateObjectClip(cup.id, { attachTo: undefined })?.attachTo,
		undefined,
	);
	const character = read("packages/actioneditor-editor/editor/preview/character-instance.ts");
	assert.match(character, /sit:/);
	assert.match(character, /lie:/);
	assert.match(character, /eat:/);
	assert.match(character, /lift:/);
	assert.match(character, /getUp|standUp/);
	const renderer = read("packages/actioneditor-editor/editor/preview/scene3d-renderer.ts");
	assert.match(renderer, /applyAttachments/);
	assert.match(renderer, /findNamedBone/);
	assert.match(renderer, /attachTo/);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /attachClipId/);
	assert.match(ops, /attachBone/);
}

// ── Actions come out of the rig, and time themselves over a distance ────────

{
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 10 });
	const character = engine.createObjectClip({
		trackId: "t2",
		sceneId: scene.id,
		startTime: 0,
		duration: 4,
		source: { kind: "avatar", url: "https://example.test/a.vrm" },
	});

	const walked = engine.addObjectAction(character.id, {
		id: "a1",
		clipName: "walk",
		start: 1,
		duration: 2,
		loop: true,
		from: { x: -2, z: 0 },
		to: { x: 2, z: 0 },
	});
	assert.equal(walked?.actions?.length, 1);

	// An action running past the character's exit would be cut off mid-stride.
	const waved = engine.addObjectAction(character.id, {
		id: "a2",
		clipName: "wave",
		start: 4,
		duration: 2,
		loop: false,
	});
	assert.equal(waved!.startTime + waved!.duration, 6);
	assert.deepEqual(
		waved!.actions!.map((a) => a.id),
		["a1", "a2"],
		"actions stay in time order so the later one takes over",
	);

	assert.ok(engine.removeObjectAction(character.id, "a1"));
	assert.deepEqual(
		engine.getObjectClip(character.id)!.actions!.map((a) => a.id),
		["a2"],
	);

	// A walk cycle covers no ground on its own, so four metres is a matter of
	// timing the slide — an agent should not have to invent the number.
	assert.equal(SceneEngine.gaitDuration("walk", 4.2).toFixed(2), "3.00");
	assert.ok(
		SceneEngine.gaitDuration("run", 4.2) < SceneEngine.gaitDuration("walk", 4.2),
		"running covers the same ground faster",
	);
	assert.equal(
		SceneEngine.gaitDuration("wave", 1.4),
		SceneEngine.gaitDuration("walk", 1.4),
		"an unknown gait falls back to walking rather than to zero",
	);
}

// ── The viewport is 2D placement, in fractions of the canvas ────────────────

{
	const full = viewportRect(
		{
			position: { x: 0.5, y: 0.5 },
			scale: { x: 1, y: 1 },
			anchor: { x: 0.5, y: 0.5 },
			rotation: 0,
			opacity: 1,
		},
		1920,
		1080,
	);
	assert.equal(full.width, 1920);
	assert.equal(full.height, 1080);
	assert.equal(full.centerX, 960);

	// A quarter-size viewport in the bottom-right corner: the picture-in-picture
	// case, and the reason scale is a fraction rather than pixels.
	const pip = viewportRect(
		{
			position: { x: 0.75, y: 0.75 },
			scale: { x: 0.25, y: 0.25 },
			anchor: { x: 0.5, y: 0.5 },
			rotation: 0,
			opacity: 0.8,
		},
		1920,
		1080,
	);
	assert.equal(pip.width, 480);
	assert.equal(pip.height, 270);
	assert.equal(pip.centerX, 1440);
	assert.equal(pip.opacity, 0.8);
}

// ── The export path draws 3D through the same renderer as the preview ───────

{
	const videoEngine = read("packages/actioneditor-core/src/video/video-engine.ts");
	assert.ok(
		videoEngine.includes("setScene3DFrameProvider"),
		"VideoEngine must accept an injected 3D renderer, or the export has no way to draw a scene",
	);
	assert.ok(
		/scene3DFrameProvider/.test(videoEngine) &&
			/"scene3d"/.test(videoEngine),
		"renderFrame must composite scene3d tracks",
	);

	const engineStore = read("packages/actioneditor-editor/stores/engine-store.ts");
	assert.ok(
		engineStore.includes("registerCanvasFrameProviders"),
		"the providers must be registered from the engine store — a headless export mounts no Preview",
	);

	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	assert.ok(
		preview.includes("renderScene3DTrackToCanvas"),
		"the preview must call the shared renderer rather than one of its own",
	);
	assert.ok(
		preview.includes("scene3dActiveAt"),
		"preview play must composite scene3d the same way pause does, or playback goes blank while pause still shows the avatar",
	);
	assert.match(
		preview,
		/getActiveScenes/,
		"scene clips live in SceneEngine, not track.clips — play must query the engine or it thinks nothing 3D is on the timeline",
	);
	assert.match(
		preview,
		/getAllSceneClips\(\)\.some/,
		"native <video> playback cannot composite WebGL, so a 3D clip must force the canvas path even when track.clips is empty",
	);

	const inspector = read(
		"packages/actioneditor-editor/editor/inspector/Scene3DSection.tsx",
	);
	assert.match(
		inspector,
		/libraryWithMesh/,
		"in-scene presenters need the same library picker overlay presenters already have",
	);
	assert.match(
		inspector,
		/placeholder="https:\/\/…\/character\.glb"/,
		"the model URL has to be editable, not a read-only dump of source.url",
	);
	assert.match(
		inspector,
		/select-text/,
		"the editor shell is select-none, so the URL field must opt back into text selection or paste cannot replace the value",
	);
	assert.match(inspector, /t\("object\.applyUrl"\)/);
	assert.match(
		read("lib/i18n/messages/en/inspectorSections.json"),
		/"applyUrl": "Apply URL"/,
	);
	assert.match(
		read("packages/actioneditor-editor/editor/InspectorPanel.tsx"),
		/custom-scrollbar select-text/,
		"the editor root is select-none; the inspector has to opt back into text or every URL/text field is un-pasteable",
	);
	const previewRenderer = read(
		"packages/actioneditor-editor/editor/preview/scene3d-preview.ts",
	);
	assert.ok(
		previewRenderer.includes("getScene3DRenderer"),
		"preview and export must share one Scene3DRenderer instance",
	);
	assert.ok(
		previewRenderer.includes("drawViewportImage"),
		"both paths must place the viewport with the same helper, or the rectangle drifts",
	);

	const trellisMaps = read(
		"packages/actioneditor-editor/editor/preview/trellis-maps.ts",
	);
	assert.match(
		trellisMaps,
		/const mats: Material\[] = Array\.isArray\(original\) \? original : \[original\]/,
		"Array.isArray must stay in the ternary: a wasArray boolean does not narrow Material | Material[] and Next tsc fails the for-of",
	);
	assert.match(
		trellisMaps,
		/MeshBasicMaterial/,
		"a photo albedo re-lit as MeshStandardMaterial looks greyer than the source still",
	);
	assert.match(
		trellisMaps,
		/toneMapped:\s*false/,
		"ACES on an unlit photo map still compresses chroma",
	);
	assert.match(
		trellisMaps,
		/SRGBColorSpace/,
		"a linear-tagged atlas looks washed next to the source jpeg",
	);

	const exportEngine = read("packages/actioneditor-core/src/export/export-engine.ts");
	assert.ok(
		/sceneEngine\.getAllSceneClips\(\)/.test(exportEngine),
		"a 3D-only project must measure as having a duration, or it exports empty",
	);

	// requestAnimationFrame would stall a headless worker that drives frames
	// one at a time, so the renderer has to draw synchronously.
	const renderer = read("packages/actioneditor-editor/editor/preview/scene3d-renderer.ts");
	assert.ok(
		!/requestAnimationFrame\(/.test(renderer),
		"Scene3DRenderer must not schedule its own frames",
	);
	assert.ok(
		/preserveDrawingBuffer:\s*true/.test(renderer),
		"the compositor reads the WebGL canvas back after the draw, which needs preserveDrawingBuffer",
	);
	assert.ok(
		/toneMapping\s*=\s*THREE\.NoToneMapping/.test(renderer),
		"ACESFilmic is the r152+ default and greys a TRELLIS photo albedo versus the source still",
	);

	// The documented way to size a model is to read boundsMeters, scale, and
	// read it again. Reporting the bounds once at load makes that second read
	// return the pre-scale size forever, so the fix looks like it did nothing.
	assert.ok(
		/reportedScale/.test(renderer) && !/boundsReported/.test(renderer),
		"bounds must be re-reported when the scale changes, not latched at load",
	);
	assert.ok(
		/applyTransform\([\s\S]{0,160}this\.reportBounds\(/.test(renderer),
		"reportBounds must run in the frame loop so a rescale is measured",
	);
}

// ── The MCP surface says what an agent needs to know ────────────────────────

{
	const tool = (name: string) => {
		const found = editorTools.find((t) => t.name === name);
		assert.ok(found, `${name} must be declared`);
		return found!;
	};

	for (const name of ["editor_add_scene3d", "editor_add_object3d"]) {
		const declared = tool(name);
		assert.equal(declared.runtime, "browser", `${name} needs the editor tab`);
		const ops = (
			(declared.inputSchema as { properties: Record<string, { enum?: string[] }> })
				.properties.op
		)?.enum;
		for (const op of ["add", "update", "remove", "list"]) {
			assert.ok(ops?.includes(op), `${name} must offer "${op}"`);
		}
	}

	// A rig can only do what its file ships with, so the vocabulary has to come
	// back from the asset rather than be guessed at by the agent.
	const objectOps = (
		tool("editor_add_object3d").inputSchema as {
			properties: Record<string, { enum?: string[]; description?: string }>;
		}
	).properties;
	assert.ok(objectOps.op.enum?.includes("action"));
	assert.ok(
		/rigging\.actions/.test(objectOps.action.description ?? ""),
		"the action argument must point at the per-object list of what the rig can do",
	);
	assert.ok(
		/in place/.test(objectOps.toX.description ?? ""),
		"toX must explain that locomotion clips do not travel on their own",
	);

	// Units are the thing an agent cannot guess. Without "metres" in the
	// description a model gets placed at y:100 and disappears above the frame.
	for (const name of ["editor_add_scene3d", "editor_add_object3d"]) {
		assert.ok(
			/metre|meter/i.test(tool(name).description),
			`${name} must state that the world is measured in metres`,
		);
	}
	assert.ok(
		/bounds/i.test(tool("editor_add_object3d").description),
		"editor_add_object3d must point at boundsMeters — it is the only way to catch a model authored in another unit",
	);

	// primitive/color/mediaId sit at the top level next to op:"update", so an
	// agent will reasonably pass them to recolour or swap something. The handler
	// has to act on them: ignoring them is a silent no-op with an ok:true.
	const editorOps = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const updateBranch = editorOps.slice(
		editorOps.indexOf("export async function editorAddObject3d"),
	);
	assert.ok(
		/sourceFromArgs\(existing\.source\)/.test(updateBranch),
		"op:'update' must apply source edits (shape, colour, model swap), not just the transform",
	);
	assert.ok(
		/source[\s\S]{0,120}boundsMeters:\s*undefined[\s\S]{0,60}rigging:\s*undefined/.test(
			updateBranch,
		),
		"a source swap must clear the measurements taken from the asset it replaced",
	);
	for (const arg of ["primitive", "color", "mediaId", "start", "duration"]) {
		assert.ok(
			/update/i.test(objectOps[arg]?.description ?? ""),
			`${arg} must say it works on op:'update' — otherwise an agent removes and re-adds, losing the clipId`,
		);
	}

	// Both the skill doc and the tool description send agents to
	// editor_set_keyframes to animate a 3D clip, but scene/object clips are held
	// by the SceneEngine rather than on a timeline track, so the generic
	// classifier does not see them and the call used to answer "No clip".
	assert.ok(
		/setScene3DKeyframes\([\s\S]{0,200}\)\;?\s*\n\s*if \(scene3d\) return scene3d/.test(
			editorOps,
		),
		"editor_set_keyframes must route 3D clip ids to the SceneEngine before classifyClip rejects them",
	);
	assert.ok(
		/is not an animatable channel/.test(editorOps),
		"a property path that names no channel must be refused, not written as a keyframe that animates nothing",
	);

	// Building a dialogue means adding a line to someone already in the shot.
	// Without objectClipId an agent can only add presenters, and a four-line
	// exchange becomes four people.
	const presenter = tool("editor_add_presenter");
	const presenterProps = (
		presenter.inputSchema as {
			properties: Record<string, { description?: string }>;
		}
	).properties;
	for (const arg of ["objectClipId", "start", "placement", "sceneId"]) {
		assert.ok(presenterProps[arg], `editor_add_presenter must take ${arg}`);
	}
	assert.ok(
		/in-scene/.test(presenterProps.objectClipId.description ?? ""),
		"objectClipId must say it appends a line to an existing in-scene character",
	);
	const objectProps = (
		tool("editor_add_object3d").inputSchema as {
			properties: Record<string, { description?: string }>;
		}
	).properties;
	assert.ok(objectProps.lookAt, "editor_add_object3d must expose lookAt");
	assert.ok(
		/camera/.test(objectProps.lookAt.description ?? ""),
		"lookAt must document the camera default an agent has to override for a two-shot",
	);
	assert.ok(objectProps.attachClipId, "editor_add_object3d must expose attachClipId");
	assert.ok(objectProps.attachBone, "editor_add_object3d must expose attachBone");
	assert.match(objectProps.action.description ?? "", /sit/);
	assert.match(objectProps.action.description ?? "", /lift/);

	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	for (const name of ["editor_add_scene3d", "editor_add_object3d"]) {
		assert.ok(relay.includes(`${name}:`), `${name} needs a relay handler`);
	}

	// An unbound object is invisible with no explanation on the timeline.
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(
		ops.includes("not bound to a scene and will not render"),
		"editor_state must warn about objects with a dangling sceneId",
	);
	assert.ok(
		/kind:\s*"scene3d"/.test(ops),
		"editor_state must list scene clips, which live in the SceneEngine and not in track.clips",
	);
	// speechEnd is what lets an agent chain lines without doing arithmetic on
	// word timings it never sees.
	assert.ok(
		/speechEnd/.test(ops),
		"editor_add_presenter must report where the line ends, so the reply knows where to start",
	);

	const builder = read("lib/video-template/build-slides-into-editor.ts");
	assert.ok(
		builder.includes("addSpeechTurn"),
		"an in-scene line with an existing clipId must append a turn, not add a second character",
	);
	assert.ok(
		/start\s*\+\s*\(speechResult!\.wtimes/.test(builder),
		"captions for a later line must be shifted onto the timeline, not left clip-relative",
	);
}

// ── Surfaces: a moving texture without a video or a shader ──────────────────

{
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 10 });
	const pond = engine.createObjectClip({
		trackId: "t2",
		sceneId: scene.id,
		source: { kind: "primitive", primitive: "plane", color: "#4f9cf9" },
		duration: 10,
	});

	const painted = engine.updateObjectClip(pond.id, {
		materials: [
			{
				roughness: 0.1,
				texture: {
					mediaId: "water",
					repeat: { x: 8, y: 8 },
					scroll: { x: 0.04, y: 0.02 },
				},
			},
		],
	});
	assert.equal(painted?.materials?.[0].texture?.scroll?.x, 0.04);
	// Surfaces persist with the clip, or a reopened project loses its water.
	const reloaded = new SceneEngine();
	reloaded.loadObjectClips([painted!]);
	assert.equal(
		reloaded.getObjectClip(pond.id)?.materials?.[0].texture?.repeat?.y,
		8,
	);

	const renderer = read("packages/actioneditor-editor/editor/preview/scene3d-renderer.ts");
	// Scrolling off a frame counter would drift; off the clip's own elapsed
	// time the same second always looks the same.
	assert.ok(
		/const local = Math\.max\(0, time - clip\.startTime\)/.test(renderer),
		"texture scroll must be computed from the clip's elapsed time, not accumulated per frame",
	);
	assert.ok(
		/await this\.advanceSurfaces\(/.test(renderer),
		"a video texture must be awaited, or the exporter encodes whichever frame the decoder had",
	);
	assert.ok(
		/if \(!override\.color\) material\.color\.set\("#ffffff"\)/.test(renderer),
		"a texture with no colour asked for must not be tinted by the primitive's default blue",
	);

	const cache = read("packages/actioneditor-editor/editor/preview/scene3d-texture-cache.ts");
	assert.ok(
		/video\.currentTime = target/.test(cache) && !/video\.play\(\)/.test(cache),
		"a video texture must be seeked to the frame being drawn rather than left playing on its own clock",
	);
}

// ── An imported set comes apart into directable pieces ──────────────────────

{
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 10 });
	const part = engine.createObjectClip({
		trackId: "t2",
		sceneId: scene.id,
		source: { kind: "glb", mediaId: "woodland", node: "Pond" },
		duration: 10,
	});
	assert.equal(
		(part.source as Extract<Object3DSource, { kind: "glb" }>).node,
		"Pond",
	);

	const renderer = read("packages/actioneditor-editor/editor/preview/scene3d-renderer.ts");
	// Two clips on the same file that show different parts of it must not
	// share one cached object.
	assert.ok(
		/source\.node \|\| source\.hiddenNodes\?\.length/.test(renderer),
		"the source identity must include which part is shown, or a second part reuses the first's mesh",
	);
	assert.ok(
		/placed\.applyMatrix4\(found\.matrixWorld\)/.test(renderer),
		"an extracted part must keep the place the file gave it, so a default transform leaves it put",
	);
	assert.ok(
		/collectNodeNames/.test(renderer) && /meshNames/.test(renderer),
		"the renderer must report a model's parts, or there is no way to learn what to address",
	);
}

// ── A frame is a function of its time, not of how you got there ─────────────

{
	const character = read("packages/actioneditor-editor/editor/preview/character-instance.ts");
	assert.ok(
		/action\.time =/.test(character) && /this\.mixer\.update\(0\)/.test(character),
		"the body pose must be set from the timeline, or a scrub and a play disagree",
	);
	assert.ok(
		!/mixer\?\.update\(delta\)/.test(character),
		"advancing the mixer by delta reintroduces the accumulation poseAt exists to remove",
	);

	const renderer = read("packages/actioneditor-editor/editor/preview/scene3d-renderer.ts");
	assert.ok(
		/character\.poseAt\([\s\S]{0,160}time - active\.start/.test(renderer),
		"an action's pose must come from how far into its own window the playhead is",
	);
}

// ── The camera can hold on someone who moves, and the light can change ──────

{
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 10 });
	const walker = engine.createObjectClip({
		trackId: "t2",
		sceneId: scene.id,
		source: { kind: "avatar", url: "a.vrm" },
		duration: 10,
	});

	const bound = engine.updateSceneClip(scene.id, {
		camera: {
			...scene.camera,
			follow: { clipId: walker.id, mode: "aim" },
		},
	});
	assert.equal(bound?.camera.follow?.clipId, walker.id);

	// A follow has to read the pose, not the authored transform: a walk action
	// slides the root along the ground and never touches the clip's position.
	const renderer = read("packages/actioneditor-editor/editor/preview/scene3d-renderer.ts");
	assert.ok(
		/private applyFollow\([\s\S]{0,700}aimPointOf\(target/.test(renderer) &&
			/function aimPointOf[\s\S]{0,300}getWorldPosition/.test(renderer),
		"a follow must aim at where the object ended up this frame, not at its authored transform",
	);
	assert.ok(
		/mode === "track"[\s\S]{0,300}target\.root\.position/.test(renderer),
		"a tracking camera must keep its offset from the object's live position",
	);
	assert.ok(
		/this\.applyFollow\(entry, sceneClip\);/.test(renderer) &&
			renderer.indexOf("this.applyFollow(entry, sceneClip);") >
				renderer.indexOf("await this.advanceSurfaces(clip, object, time);"),
		"the follow must run after the objects are posed, or it trails them by a frame",
	);

	// Lights animate off the same keyframe list as the camera, told apart by
	// the root of the path.
	const dusk = engine.setSceneKeyframe(scene.id, "lights.ambient", 0, 1);
	assert.ok(dusk, "a light must accept a keyframe");
	engine.setSceneKeyframe(scene.id, "lights.ambient", 4, 0.1);
	const lit = engine.getSceneClip(scene.id);
	if (!lit) throw new Error("scene went missing");
	assert.equal(engine.getSceneLightsAtTime(lit, 0).ambient, 1);
	assert.equal(engine.getSceneLightsAtTime(lit, 4).ambient, 0.1);
	assert.ok(
		engine.getSceneLightsAtTime(lit, 2).ambient < 1 &&
			engine.getSceneLightsAtTime(lit, 2).ambient > 0.1,
		"a light keyframe must interpolate between its keys",
	);
	// Animating the light must not disturb the camera sharing that list.
	assert.equal(
		engine.getSceneCameraAtTime(lit, 2).fov,
		scene.camera.fov,
		"a lights.* keyframe must leave the camera alone",
	);

	const preview = read("packages/actioneditor-editor/editor/preview/scene3d-renderer.ts");
	assert.ok(
		/getSceneLightsAtTime\(sceneClip, time\)/.test(preview),
		"the renderer must read the animated lights, or keyframing one changes nothing on screen",
	);
}

// ── A recorded performance becomes ordinary timeline data ───────────────────

{
	// A straight walk east, sampled at 30 Hz the way a live take would be.
	const samples = [];
	for (let i = 0; i <= 60; i++) {
		const t = i / 30;
		samples.push({
			t,
			position: { x: t * 1.4, y: 0, z: 0 },
			rotationY: 90,
			gait: i === 0 ? "idle" : "walk",
		});
	}

	const take = takeToClipData(samples);

	// The point of simplification: a straight line needs two keys, not sixty.
	const xKeys = take.keyframes.filter((kf) => kf.property === "transform.position.x");
	assert.ok(
		xKeys.length <= 4,
		`a straight line must simplify to a handful of keys, got ${xKeys.length}`,
	);
	assert.equal(take.sampleCount, 61);

	// A channel nobody moved must not litter the timeline.
	const zKeys = take.keyframes.filter((kf) => kf.property === "transform.position.z");
	assert.equal(zKeys.length, 1, "an axis that never moved needs one key, not two");

	// And it has to still land where the performance did.
	const last = xKeys[xKeys.length - 1];
	assert.ok(
		Math.abs((last.value as number) - 2 * 1.4) < 0.05,
		"simplification must not move where the character ended up",
	);
	assert.ok(
		take.keyframes.every((kf) => kf.easing === "linear"),
		"recorded samples already describe the motion; easing between them invents acceleration",
	);

	// The legs come out as in-place cycles, never as ground travel, or they
	// would fight the position keyframes carrying the same movement.
	assert.ok(take.actions.length >= 1);
	assert.ok(
		take.actions.every((action) => !action.from && !action.to),
		"a take's actions must not also carry the character across the ground",
	);
	assert.ok(
		take.actions.some((action) => action.clipName === "walk"),
		"a walking performance must produce a walk cycle",
	);

	// A flicker in the gait must not become a one-frame stutter in the legs.
	const flickering = samples.map((sample, i) => ({
		...sample,
		gait: i === 30 ? "idle" : "walk",
	}));
	const smoothed = takeToClipData(flickering, { minActionSeconds: 0.25 });
	assert.equal(
		smoothed.actions.length,
		1,
		"a momentary gait change must be absorbed rather than cutting the cycle in three",
	);
}

// ── Facing does not unwind the long way round ───────────────────────────────

{
	// Crossing the ±180 boundary: 170° → -170° is a 20° turn, not a 340° one.
	const samples = [
		{ t: 0, position: { x: 0, y: 0, z: 0 }, rotationY: 170, gait: "idle" },
		{ t: 0.5, position: { x: 0, y: 0, z: 0 }, rotationY: 178, gait: "idle" },
		{ t: 1, position: { x: 0, y: 0, z: 0 }, rotationY: -175, gait: "idle" },
		{ t: 1.5, position: { x: 0, y: 0, z: 0 }, rotationY: -170, gait: "idle" },
	];
	const take = takeToClipData(samples, { rotationTolerance: 0.5 });
	const yaw = take.keyframes
		.filter((kf) => kf.property === "transform.rotation.y")
		.map((kf) => kf.value as number);

	const swing = Math.max(...yaw) - Math.min(...yaw);
	assert.ok(
		swing < 45,
		`a turn across the wrap point must stay small, got a ${swing.toFixed(0)}° swing`,
	);
}

// ── An agent-supplied route is treated as a performance ─────────────────────

{
	const samples = sampleAlongPath(
		[
			{ x: 0, z: 0 },
			{ x: 0, z: 5 },
			{ x: 4, z: 5 },
		],
		{ gait: "walk", startTime: 2 },
	);

	assert.ok(samples.length > 10, "a route must be filled out densely enough to simplify");
	assert.equal(samples[0].t, 2, "a route must start when it was asked to");
	// 9 m at the walk speed of 1.4 m/s.
	const expected = 2 + 9 / 1.4;
	assert.ok(
		Math.abs(samples[samples.length - 1].t - expected) < 0.2,
		"an untimed route must be paced by the gait's own speed",
	);

	// Facing follows travel, so the character turns the corner.
	const early = samples[2].rotationY;
	const late = samples[samples.length - 3].rotationY;
	assert.ok(
		Math.abs(early - late) > 45,
		"a route with a corner in it must turn the character",
	);

	const take = takeToClipData(samples);
	assert.ok(
		take.keyframes.filter((kf) => kf.property === "transform.position.x").length < 10,
		"a two-leg route must not need a key per sample",
	);

	// A pinned time overrides the gait's pacing, for hitting a beat.
	const pinned = sampleAlongPath(
		[
			{ x: 0, z: 0, t: 0 },
			{ x: 0, z: 20, t: 3 },
		],
		{ gait: "walk" },
	);
	assert.ok(
		Math.abs(pinned[pinned.length - 1].t - 3) < 0.1,
		"a waypoint with a time must be arrived at then, not when the gait would have",
	);
}

// ── Mouth shapes off a waveform ─────────────────────────────────────────────

{
	const sampleRate = 16000;
	const seconds = 1;
	const samples = new Float32Array(sampleRate * seconds);
	// Silence, then a loud low tone, so the analysis has something to find.
	for (let i = sampleRate / 2; i < samples.length; i++) {
		samples[i] = 0.4 * Math.sin((2 * Math.PI * 400 * i) / sampleRate);
	}

	const visemes = visemesFromAudio(samples, sampleRate);
	assert.ok(visemes.length >= 2, "silence then speech must produce at least two shapes");
	assert.equal(visemes[0].v, "sil", "a silent lead-in must close the mouth");
	assert.ok(
		visemes.some((entry) => entry.v !== "sil"),
		"a loud tone must open the mouth",
	);
	// Runs are merged, so a steady tone is one entry rather than one per frame.
	assert.ok(
		visemes.length < 8,
		`a steady sound must merge into a run, got ${visemes.length} entries`,
	);
	assert.ok(
		visemes.every((entry, i) => i === 0 || entry.t >= visemes[i - 1].t),
		"a viseme timeline must be in time order",
	);

	// Silence alone must never claim the character is talking.
	const quiet = visemesFromAudio(new Float32Array(sampleRate), sampleRate);
	assert.ok(
		quiet.every((entry) => entry.v === "sil"),
		"an empty recording must not move the mouth",
	);

	// The offset places a turn on the timeline rather than at zero.
	const shifted = visemesFromAudio(samples, sampleRate, { offset: 5 });
	assert.ok(shifted[0].t >= 5, "an offset must move the timeline onto the turn's start");
}

// ── The game host refuses what it cannot reproduce ──────────────────────────

{
	const host = read("packages/actioneditor-editor/editor/preview/game-host.ts");
	assert.ok(
		/setAttribute\(\s*"sandbox",\s*"allow-scripts"\s*\)/.test(host) &&
			!/setAttribute\(\s*"sandbox",\s*"[^"]*allow-same-origin/.test(host),
		"a guest game must not be handed the editor's origin",
	);
	assert.ok(
		/window\.requestAnimationFrame = \(\) => \{[\s\S]{0,200}throw/.test(host),
		"a guest that runs its own loop must fail at load, not silently desync the export",
	);
	assert.ok(
		/Math\.random = mulberry32/.test(host),
		"unseeded randomness would make the same take export differently each run",
	);
	assert.ok(
		/data\.rewind/.test(host) && /game\.reset/.test(host),
		"a simulation cannot be evaluated backwards, so seeking must replay from the start",
	);
	assert.ok(
		/this\.stepSec = 1 \/ frameRate/.test(host),
		"a varying timestep makes a physics result depend on the frame rate it was drawn at",
	);
}

// ── A live take is quarantined from the deterministic path ──────────────────

{
	const session = read("packages/actioneditor-editor/editor/preview/take-session.ts");
	assert.ok(
		/requestAnimationFrame/.test(session),
		"a live take is driven by real frames; that is what makes it a performance",
	);
	assert.ok(
		/takeToClipData/.test(session),
		"a take must end as keyframes, or the non-determinism outlives the recording",
	);

	const renderer = read("packages/actioneditor-editor/editor/preview/scene3d-renderer.ts");
	assert.ok(
		/setLivePose/.test(renderer) && /livePoses\.delete/.test(renderer),
		"the live override must be clearable, or a finished take keeps overriding its own keyframes",
	);
}

console.log("scene3d: all assertions passed");
