/**
 * One render at a time on the editor's video engine (packages/actioneditor-core/src/video/render-turns.ts).
 *
 * VideoEngine.renderFrame paints into one composite canvas per size and awaits between layers, so two
 * renders that overlap paint into the same canvas. The editor's playback controller re-renders the playhead
 * on every project change, so a frame asked for right after a Lottie was added came back with the Lottie
 * twice, and an export with the agent's frame tool rendering beside it had the other render's layers in
 * some frames. These run the real engine on a recording canvas: each draw of a Lottie frame records which
 * time it was asked for, and a snapshot returns what the canvas holds since its last full clear.
 *
 * Run: npx tsx test/render-turns.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// biome-ignore lint/suspicious/noExplicitAny: canvas and engine fakes
type Any = any;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

class RecordingCanvas {
	ops: string[] = [];
	constructor(
		public width: number,
		public height: number,
	) {}
	getContext() {
		const canvas = this;
		const state: Record<string | symbol, unknown> = { canvas };
		return new Proxy(state, {
			get(target, key) {
				if (key in target) return target[key];
				if (key === "fillRect" || key === "clearRect")
					return (x: number, y: number, w: number, h: number) => {
						if (x <= 0 && y <= 0 && w >= canvas.width && h >= canvas.height) canvas.ops = [];
					};
				if (key === "drawImage") return (image: Any) => (image?.tag ? canvas.ops.push(image.tag) : undefined);
				if (key === "getImageData")
					return (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h });
				if (key === "measureText") return () => ({ width: 0 });
				if (key === "createLinearGradient" || key === "createRadialGradient") return () => ({ addColorStop() {} });
				return () => {};
			},
			set(target, key, value) {
				target[key] = value;
				return true;
			},
		});
	}
}
(globalThis as Any).OffscreenCanvas = RecordingCanvas;
(globalThis as Any).createImageBitmap = async (source: RecordingCanvas) => ({ ops: [...source.ops], close() {} });

const coreModule = await import("@actioneditor/core");
const core = () => coreModule;
const renderTurnsModule = await import("../packages/actioneditor-core/src/video/render-turns");
const turns = () => renderTurnsModule;

const LOTTIE_ID = "render-turns-lottie";
const project = {
	id: "p",
	name: "p",
	settings: { width: 64, height: 64, frameRate: 30 },
	timeline: {
		tracks: [{ id: "g", type: "graphics", name: "Graphics", clips: [], hidden: false, locked: false, muted: false, solo: false }],
		duration: 5,
		subtitles: [],
		markers: [],
	},
	mediaLibrary: { items: [] },
} as Any;

/** A ready engine whose Lottie frames wait for `gates.get(time)` and record the time they were drawn for. */
function engineWithGates() {
	const engine = new (core().VideoEngine)() as Any;
	engine.initialized = true;
	engine.mediabunny = {};
	const gates = new Map<number, Promise<void>>();
	engine.setLottieFrameProvider(async (_clip: Any, time: number) => {
		await gates.get(time);
		return { tag: `lottie@${time}`, width: 32, height: 32 };
	});
	const gate = (time: number) => {
		let open!: () => void;
		gates.set(
			time,
			new Promise<void>((resolve) => {
				open = resolve;
			}),
		);
		return () => open();
	};
	return { engine, gate };
}

async function withLottie(run: () => Promise<void>) {
	core().graphicsEngine.addLottieClip({
		id: LOTTIE_ID,
		trackId: "g",
		startTime: 0,
		duration: 5,
		loop: true,
		playbackRate: 1,
		transform: { position: { x: 0.5, y: 0.5 }, scale: { x: 0.5, y: 0.5 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
	} as Any);
	try {
		await run();
	} finally {
		core().graphicsEngine.deleteLottieClip(LOTTIE_ID);
	}
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("on its own the engine paints a render that starts later into the frame of one still drawing (the cause)", async () => {
	await withLottie(async () => {
		const { engine, gate } = engineWithGates();
		const open = gate(1);
		const first = engine.renderFrame(project, 1, 64, 64);
		await pause(10);
		const second = engine.renderFrame(project, 0.5, 64, 64);
		setTimeout(open, 30);
		const [a, b] = await Promise.all([first, second]);
		assert.deepEqual(a.image.ops, ["lottie@0.5", "lottie@1"], "the t=1 frame holds the t=0.5 Lottie as well");
		assert.deepEqual(b.image.ops, ["lottie@0.5"]);
	});
});

test("with turns, two overlapping renders of the same size each hold only their own layers", async () => {
	await withLottie(async () => {
		const { engine, gate } = engineWithGates();
		turns().serializeRenders(engine);
		const open = gate(1);
		const order: string[] = [];
		const first = engine.renderFrame(project, 1, 64, 64).then((r: Any) => {
			order.push("t=1");
			return r;
		});
		await pause(10);
		const second = engine.renderFrame(project, 0.5, 64, 64).then((r: Any) => {
			order.push("t=0.5");
			return r;
		});
		setTimeout(open, 30);
		const [a, b] = await Promise.all([first, second]);
		assert.deepEqual(a.image.ops, ["lottie@1"]);
		assert.deepEqual(b.image.ops, ["lottie@0.5"]);
		assert.deepEqual(order, ["t=1", "t=0.5"], "the second waits for the first");
	});
});

test("a render that outlasts its turn does not hold the next one up and cannot paint into it", async () => {
	await withLottie(async () => {
		const { engine, gate } = engineWithGates();
		turns().serializeRenders(engine, 40);
		const open = gate(1);
		const order: string[] = [];
		const late = engine.renderFrame(project, 1, 64, 64).then((r: Any) => {
			order.push("late");
			return r;
		});
		await pause(10);
		const next = engine.renderFrame(project, 0.5, 64, 64).then((r: Any) => {
			order.push("next");
			return r;
		});
		const b = await next;
		assert.deepEqual(b.image.ops, ["lottie@0.5"]);
		// One more while the late render still holds its canvas: it takes turns with `next`, not with the late one.
		const after = await engine.renderFrame(project, 2, 64, 64);
		assert.deepEqual(after.image.ops, ["lottie@2"]);
		open();
		const a = await late;
		assert.deepEqual(a.image.ops, ["lottie@1"], "the late render drew on the canvas it already held");
		assert.deepEqual(order, ["next", "late"]);
	});
});

test("a render that fails passes the turn on", async () => {
	await withLottie(async () => {
		const { engine } = engineWithGates();
		turns().serializeRenders(engine);
		await assert.rejects(engine.renderFrame({ ...project, timeline: null }, 0, 64, 64));
		const ok = await engine.renderFrame(project, 0.5, 64, 64);
		assert.deepEqual(ok.image.ops, ["lottie@0.5"]);
	});
});

test("installing twice keeps one queue", () => {
	const { engine } = engineWithGates();
	turns().serializeRenders(engine);
	const once = engine.renderFrame;
	turns().serializeRenders(engine);
	assert.equal(engine.renderFrame, once);
});

test("the editor's engine takes turns from the moment it is initialized", () => {
	const store = readFileSync(path.join(ROOT, "packages/actioneditor-editor/stores/engine-store.ts"), "utf8");
	const init = store.indexOf("await videoEngine.initialize();");
	const install = store.indexOf("serializeRenders(videoEngine);");
	assert.ok(init > 0 && install > init, "engine-store installs the turns right after initializing the engine");
	assert.ok(store.indexOf("registerCanvasFrameProviders(videoEngine);") > install);
});
