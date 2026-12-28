import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { cameraMoveFromPrompt } from "../packages/actioneditor-editor/services/browser-i2v/camera-move";
import {
	CAMERA_MAX_ZOOM,
	type CameraWindow,
	cameraMoveWindows,
	clipFrame,
	motionDeltas,
	warpLatentNchw,
} from "../packages/actioneditor-editor/services/browser-i2v/pipeline/motion-warp";

const deltas = motionDeltas(5, 10, 20);
assert.equal(deltas.length, 5);
assert.equal(deltas[0].dx, 0);
assert.equal(deltas[4].dx, 10);
assert.equal(deltas[4].dy, 20);

const latent = new Float32Array(4 * 2 * 2);
latent[0] = 1;
const warped = warpLatentNchw(latent, 4, 2, 2, 1, 0);
assert.equal(warped[1], 1); // translated into x=1

// A prompt that only moves the camera, and which move (services/browser-i2v/camera-move.ts).
const move = (prompt: string | null | undefined) => {
	const m = cameraMoveFromPrompt(prompt);
	return m ? { x: m.x, y: m.y, zoom: m.zoom, speed: m.speed } : null;
};
// The proof's two camera-only prompts.
assert.deepEqual(move("slow camera pan to the right"), { x: 1, y: 0, zoom: 0, speed: "slow" });
assert.deepEqual(move("zoom in slowly"), { x: 0, y: 0, zoom: 1, speed: "slow" });
assert.equal(cameraMoveFromPrompt("slow camera pan to the right")?.label, "slow pan right");
// Each move, its directions, and the speed words.
assert.deepEqual(move("pan left"), { x: -1, y: 0, zoom: 0, speed: "normal" });
assert.deepEqual(move("The camera slowly pans to the left."), { x: -1, y: 0, zoom: 0, speed: "slow" });
assert.deepEqual(move("Camera pans right"), { x: 1, y: 0, zoom: 0, speed: "normal" });
assert.deepEqual(move("PAN RIGHT!!!"), { x: 1, y: 0, zoom: 0, speed: "normal" });
assert.deepEqual(move("slow pan"), { x: 1, y: 0, zoom: 0, speed: "slow" }, "a pan with no direction goes right");
assert.deepEqual(move("pan from left to right"), { x: 1, y: 0, zoom: 0, speed: "normal" });
assert.deepEqual(move("pan left to right"), { x: 1, y: 0, zoom: 0, speed: "normal" });
assert.deepEqual(move("slow pan right to left"), { x: -1, y: 0, zoom: 0, speed: "slow" });
assert.deepEqual(move("pan from the right"), { x: -1, y: 0, zoom: 0, speed: "normal" });
assert.deepEqual(move("tilt up"), { x: 0, y: 1, zoom: 0, speed: "normal" });
assert.deepEqual(move("gentle tilt down"), { x: 0, y: -1, zoom: 0, speed: "slow" });
assert.deepEqual(move("tilt from bottom to top"), { x: 0, y: 1, zoom: 0, speed: "normal" });
assert.deepEqual(move("zoom out"), { x: 0, y: 0, zoom: -1, speed: "normal" });
assert.deepEqual(move("slow push-in"), { x: 0, y: 0, zoom: 1, speed: "slow" });
assert.deepEqual(move("push in"), { x: 0, y: 0, zoom: 1, speed: "normal" });
assert.deepEqual(move("pull back"), { x: 0, y: 0, zoom: -1, speed: "normal" });
assert.deepEqual(move("smooth pull out"), { x: 0, y: 0, zoom: -1, speed: "normal" });
assert.deepEqual(move("the camera pulls away"), { x: 0, y: 0, zoom: -1, speed: "normal" });
assert.deepEqual(move("dolly in"), { x: 0, y: 0, zoom: 1, speed: "normal" });
assert.deepEqual(move("dolly back"), { x: 0, y: 0, zoom: -1, speed: "normal" });
assert.deepEqual(move("truck left"), { x: -1, y: 0, zoom: 0, speed: "normal" });
assert.deepEqual(move("the camera moves to the right"), { x: 1, y: 0, zoom: 0, speed: "normal" });
assert.deepEqual(move("slow drift to the left"), { x: -1, y: 0, zoom: 0, speed: "slow" });
assert.deepEqual(move("whip pan left"), { x: -1, y: 0, zoom: 0, speed: "fast" });
assert.deepEqual(move("quick zoom in"), { x: 0, y: 0, zoom: 1, speed: "fast" });
assert.deepEqual(move("zoom in a little"), { x: 0, y: 0, zoom: 1, speed: "slow" });
assert.deepEqual(move("Ken Burns"), { x: 1, y: 0, zoom: 1, speed: "slow" }, "Ken Burns: a slow zoom in drifting right");
assert.deepEqual(move("ken burns effect to the left"), { x: -1, y: 0, zoom: 1, speed: "slow" });
// Two moves at once, on different axes.
assert.deepEqual(move("slow pan right and zoom in"), { x: 1, y: 0, zoom: 1, speed: "slow" });
assert.deepEqual(move("tilt up while panning left"), { x: -1, y: 1, zoom: 0, speed: "normal" });
assert.equal(cameraMoveFromPrompt("slow pan right and zoom in")?.label, "slow pan right + zoom in");
// The scene itself changes, or the prompt names something to frame: today's path (null).
for (const prompt of [
	"the bicycle rolls away down the street",
	"the cyclist rides away",
	"waves crashing",
	"pan right as the sun sets",
	"slow pan right, the bicycle rolls away",
	"zoom in on the bicycle",
	"pan across the street",
	"pan right then tilt up",
	"static camera",
	"camera shake",
	"orbit around the bicycle",
	"slow push in, clouds drifting",
]) {
	assert.equal(cameraMoveFromPrompt(prompt), null, prompt);
}
// Contradictions and moves that need a direction they were not given.
for (const prompt of ["pan left and right", "zoom in and out", "slow fast pan", "tilt", "truck", "a truck", "dolly", "dolly zoom", "drift", "moves left", "zoom left", "pan in", "right", "pan from"]) {
	assert.equal(cameraMoveFromPrompt(prompt), null, prompt);
}
// Empty, other languages and odd phrasing fall through too.
for (const prompt of [
	"",
	"   ",
	null,
	undefined,
	"camera",
	"slow",
	"panorámica lenta a la derecha",
	"zoom avant lent",
	"Kamera schwenkt nach rechts",
	"zoom lento",
	"カメラが右にパンする",
	"pan→right",
	"pan right 2x",
	"pan right 🎥",
	"the camera's pan",
]) {
	assert.equal(cameraMoveFromPrompt(prompt), null, String(prompt));
}

