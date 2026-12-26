/**
 * The ready-made 3D characters can move.
 *
 * Their files hold a skeleton and no animation, so wave, talk and idle answered "ok" and the
 * character stood with its arms out, its back to the camera (2026-12-25). These load the real files
 * through the code the preview and the export draw with, and measure where the hands and feet are.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as THREE from "three";
import { CYCLE_ACTIONS, SceneEngine } from "@actioneditor/core";
import { buildExtensionsFromEngines, type ProjectLike, readExtensionsFromProject, writeExtensionsToProject } from "../lib/editor/ext-sync";
import { CharacterInstance } from "../packages/actioneditor-editor/editor/preview/character-instance";

const NAMES = ["rose", "robert", "olivia", "erika", "kate", "david", "chad", "astronaut"];
const VERBS = ["idle", "walk", "run", "jog", "wave", "raiseHand", "lowerHand", "talk", "sit", "stand", "lie", "eat", "lift"];

/** The file without its pictures, which need a browser to decode. */
function withoutPictures(name: string, change?: (json: Record<string, unknown>) => void): ArrayBuffer {
	const file = readFileSync(`public/avatars/${name}.vrm`);
	const jsonLength = file.readUInt32LE(12);
	const json = JSON.parse(file.subarray(20, 20 + jsonLength).toString("utf8"));
	for (const key of ["images", "textures", "samplers"]) delete json[key];
	json.materials = json.materials.map((m: { name?: string }) => ({ name: m.name }));
	for (const m of json.extensions.VRM.materialProperties ?? []) m.textureProperties = {};
	delete json.extensions.VRM.meta?.texture;
	change?.(json);
	let text = JSON.stringify(json);
	while (Buffer.byteLength(text) % 4) text += " ";
	const chunk = Buffer.from(text, "utf8");
	const head = Buffer.alloc(20);
	file.copy(head, 0, 0, 20);
	head.writeUInt32LE(20 + chunk.length + (file.length - 20 - jsonLength), 8);
	head.writeUInt32LE(chunk.length, 12);
	const out = Buffer.concat([head, chunk, file.subarray(20 + jsonLength)]);
	return out.buffer.slice(out.byteOffset, out.byteOffset + out.length) as ArrayBuffer;
}

type Bones = Record<string, THREE.Vector3>;

/** Where the bones are, as the renderer leaves them: the clip's transform on the root, then the pose. */
function bones(character: CharacterInstance, pose?: () => void): Bones {
	character.root.rotation.set(0, 0, 0);
	pose?.();
	character.update(0, 0);
	character.root.updateWorldMatrix(true, true);
	const humanoid = (character as unknown as { vrm: import("@pixiv/three-vrm").VRM }).vrm.humanoid;
	const at = (name: string) => humanoid.getRawBoneNode(name as never)!.getWorldPosition(new THREE.Vector3());
	return Object.fromEntries(
		["hips", "head", "leftUpperArm", "rightUpperArm", "leftHand", "rightHand", "leftLowerLeg", "rightLowerLeg", "leftFoot", "rightFoot", "leftToes"].map((n) => [n, at(n)]),
	);
}

