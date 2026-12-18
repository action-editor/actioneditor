/**
 * `perspective` was accepted by the inspector, stored on the clip, and then
 * ignored: the only code reading it moved an *orthographic* camera, which
 * changes nothing. A parameter that silently does nothing is worse than one that
 * is rejected, because the caller has no way to find out.
 *
 * These tests pin what it now means — and, just as importantly, that the preview
 * and the export get it from the same place, since a perspective that only the
 * render honours is how an editor starts lying about its own output.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Transform } from "../packages/actioneditor-core/src/types/timeline";
import {
	fold3DTransform,
	perspectiveMagnification,
} from "../packages/actioneditor-core/src/video/perspective-3d";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const base = (over: Partial<Transform> = {}): Transform => ({
	position: { x: 0, y: 0 },
	scale: { x: 1, y: 1 },
	rotation: 0,
	anchor: { x: 0.5, y: 0.5 },
	opacity: 1,
	...over,
});

const HD = { width: 1920, height: 1080 };

test("perspective on an unrotated layer does nothing, as in CSS", () => {
	const t = base({ perspective: 400 });
	assert.deepEqual(fold3DTransform(t, HD), t, "no rotation, nothing to project");
});

test("a rotated layer is foreshortened even with no perspective", () => {
	// Both paths draw flat, so a 60° turn about Y shows half the width.
	const flat = fold3DTransform(
		base({ rotate3d: { x: 0, y: 60, z: 0 } }),
		HD,
	);
	assert.ok(Math.abs(flat.scale.x - 0.5) < 1e-9, "cos 60° = 0.5");
	assert.equal(flat.scale.y, 1, "height is untouched by a Y rotation");
});

test("rotateZ is in-plane, so it adds to the 2D rotation", () => {
	const flat = fold3DTransform(
		base({ rotation: 10, rotate3d: { x: 0, y: 0, z: 25 } }),
		HD,
	);
	assert.equal(flat.rotation, 35);
	assert.equal(flat.scale.x, 1, "and does not foreshorten anything");
});

test("a nearer camera magnifies a rotated layer; a distant one does not", () => {
	const rotated = base({ rotate3d: { x: 0, y: 45, z: 0 } });
	const ortho = fold3DTransform(rotated, HD).scale.x;
	const distant = fold3DTransform({ ...rotated, perspective: 12000 }, HD)
		.scale.x;
	const near = fold3DTransform({ ...rotated, perspective: 2000 }, HD).scale.x;

	assert.ok(near > distant, "closer camera, more magnification");
	assert.ok(distant > ortho, "any finite camera magnifies more than none");
	assert.ok(
		distant / ortho < 1.02,
		"a camera far away is indistinguishable from orthographic",
	);
});

test("magnification is bounded, so bad input cannot blow a layer up", () => {
	// A layer wider than the camera distance projects through the camera plane,
	// where the formula diverges. Real values are nowhere near this.
	assert.ok(perspectiveMagnification(50, 5000) <= 4);
	assert.equal(perspectiveMagnification(0, 500), 1, "no camera, no projection");
	assert.equal(perspectiveMagnification(400, 0), 1, "no depth, no projection");
});

test("layer size decides how much perspective bites", () => {
	// The same rotation on a 4K plate brings its near edge much further forward
	// than on a thumbnail, which is why the fold has to be told the layer's size.
	const rotated = base({ rotate3d: { x: 0, y: 45, z: 0 }, perspective: 2000 });
	const big = fold3DTransform(rotated, { width: 3840, height: 2160 }).scale.x;
	const small = fold3DTransform(rotated, { width: 320, height: 180 }).scale.x;
	assert.ok(big > small);
});

test("preview and export fold with the same helper", () => {
	// Two implementations of this is how an export ends up not matching the frame
	// the user approved.
	assert.match(
		read("packages/actioneditor-core/src/video/video-engine.ts"),
		/fold3DTransform\(t, layer\)/,
		"the export path delegates rather than keeping its own cosines",
	);
	assert.match(
		read("packages/actioneditor-editor/editor/preview/canvas-renderers.ts"),
		/fold3DTransform\(/,
		"and the preview's media path folds too, so a 3D-rotated plate is visible while editing",
	);

	const three = read("packages/actioneditor-editor/editor/preview/threejs-layer-renderer.ts");
	assert.match(three, /perspectiveScale\(/, "the graphics layer scales by depth");
	assert.ok(
		!/camera\.position\.z = transform\.perspective/.test(three),
		"and no longer moves an orthographic camera, which did nothing at all",
	);
});