// The geometric path draws the move: one window of the still per frame (pipeline/motion-warp.ts).
const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} vs ${b}`);
const inside = (ws: CameraWindow[], width: number, height: number, what: string, shape = width / height) => {
	for (const w of ws) {
		assert.ok(w.sx >= -1e-6 && w.sy >= -1e-6 && w.sx + w.sw <= width + 1e-6 && w.sy + w.sh <= height + 1e-6, `${what}: no frame shows an edge`);
		near(w.sw / w.sh, shape, `${what}: the clip's shape`);
	}
};
// A clip is drawn in the shape it is asked for, else in its still's own, never squeezed into a square.
assert.deepEqual(clipFrame({ width: 1024, height: 1024 }, 1920 / 1080), { width: 854, height: 480 }, "a wide canvas");
assert.deepEqual(clipFrame({ width: 1024, height: 1024 }, 1080 / 1920), { width: 480, height: 854 }, "a tall canvas");
assert.deepEqual(clipFrame({ width: 1920, height: 1080 }), { width: 854, height: 480 }, "the still's own");
assert.deepEqual(clipFrame({ width: 1920, height: 1080 }, 1), { width: 640, height: 640 }, "a square asked for");
assert.deepEqual(clipFrame({ width: 0, height: 0 }), { width: 640, height: 640 }, "nothing to go by");
for (const shape of [0.01, 1 / 4, 9 / 21, 4 / 5, 1.91, 21 / 9, 4, 1000, Number.NaN]) {
	const { width, height } = clipFrame({ width: 800, height: 600 }, shape);
	assert.ok(width % 2 === 0 && height % 2 === 0, `even sides: ${shape}`);
	assert.ok(Math.abs((width * height) / (854 * 480) - 1) < 0.02, `as many pixels as any other: ${shape}`);
}
const steps = (ws: CameraWindow[], key: keyof CameraWindow) => ws.slice(1).map((w, k) => w[key] - ws[k][key]);
// "slow camera pan to the right", 8 frames at 8 fps: one second at 5% of the frame per second.
const pan = cameraMoveWindows({ x: 1, y: 0, zoom: 0, speed: "slow" }, { frames: 8, fps: 8, width: 512, height: 512 });
assert.equal(pan.length, 8);
inside(pan, 512, 512, "pan");
near(pan[7].sx - pan[0].sx, 0.05 * 512, "the view travels 5% of the frame");
for (const d of steps(pan, "sx")) near(d, (0.05 * 512) / 7, "equal steps, rightward (the picture slides left)");
for (const w of pan) near(w.sy, pan[0].sy, "a pan does not drift vertically");
near(pan[0].sw, 512 - 0.05 * 512, "zoomed in just enough to travel");
// Tilt up: the window rises (smaller y).
const tilt = cameraMoveWindows({ x: 0, y: 1, zoom: 0, speed: "normal" }, { frames: 12, fps: 12, width: 512, height: 512 });
inside(tilt, 512, 512, "tilt");
assert.ok(tilt[11].sy < tilt[0].sy);
near(tilt[0].sy - tilt[11].sy, 0.1 * 512, "normal speed: 10% of the frame in a second");
// "zoom in slowly", 24 frames at 12 fps: from the whole still to 1.06^2, the same ratio every frame, centred.
const zin = cameraMoveWindows({ x: 0, y: 0, zoom: 1, speed: "slow" }, { frames: 24, fps: 12, width: 512, height: 512 });
inside(zin, 512, 512, "zoom in");
near(zin[0].sw, 512, "starts on the whole still");
near(512 / zin[23].sw, 1.06 ** 2, "ends 1.06^2 in");
const ratios = zin.slice(1).map((w, k) => zin[k].sw / w.sw);
for (const r of ratios) near(r, ratios[0], "an equal zoom ratio per frame");
for (const w of zin) near(w.sx + w.sw / 2, 256, "centred");
// Zoom out mirrors it: ends on the whole still.
const zout = cameraMoveWindows({ x: 0, y: 0, zoom: -1, speed: "slow" }, { frames: 24, fps: 12, width: 512, height: 512 });
near(zout[23].sw, 512, "ends on the whole still");
near(zout[0].sw, zin[23].sw, "starts where zoom in ends");
// A still wider than its clip pans across its own spare width without zooming in; one of the clip's shape has none, so it does.
const wide = cameraMoveWindows({ x: -1, y: 0, zoom: 0, speed: "normal" }, { frames: 12, fps: 12, width: 1024, height: 512, shape: 1 });
inside(wide, 1024, 512, "landscape pan", 1);
near(wide[0].sw, 512, "the full height");
assert.ok(wide[11].sx < wide[0].sx, "pan left: the window moves left");
inside(cameraMoveWindows({ x: 1, y: 1, zoom: 1, speed: "fast" }, { frames: 48, fps: 6, width: 512, height: 900 }), 512, 900, "every move at once");
// A wide clip from a square still: the full width, the middle of the height, and a tilt down the rest of it.
const strip = cameraMoveWindows({ x: 0, y: -1, zoom: 0, speed: "normal" }, { frames: 12, fps: 12, width: 1600, height: 1600, shape: 16 / 9 });
inside(strip, 1600, 1600, "a wide clip from a square still", 16 / 9);
near(strip[0].sw, 1600, "the full width");
near(strip[0].sh, 900, "a 16:9 strip of it");
near(strip[11].sy - strip[0].sy, 0.1 * 900, "travels 10% of the frame's own height");
// A long clip is capped: 30% of the frame for a pan, 1.5x for a zoom.
const long = cameraMoveWindows({ x: 1, y: 0, zoom: 1, speed: "fast" }, { frames: 48, fps: 6, width: 512, height: 512 });
inside(long, 512, 512, "long");
near(long[47].sx + long[47].sw / 2 - (long[0].sx + long[0].sw / 2), 0.3 * 512, "travel capped");
near(long[0].sw / long[47].sw, CAMERA_MAX_ZOOM, "zoom capped");