test("every ready-made character stands, waves and talks, facing the camera", async () => {
	for (const name of NAMES) {
		const c = await CharacterInstance.load(`${name}.vrm`, withoutPictures(name), { facesFront: true });
		assert.deepEqual([...c.rigging.actions].sort(), [...VERBS].sort(), `${name} can do every verb`);
		assert.deepEqual(c.rigging.clipNames, [], "and its file still says it has no clip of its own");

		const pose = (action: string, t: number, opts: { loop?: boolean; window?: number } = {}) =>
			bones(c, () => c.poseAt(c.resolveClipByName(action) ?? c.resolveAction(action), t, opts.loop ?? false, opts.window));
		const idle = bones(c, () => c.poseIdleAt(0));
		const arm = idle.leftUpperArm.y - idle.leftHand.y;
		assert.ok(idle.leftToes.z > idle.leftFoot.z, `${name}'s toes point at the camera`);
		assert.ok(idle.leftHand.x > 0 && idle.rightHand.x < 0, "its left is on the viewer's right");
		assert.ok(arm > 0.2 && Math.abs(idle.rightUpperArm.y - idle.rightHand.y - arm) < 0.02, `${name}'s arms hang (${arm.toFixed(2)} m)`);

		const up = pose("wave", 1.0);
		assert.ok(up.rightHand.y > up.rightUpperArm.y + 0.05, `${name} waves with a raised hand`);
		assert.ok(up.leftHand.y < up.leftUpperArm.y - 0.2, "and the other arm stays down");
		const swings = [1.0, 1.05, 1.1, 1.15, 1.2, 1.25, 1.3].map((t) => pose("wave", t).rightHand.x);
		assert.ok(Math.max(...swings) - Math.min(...swings) > 0.05, `${name}'s hand goes from side to side`);
		assert.ok(pose("wave", 2.4).rightHand.y < up.rightUpperArm.y - 0.2, "and comes down again");
		assert.ok(pose("wave", 1.19, { window: 1.2 }).rightHand.y < up.rightUpperArm.y - 0.2, "within a shorter window too");

		const hands = [10.0, 10.3, 10.6, 10.9].map((t) => pose("talk", t));
		for (const h of hands) assert.ok(h.leftHand.z > h.hips.z + 0.1 && h.rightHand.z > h.hips.z + 0.1, `${name} talks with the hands in front`);
		const heights = hands.map((h) => h.leftHand.y);
		assert.ok(Math.max(...heights) - Math.min(...heights) > 0.02, "and they still move after ten seconds");

		const seated = pose("sit", 5);
		for (const foot of ["leftFoot", "rightFoot"]) {
			assert.ok(seated[foot].distanceTo(idle[foot]) < 0.02, `${name} sits down over feet that stay where they were`);
		}
		c.dispose();
	}
});

test("steps reach the floor, a seat is at knee height, and nothing sinks into the ground", async () => {
	const c = await CharacterInstance.load("rose.vrm", withoutPictures("rose"), { facesFront: true });
	const pose = (action: string, t: number) => bones(c, () => c.poseAt(c.resolveAction(action), t, true));
	const idle = bones(c, () => c.poseIdleAt(0));
	const walk = Array.from({ length: 24 }, (_, i) => pose("walk", i / 24));
	for (const b of walk) {
		const lower = Math.min(b.leftFoot.y, b.rightFoot.y);
		assert.ok(Math.abs(lower - idle.leftFoot.y) < 0.03, `one foot is on the floor (${(lower - idle.leftFoot.y).toFixed(3)})`);
	}
	const reach = walk.map((b) => b.leftFoot.z);
	assert.ok(Math.max(...reach) - Math.min(...reach) > 0.4, "the legs swing");
	// The clip as long as two steps take at walking speed: a standing foot goes back as fast as the body goes on.
	const seconds = c.resolveAction("walk")!.duration;
	assert.ok(seconds > 0.7 && seconds < 1.2, `${seconds.toFixed(2)} s for two steps`);

	const seated = bones(c, () => c.poseAt(c.resolveAction("sit"), 5, false));
	assert.ok(Math.abs(seated.hips.y - seated.leftLowerLeg.y) < 0.12, "the hips come down to the knees");
	const risen = bones(c, () => c.poseAt(c.resolveAction("stand"), 5, false));
	assert.ok(Math.abs(risen.hips.y - idle.hips.y) < 0.02, "and stand gets up again");
	const lying = bones(c, () => c.poseAt(c.resolveAction("lie"), 5, false));
	assert.ok(lying.head.y < 0.4 && lying.hips.y > 0.05, "lying is on the floor, not in it");
});

