/**
 * A talking presenter is framed by the head: all of it in the picture, and the shoulders under it.
 *
 * The camera went by a part of the body's height, and these bodies differ. The top fifth of David,
 * a gnome, was the hat alone; the Astronaut was a piece of the visor, Chad's mouth stood on the lower
 * edge and Robert's eyes above the upper one. These load the real files and ask the camera itself.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as THREE from "three";
import { AvatarLayerRenderer } from "../packages/actioneditor-editor/editor/preview/avatar-layer-renderer";
import { CharacterInstance } from "../packages/actioneditor-editor/editor/preview/character-instance";
import { CHARACTERS, withoutPictures } from "./helpers/character-file";

type Vrm = import("@pixiv/three-vrm").VRM;

/** The renderer needs a graphics card. Where it puts its camera does not. */
function camera(root: THREE.Object3D, vrm?: Vrm, framing: "head" | "height" = "head"): THREE.PerspectiveCamera {
	const at = new THREE.PerspectiveCamera(28, 1, 0.1, 100);
	AvatarLayerRenderer.prototype["_autoFrameCamera"].call({ camera: at, vrm } as never, root, framing);
	at.updateMatrixWorld();
	return at;
}

/** The part of the picture that the head fills with all that is fixed to it, the hat too. 1 is the upper and the right edge, -1 the lower and the left one. */
function headInPicture(character: CharacterInstance, vrm: Vrm, eye: THREE.Camera): THREE.Box2 {
	character.poseIdleAt(0);
	character.update(0, 0);
	character.root.updateWorldMatrix(true, true);
	const ofHead = new Set<THREE.Object3D>();
	vrm.humanoid.getRawBoneNode("head")!.traverse((bone) => ofHead.add(bone));
	const picture = new THREE.Box2();
	const point = new THREE.Vector3();
	character.root.traverse((node) => {
		const mesh = node as THREE.SkinnedMesh;
		if (!mesh.isSkinnedMesh) return;
		const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
		for (let i = 0; i < position.count; i++) {
			const share = [0, 1, 2, 3].reduce((sum, k) => sum + (ofHead.has(mesh.skeleton.bones[skinIndex.getComponent(i, k)]) ? skinWeight.getComponent(i, k) : 0), 0);
			if (share < 0.5) continue;
			mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld).project(eye);
			picture.expandByPoint(new THREE.Vector2(point.x, point.y));
		}
	});
	return picture;
}

const inPicture = (eye: THREE.Camera, node: THREE.Object3D) => node.getWorldPosition(new THREE.Vector3()).project(eye);

test("every ready-made character shows the whole head and the shoulders", async () => {
	for (const name of CHARACTERS) {
		const character = await CharacterInstance.load(`${name}.vrm`, withoutPictures(name), { facesFront: true });
		const { vrm } = character as unknown as { vrm: Vrm };
		const eye = camera(character.root, vrm);
		const head = headInPicture(character, vrm, eye);
		const seen = `${name}'s head is from ${head.min.y.toFixed(2)} to ${head.max.y.toFixed(2)}, ${head.min.x.toFixed(2)} to ${head.max.x.toFixed(2)} across`;
		assert.ok(head.max.y < 0.95 && head.min.x > -0.95 && head.max.x < 0.95, `${seen}: nothing of it is cut off`);
		assert.ok(head.max.y > 0.6 && head.max.y - head.min.y > 0.9, `${seen}: and it is large in the picture`);
		for (const side of ["leftUpperArm", "rightUpperArm"] as const) {
			const { y } = inPicture(eye, vrm.humanoid.getRawBoneNode(side)!);
			assert.ok(y > -0.95 && y < head.max.y, `${name}'s ${side} is in it, at ${y.toFixed(2)}`);
		}
		character.dispose();
	}
});

/** A person of 1.8 m as boxes. `bones` are what the file calls its neck and its head. */
function person(bones: { neck?: string; head?: string }): THREE.Object3D {
	const root = new THREE.Group();
	const body = new THREE.Mesh(new THREE.BoxGeometry(0.5, 1.8, 0.3));
	body.position.y = 0.9;
	root.add(body);
	for (const [name, y] of [[bones.neck, 1.5], [bones.head, 1.56]] as const) {
		if (!name) continue;
		const bone = new THREE.Object3D();
		bone.name = name;
		bone.position.y = y;
		root.add(bone);
	}
	return root;
}

test("a model that is no VRM is framed by its bones, and by its height when it has none", () => {
	const top = (eye: THREE.Camera) => new THREE.Vector3(0, 1.8, 0).project(eye).y;
	// As Mixamo's names arrive from the loader, which drops the colon, and as Ready Player Me writes them.
	for (const bones of [{ neck: "mixamorigNeck", head: "mixamorigHead" }, { neck: "Neck", head: "Head" }, { head: "Head" }]) {
		const model = person(bones);
		const eye = camera(model);
		const neck = inPicture(eye, model.children.find((node) => node.name === (bones.neck ?? bones.head))!).y;
		assert.ok(top(eye) > 0.6 && top(eye) < 0.95, `${JSON.stringify(bones)}: the crown is in the picture (${top(eye).toFixed(2)})`);
		assert.ok(neck > -0.8 && neck < -0.3, `and there is room for the shoulders under the neck (${neck.toFixed(2)})`);
	}
	const boneless = person({});
	assert.deepEqual(camera(boneless).position, camera(boneless, undefined, "height").position, "no skeleton: as before");
});

test("a clip baked by the height keeps that picture, which is what its video shows", async () => {
	const character = await CharacterInstance.load("david.vrm", withoutPictures("david"), { facesFront: true });
	const { vrm } = character as unknown as { vrm: Vrm };
	const { min, max } = new THREE.Box3().setFromObject(character.root);
	const eye = camera(character.root, vrm, "height");
	assert.ok(Math.abs(eye.position.y - (min.y + (max.y - min.y) * 0.87)) < 1e-6, "the camera stands where it stood");
	assert.ok(headInPicture(character, vrm, eye).min.y < -3, "and the face is still under the picture");
	character.dispose();
});
