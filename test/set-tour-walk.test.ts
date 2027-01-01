/**
 * The walk of a published room tour. The expected directions come from three.js
 * itself (where a camera turned the way the tour turns it looks), not from the
 * formulas under test: forward once went backwards for every visitor.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as THREE from "three";
import { lookWithFinger, lookWithMouse, MAX_PITCH, walkerCamera, walkStep } from "../lib/sets/tour-walk";

const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} is not ${b}`);

for (const yaw of [0, 0.7, Math.PI / 2, 2.5, Math.PI, -1.9]) {
	const camera = new THREE.PerspectiveCamera();
	camera.rotation.order = "YXZ";
	camera.rotation.y = yaw;
	camera.updateMatrixWorld();
	const ahead = camera.getWorldDirection(new THREE.Vector3());
	const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);

	const forward = walkStep(yaw, 1, 0);
	near(forward.x, ahead.x, `forward x at ${yaw}`);
	near(forward.z, ahead.z, `forward z at ${yaw}`);
	const back = walkStep(yaw, -1, 0);
	near(back.x, -ahead.x, `back x at ${yaw}`);
	near(back.z, -ahead.z, `back z at ${yaw}`);
	const strafe = walkStep(yaw, 0, 1);
	near(strafe.x, right.x, `right x at ${yaw}`);
	near(strafe.z, right.z, `right z at ${yaw}`);

	// Behind a walking figure the picture has to agree with the keys as well.
	const at = walkerCamera({ x: 3, z: 4 }, yaw);
	const follow = new THREE.PerspectiveCamera();
	follow.position.set(at.x, 0, at.z);
	follow.lookAt(3, 0, 4);
	follow.updateMatrixWorld();
	const seen = follow.getWorldDirection(new THREE.Vector3());
	near(seen.x, forward.x, `figure seen from behind, x at ${yaw}`);
	near(seen.z, forward.z, `figure seen from behind, z at ${yaw}`);
}

const start = { yaw: 0, pitch: 0 };
assert.ok(walkStep(lookWithMouse(start, 100, 0).yaw, 1, 0).x > 0, "the mouse to the right looks right");
assert.ok(walkStep(lookWithFinger(start, 100, 0).yaw, 1, 0).x < 0, "a drag to the right brings in the left");
assert.ok(lookWithMouse(start, 0, -100).pitch > 0, "the mouse up looks up");
assert.ok(lookWithFinger(start, 0, 100).pitch > 0, "a drag down brings in what is above");
assert.equal(lookWithFinger(start, 0, 1e6).pitch, MAX_PITCH);
assert.equal(lookWithFinger(start, 0, -1e6).pitch, -MAX_PITCH);

const client = readFileSync(new URL("../app/(shared)/set/[setId]/set-tour-client.tsx", import.meta.url), "utf8");
assert.match(client, /walkStep\(look\.yaw/);
assert.match(client, /walkerCamera\(pos, look\.yaw\)/);
assert.match(client, /lookWithFinger\(/);
console.log("set-tour-walk: ok");