test("a clip of the file's own wins, and a character saved before is drawn as it was", async () => {
	const own = withoutPictures("rose", (json) => {
		// An accessor with no data is all zeros: one key, at 0 s.
		const accessors = json.accessors as unknown[];
		accessors.push({ componentType: 5126, count: 1, type: "SCALAR", min: [0], max: [0] }, { componentType: 5126, count: 1, type: "VEC3" });
		const [input, output] = [accessors.length - 2, accessors.length - 1];
		const last = (json.nodes as unknown[]).length - 1;
		json.animations = [{ name: "mixamo.com|Waving", samplers: [{ input, output }], channels: [{ sampler: 0, target: { node: last, path: "translation" } }] }];
	});
	const c = await CharacterInstance.load("rose.vrm", own);
	assert.equal(c.resolveAction("wave")?.name, "mixamo.com|Waving");
	assert.equal(c.resolveClipByName("wave"), null, "the made one does not hide it");
	assert.deepEqual(c.rigging.clipNames, ["mixamo.com|Waving"]);
	const b = bones(c, () => c.poseIdleAt(0));
	assert.ok(b.leftToes.z < b.leftFoot.z, "turned as its file has it: it may have been turned round by hand");

	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 5 });
	const added = engine.createObjectClip({ trackId: "o", sceneId: scene.id, source: { kind: "avatar", url: "a.vrm" } });
	assert.equal(added.facesFront, true);
	assert.equal(engine.createObjectClip({ trackId: "o", sceneId: scene.id, source: { kind: "primitive", primitive: "box", color: "#fff" } }).facesFront, undefined);
	const { facesFront: _, ...saved } = added;
	engine.loadObjectClips([saved]);
	assert.equal(engine.getObjectClip(added.id)?.facesFront, undefined, "loading adds nothing to a saved one");
});

test("a character that faces the camera still does when its template is opened again", () => {
	const engine = new SceneEngine();
	const scene = engine.createSceneClip({ trackId: "t", duration: 5 });
	const added = engine.createObjectClip({ trackId: "o", sceneId: scene.id, source: { kind: "avatar", url: "a.vrm" } });
	const project: ProjectLike = { timeline: { tracks: [] } };
	writeExtensionsToProject(project, buildExtensionsFromEngines({ project, sceneEngine: engine }));
	const saved = readExtensionsFromProject(JSON.parse(JSON.stringify(project)) as ProjectLike);
	const reopened = new SceneEngine();
	reopened.loadObjectClips((saved?.object3dClips ?? []) as never);
	assert.equal(reopened.getObjectClip(added.id)?.facesFront, true);
});

test("the verbs that go on are the moves that go on", async () => {
	const c = await CharacterInstance.load("rose.vrm", withoutPictures("rose"));
	const made = (c as unknown as { made: Map<THREE.AnimationClip, { cycle: boolean }> }).made;
	assert.deepEqual([...made].filter(([, m]) => m.cycle).map(([clip]) => clip.name).sort(), [...CYCLE_ACTIONS].sort());
});

test("an AI app is told when a model cannot do a move, instead of an ok for nothing", async () => {
	const { sceneEngine } = await import("@actioneditor/core");
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { editorAddObject3d } = await import("../packages/actioneditor-editor/services/mcp-editor-ops/scene3d");
	const before = useProjectStore.getState().project;
	const act = async (clipId: string, args: Record<string, unknown>) => (await editorAddObject3d({ op: "action", clipId, ...args })) as { actions: Array<{ clipName: string; loop?: boolean }> };
	const add = (source: Parameters<typeof sceneEngine.createObjectClip>[0]["source"]) => sceneEngine.createObjectClip({ trackId: "o", sceneId: scene.id, source }).id;
	const scene = sceneEngine.createSceneClip({ trackId: "t", duration: 5 });
	try {
		await assert.rejects(act(add({ kind: "primitive", primitive: "box", color: "#fff" }), { action: "wave" }), /plain box: it has no limbs/);

		const chair = add({ kind: "avatar", url: "chair.glb" });
		sceneEngine.updateObjectClip(chair, { rigging: { visemes: [], actions: [], clipNames: [] } as never });
		await assert.rejects(act(chair, { action: "wave" }), /cannot do "wave": its file has no animation/);

		const rose = add({ kind: "avatar", url: "rose.vrm" });
		const c = await CharacterInstance.load("rose.vrm", withoutPictures("rose"));
		sceneEngine.updateObjectClip(rose, { rigging: c.rigging as never });
		await assert.rejects(act(rose, { action: "fly" }), /"fly" is not something this rig can do\. It has: .*wave/);
		await act(rose, { action: "talk", start: 0, duration: 2 });
		const { actions } = await act(rose, { action: "wave", start: 2, duration: 1 });
		assert.deepEqual(actions.map((a) => [a.clipName, a.loop]), [["talk", true], ["wave", false]], "talking goes on for its two seconds, a wave is waved once");
	} finally {
		sceneEngine.loadObjectClips([]);
		sceneEngine.loadSceneClips([]);
		useProjectStore.setState({ project: before });
	}
});