// The route sits in generateI2V, which the panel, AI Scene hops and editor_animate_image all call.
// Since SD-Turbo left (2026-11-21) both of its answers are drawn in the tab with no model:
// the camera move the prompt names, or the drift warp.
const client = readFileSync(new URL("../packages/actioneditor-editor/services/browser-i2v/client.ts", import.meta.url), "utf8");
const entry = client.slice(client.indexOf("export function generateI2V("));
assert.match(entry, /const move = cameraMoveFromPrompt\(params\.motionPrompt\);/);
assert.match(entry, /move \? generateCameraMove\(params, move, onProgress\) : generateDrift\(params, onProgress\)/, "a camera move when the prompt names one, the drift otherwise");
assert.match(entry, /const run = generateChain\.then\(job, job\);/, "one at a time, and a failed run does not block the next");
assert.doesNotMatch(
	client,
	/acquireBrowserAi|runOnGpuTrack|phoneRefusedMessage|new Worker|getWorker|resolveI2VBase|navigator\.gpu|consent/i,
	"no model, worker, mirror probe, WebGPU check, consent or GPU queue",
);
const drawn = client.slice(client.indexOf("async function generateCameraMove("), client.indexOf("type I2VResult ="));
assert.match(drawn, /generateCameraMoveFrames\(params\.image, move, \{ frames, fps, shape: params\.shape \}\)/);
assert.doesNotMatch(client, /\b512\b/, "no fixed square");
// Who says the shape: a scene the canvas, editor_animate_image the call (else its still), the panel its still.
const source = (p: string) => readFileSync(new URL(`../packages/actioneditor-editor/${p}`, import.meta.url), "utf8");
assert.match(source("services/ai-scene-local-jobs.ts"), /shape: canvas\.width \/ canvas\.height,/);
assert.match(source("services/mcp-editor-ops/image-generation.ts"), /const shape = askedClipShape\(\{ width: num\(args\.width, 0\), height: num\(args\.height, 0\), ratio: str\(args\.ratio\), orientation: str\(args\.orientation\) \}\) \|\| undefined;/);
assert.match(drawn, /mode: "geometric", cameraMove: move\.label/);
const drift = client.slice(client.indexOf("async function generateDrift("), client.indexOf("let generateChain"));
assert.match(drift, /generateMotionFrames\(params\.image, \{/);
assert.match(drift, /return \{ ok: true, blob, mode: "geometric" \};/);
assert.equal((client.match(/mode: "[a-z]+"/g) ?? []).filter((m) => m !== 'mode: "geometric"').length, 0, "geometric is the only mode");
assert.match(client, /\| \{ ok: true; blob: Blob; mode: "geometric"; cameraMove\?: string \}/);
for (const gone of ["i2v.worker.ts", "pipeline/t2v-zero.ts", "pipeline/diffusion.ts"]) {
	assert.equal(existsSync(new URL(`../packages/actioneditor-editor/services/browser-i2v/${gone}`, import.meta.url)), false, `${gone} was removed with SD-Turbo`);
}

console.log("browser-i2v-motion-warp.test.ts: ok");
