/**
 * A cross-clip transition can be described as JSON (a `TransitionSpec`,
 * packages/actioneditor-core/src/video/declarative-transition.ts) and compiled
 * by the host into the `render` the transition registry takes.
 *
 * Past the built-ins a spec has diagonal clips for all four corners, a soft
 * (feathered) clip edge drawn with a gradient mask on a scratch canvas, and
 * settings (`params`) whose stored values are checked on every frame.
 *
 * Three things have to hold. A spec can say what the built-ins say: for each
 * built-in written as a spec, every call the engine makes on its 2D context
 * is the built-in's, in order, across a sweep of progress (calls and not
 * pixels, for the reason given in transition-registry.cases.ts). The parser
 * refuses anything it does not know, with a sentence that names the field.
 * And the compiled render keeps nothing between frames.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	parseTransitionSpec,
	registerTransitionSpec,
	type TransitionSpec,
	type TransitionSpecTrack,
} from "../packages/actioneditor-core/src/video/declarative-transition";
import { createTransitionEngine } from "../packages/actioneditor-core/src/video/transition-engine";
import {
	getTransition,
	listTransitions,
	onTransitionsChanged,
	registerTransition,
	unregisterTransition,
} from "../packages/actioneditor-core/src/video/transition-registry";
import * as core from "../packages/actioneditor-core/src/video";
import {
	type DrawLog,
	FROM,
	installFakeCanvas,
	TO,
} from "./transition-registry.cases";

const ID = "plugin-acme-pack/spec";

/** What the engine draws for one frame, as plain JSON (so -0 and 0 are one value, as they are on a canvas). */
async function draw(
	type: string,
	params: Record<string, unknown>,
	progress: number,
): Promise<DrawLog> {
	const { log, restore } = installFakeCanvas();
	try {
		const engine = createTransitionEngine(64, 36);
		await engine.renderTransition(
			FROM as never,
			TO as never,
			{
				id: "t",
				clipAId: "a",
				clipBId: "b",
				type,
				duration: 1,
				params,
			} as never,
			progress,
		);
		return JSON.parse(JSON.stringify(log));
	} finally {
		restore();
	}
}

/**
 * The engine wraps a transition that is not built in in `save` / `restore`,
 * straight after its `clearRect`. Take that pair off, having seen it is there.
 */
function withoutEngineWrap(log: DrawLog): DrawLog {
	assert.deepEqual(log[1], ["save"]);
	assert.deepEqual(log[log.length - 1], ["restore"]);
	return [log[0], ...log.slice(2, -1)];
}

const SWEEP = [
	...Array.from({ length: 41 }, (_, i) => i / 40),
	-0.5,
	1.5,
	1 / 3,
	0.999999,
];

/** A spec must be JSON: what the registry is given has been through a string. */
const asJson = (spec: TransitionSpec): TransitionSpec =>
	JSON.parse(JSON.stringify(spec));

async function assertSameDrawing(
	spec: TransitionSpec,
	builtIn: string,
	params: Record<string, unknown>,
	extraProgress: number[] = [],
): Promise<void> {
	const off = registerTransitionSpec(ID, "Spec", asJson(spec));
	try {
		for (const progress of [...SWEEP, ...extraProgress]) {
			const expected = await draw(builtIn, params, progress);
			// The spec carries its own easing, so it is given no `curve`.
			const actual = withoutEngineWrap(await draw(ID, {}, progress));
			assert.deepEqual(
				actual,
				expected,
				`${builtIn} ${JSON.stringify(params)} @${progress}`,
			);
		}
	} finally {
		off();
	}
}

const RISE: TransitionSpecTrack = [
	[0, 0],
	[1, 1],
];
const FALL: TransitionSpecTrack = [
	[0, 1],
	[1, 0],
];

const CROSSFADE: TransitionSpec = {
	layers: [
		{ source: "outgoing", opacity: FALL },
		{ source: "incoming", opacity: RISE },
	],
};

/** Where the incoming frame starts and where the outgoing one ends up, as shares of the frame. */
const DIRECTIONS: Record<string, { axis: "x" | "y"; enter: number }> = {
	left: { axis: "x", enter: 1 },
	right: { axis: "x", enter: -1 },
	up: { axis: "y", enter: 1 },
	down: { axis: "y", enter: -1 },
};

function slideSpec(direction: string, push: boolean): TransitionSpec {
	const { axis, enter } = DIRECTIONS[direction];
	return {
		category: "motion",
		layers: [
			push
				? {
						source: "outgoing",
						[axis]: [
							[0, 0],
							[1, -enter],
						],
					}
				: // The built-in slide leaves the outgoing frame out of the last frame.
					{ source: "outgoing", show: { to: 1 } },
			{
				source: "incoming",
				[axis]: [
					[0, enter],
					[1, 0],
				],
			},
		],
	};
}

/** The dips' three phases: fade to the colour, hold it, fade to the incoming frame. */
function dipSpec(
	color: string,
	holdDuration: number,
): { spec: TransitionSpec; edges: number[] } {
	const fadeOutEnd = 1 / (2 + holdDuration);
	const holdEnd = (1 + holdDuration) / (2 + holdDuration);
	return {
		edges: [fadeOutEnd, holdEnd],
		spec: {
			layers: [
				{ source: "outgoing", show: { to: fadeOutEnd } },
				{
					source: "color",
					color,
					show: { to: fadeOutEnd },
					opacity: [
						[0, 0],
						[fadeOutEnd, 1],
					],
				},
				{ source: "color", color, show: { from: fadeOutEnd } },
				{
					source: "incoming",
					show: { from: holdEnd },
					opacity: [
						[holdEnd, 0],
						[1, 1],
					],
				},
			],
		},
	};
}

test("a crossfade written as a spec draws what the built-in draws", async () => {
	await assertSameDrawing(CROSSFADE, "crossfade", {});
	await assertSameDrawing(CROSSFADE, "crossfade", { curve: "linear" });
	for (const easing of [
		"ease",
		"ease-in",
		"ease-out",
		"ease-in-out",
	] as const) {
		await assertSameDrawing({ ...CROSSFADE, easing }, "crossfade", {
			curve: easing,
		});
	}
});

test("a push and a slide written as specs draw what the built-ins draw, in all four directions", async () => {
	for (const direction of Object.keys(DIRECTIONS)) {
		await assertSameDrawing(slideSpec(direction, true), "push", { direction });
		await assertSameDrawing(slideSpec(direction, true), "slide", {
			direction,
			pushOut: true,
		});
		await assertSameDrawing(slideSpec(direction, false), "slide", {
			direction,
		});
	}
});

test("the dips written as specs draw what the built-ins draw, through all three phases", async () => {
	for (const [builtIn, color] of [
		["dipToBlack", "black"],
		["dipToWhite", "white"],
	]) {
		for (const holdDuration of [0.1, 0, 1]) {
			const { spec, edges } = dipSpec(color, holdDuration);
			// `|| 0` in the built-in: no holdDuration is a hold of 0.
			await assertSameDrawing(
				spec,
				builtIn,
				holdDuration === 0 ? {} : { holdDuration },
				edges,
			);
		}
	}
	// One frame, spelled out: the middle of the fade to black.
	const off = registerTransitionSpec(ID, "Spec", dipSpec("black", 0).spec);
	try {
		assert.deepEqual(withoutEngineWrap(await draw(ID, {}, 0.25)), [
			["clearRect", 0, 0, 64, 36],
			["drawImage", "<from>", 0, 0, 64, 36],
			["=fillStyle", "black"],
			["=globalAlpha", 0.5],
			["fillRect", 0, 0, 64, 36],
			["=globalAlpha", 1],
		]);
	} finally {
		off();
	}
});

test("a wipe written as a spec draws what the built-in draws", async () => {
	const wipe = (
		edge: "left" | "right" | "top" | "bottom",
		inset: TransitionSpecTrack,
		soft = false,
	): TransitionSpec => ({
		layers: [
			{ source: "outgoing" },
			{
				source: "incoming",
				clip: { edge, inset },
				...(soft ? { opacity: [[0, 0.8]] } : {}),
			},
		],
	});
	// The direction names the edge the incoming clip grows from, so the spec hides
	// a falling share of it from the opposite edge.
	await assertSameDrawing(wipe("right", FALL), "wipe", { direction: "left" });
	await assertSameDrawing(wipe("right", FALL), "wipe", {});
	await assertSameDrawing(wipe("left", FALL), "wipe", { direction: "right" });
	await assertSameDrawing(wipe("bottom", FALL), "wipe", { direction: "up" });
	await assertSameDrawing(wipe("top", FALL), "wipe", { direction: "down" });
	await assertSameDrawing(wipe("right", FALL, true), "wipe", {
		direction: "left",
		softness: 0.5,
	});
});

test("a zoom written as a spec draws what the built-in draws", async () => {
	const zoom = (
		scale: number,
		origin?: { x: number; y: number },
	): TransitionSpec => ({
		layers: [
			{
				source: "outgoing",
				opacity: FALL,
				scale: [
					[0, 1],
					[1, scale],
				],
				...(origin ? { origin } : {}),
			},
			{
				source: "incoming",
				opacity: RISE,
				scale: [
					[0, 1 / scale],
					[1, 1],
				],
				...(origin ? { origin } : {}),
			},
		],
	});
	await assertSameDrawing(zoom(2), "zoom", {});
	await assertSameDrawing(zoom(3), "zoom", { scale: 3 });
	await assertSameDrawing(zoom(1.5, { x: 0.25, y: 0.75 }), "zoom", {
		scale: 1.5,
		center: { x: 0.25, y: 0.75 },
	});
});

test("what a layer draws: the other clip edges, a shift under a scale, and alpha put back for a solid layer", async () => {
	const frame = async (spec: TransitionSpec, progress: number) => {
		const off = registerTransitionSpec(ID, "Spec", spec);
		try {
			return withoutEngineWrap(await draw(ID, {}, progress)).slice(1);
		} finally {
			off();
		}
	};

	assert.deepEqual(
		await frame(
			{
				layers: [
					{ source: "incoming", clip: { edge: "right", inset: FALL } },
					{
						source: "outgoing",
						clip: { edge: "bottom", inset: RISE },
						x: [[0, 0.5]],
					},
				],
			},
			0.25,
		),
		[
			["save"],
			["beginPath"],
			["rect", 0, 0, 16, 36],
			["clip"],
			["drawImage", "<to>", 0, 0, 64, 36],
			["restore"],
			["save"],
			["beginPath"],
			["rect", 0, 0, 64, 27],
			["clip"],
			["drawImage", "<from>", 32, 0, 64, 36],
			["restore"],
		],
	);

	// The shift is outside the scale: half a frame right is 32 pixels at any scale.
	assert.deepEqual(
		await frame(
			{
				layers: [
					{
						source: "incoming",
						scale: [[0, 2]],
						x: [[0, 0.5]],
						y: [[0, -0.5]],
					},
				],
			},
			0.5,
		),
		[
			["save"],
			["translate", 64, 0],
			["scale", 2, 2],
			["translate", -32, -18],
			["drawImage", "<to>", 0, 0, 64, 36],
			["restore"],
		],
	);

	// A layer with no opacity track is solid, whatever the layer under it left behind.
	assert.deepEqual(
		await frame(
			{
				layers: [
					{ source: "outgoing", opacity: [[0, 0.5]] },
					{ source: "color", color: "#1A2b3c" },
					{ source: "outgoing", opacity: [[0, 0.25]] },
					{ source: "incoming" },
					{ source: "outgoing", opacity: [[0, 0.5]] },
					{ source: "incoming", scale: [[0, 1]] },
				],
			},
			0.5,
		),
		[
			["=globalAlpha", 0.5],
			["drawImage", "<from>", 0, 0, 64, 36],
			["=fillStyle", "#1A2b3c"],
			["=globalAlpha", 1],
			["fillRect", 0, 0, 64, 36],
			["=globalAlpha", 0.25],
			["drawImage", "<from>", 0, 0, 64, 36],
			["=globalAlpha", 1],
			["drawImage", "<to>", 0, 0, 64, 36],
			["=globalAlpha", 0.5],
			["drawImage", "<from>", 0, 0, 64, 36],
			["save"],
			["=globalAlpha", 1],
			["translate", 32, 18],
			["scale", 1, 1],
			["translate", -32, -18],
			["drawImage", "<to>", 0, 0, 64, 36],
			["restore"],
			["=globalAlpha", 1],
		],
	);

	// Tracks hold before the first keyframe and after the last, and run straight between.
	const stepped: TransitionSpec = {
		layers: [
			{
				source: "incoming",
				opacity: [
					[0.2, 0.1],
					[0.4, 0.5],
					[0.8, 0.9],
				],
			},
		],
	};
	const alphaAt = async (progress: number) =>
		(await frame(stepped, progress))[0][1];
	assert.deepEqual(
		[
			await alphaAt(0),
			await alphaAt(0.2),
			await alphaAt(0.3),
			await alphaAt(0.4),
			await alphaAt(0.6),
			await alphaAt(1),
		],
		[0.1, 0.1, 0.3, 0.5, 0.7, 0.9],
	);

	// A `show` window: from inclusive, to exclusive; nothing drawn outside it.
	const windowed: TransitionSpec = {
		layers: [{ source: "incoming", show: { from: 0.25, to: 0.75 } }],
	};
	assert.deepEqual(await frame(windowed, 0.2), []);
	assert.equal((await frame(windowed, 0.25)).length, 1);
	assert.equal((await frame(windowed, 0.7)).length, 1);
	assert.deepEqual(await frame(windowed, 0.75), []);
});

test("the compiled render is pure: the same frame in gives the same calls out, in any order of frames", async () => {
	const spec: TransitionSpec = {
		easing: "ease-in-out",
		layers: [
			{
				source: "outgoing",
				opacity: FALL,
				scale: [
					[0, 1],
					[1, 1.2],
				],
			},
			{
				source: "color",
				color: "#000",
				show: { from: 0.3, to: 0.7 },
				opacity: [
					[0.3, 0],
					[0.5, 1],
					[0.7, 0],
				],
			},
			{
				source: "incoming",
				clip: { edge: "left", inset: FALL },
				x: [
					[0, 0.1],
					[1, 0],
				],
			},
		],
	};
	const off = registerTransitionSpec(ID, "Spec", spec);
	try {
		const forwards: Record<string, DrawLog> = {};
		for (const progress of SWEEP)
			forwards[progress] = await draw(ID, {}, progress);
		for (const progress of [...SWEEP].reverse()) {
			assert.deepEqual(
				await draw(ID, {}, progress),
				forwards[progress],
				`@${progress}`,
			);
			assert.deepEqual(
				await draw(ID, {}, progress),
				forwards[progress],
				`@${progress}, again`,
			);
		}
		// The render is given the frame's size, and keeps none of it.
		const render = getTransition(ID)?.render;
		assert.ok(render);
		const record = (width: number, height: number, progress: number) => {
			const calls: unknown[][] = [];
			const ctx = new Proxy(
				{},
				{
					get:
						(_t, key) =>
						(...args: unknown[]) =>
							void calls.push([key, ...args]),
					set: (_t, key, value) => {
						calls.push([`=${String(key)}`, value]);
						return true;
					},
				},
			);
			const result = render({
				ctx,
				from: FROM,
				to: TO,
				progress,
				width,
				height,
				params: {},
			} as never);
			assert.equal(result, undefined, "nothing to await");
			return calls;
		};
		const small = record(64, 36, 0.4);
		record(1920, 1080, 0.9);
		assert.deepEqual(record(64, 36, 0.4), small);
		// Progress the engine would never send still draws: it is clamped, and NaN is the start.
		assert.deepEqual(record(64, 36, -3), record(64, 36, 0));
		assert.deepEqual(record(64, 36, 9), record(64, 36, 1));
		assert.deepEqual(record(64, 36, Number.NaN), record(64, 36, 0));
	} finally {
		off();
	}
});

test("the spec does not change under the registered transition", async () => {
	const spec = {
		layers: [{ source: "incoming", opacity: [[0, 0.25]] }],
	} as unknown as {
		layers: Array<{ source: string; opacity: number[][] }>;
	};
	const off = registerTransitionSpec(ID, "Spec", spec as never);
	try {
		const before = await draw(ID, {}, 0.5);
		spec.layers[0].opacity[0][1] = 1;
		spec.layers.push({ source: "outgoing", opacity: [[0, 1]] });
		assert.deepEqual(
			await draw(ID, {}, 0.5),
			before,
			"the registry holds its own copy",
		);
	} finally {
		off();
	}
});

const refusal = (raw: unknown): string => {
	const result = parseTransitionSpec(raw);
	assert.equal(result.ok, false);
	return result.ok ? "" : result.error;
};

const one = (layer: unknown, more: Record<string, unknown> = {}) => ({
	layers: [layer],
	...more,
});

test("the parser refuses what it does not know, with a sentence that names the field", () => {
	const cases: Array<[unknown, string]> = [
		[null, "The transition spec must be an object."],
		["crossfade", "The transition spec must be an object."],
		[[CROSSFADE], "The transition spec must be an object."],
		[
			{ layers: [{ source: "incoming" }], blur: 4 },
			'The transition spec has an unknown field "blur".',
		],
		[
			{ layers: [{ source: "incoming" }], render: "ctx.filter='blur(4px)'" },
			'The transition spec has an unknown field "render".',
		],
		[{}, '"layers" must be a list of 1 to 8 layers.'],
		[{ layers: [] }, '"layers" must be a list of 1 to 8 layers.'],
		[
			{ layers: { 0: { source: "incoming" } } },
			'"layers" must be a list of 1 to 8 layers.',
		],
		[
			{ layers: Array.from({ length: 9 }, () => ({ source: "incoming" })) },
			'"layers" must be a list of 1 to 8 layers.',
		],
		[one("incoming"), '"layers[0]" must be an object.'],
		[one({}), '"layers[0].source" must be one of outgoing, incoming, color.'],
		[
			one({ source: "video" }),
			'"layers[0].source" must be one of outgoing, incoming, color.',
		],
		[
			one({ source: "incoming", filter: "blur(4px)" }),
			'"layers[0]" has an unknown field "filter".',
		],
		[
			one({ source: "incoming", rotate: [[0, 90]] }),
			'"layers[0]" has an unknown field "rotate".',
		],
		[
			one({ source: "incoming", color: "black" }),
			'"layers[0]" has an unknown field "color".',
		],
		[
			one({ source: "color", color: "black", x: [[0, 1]] }),
			'"layers[0]" has an unknown field "x".',
		],
		[
			one({ source: "color" }),
			'"layers[0].color" must be black, white or a hex colour such as #1a2b3c.',
		],
		[
			one({ source: "color", color: "red" }),
			'"layers[0].color" must be black, white or a hex colour such as #1a2b3c.',
		],
		[
			one({ source: "color", color: "url(https://example.com/x.png)" }),
			'"layers[0].color" must be black, white or a hex colour such as #1a2b3c.',
		],
		[
			one({ source: "color", color: "#12345" }),
			'"layers[0].color" must be black, white or a hex colour such as #1a2b3c.',
		],
		[
			one({ source: "incoming", opacity: 0.5 }),
			'"layers[0].opacity" must be a list of 1 to 32 [at, value] keyframes.',
		],
		[
			one({ source: "incoming", opacity: [] }),
			'"layers[0].opacity" must be a list of 1 to 32 [at, value] keyframes.',
		],
		[
			one({
				source: "incoming",
				x: Array.from({ length: 33 }, (_, i) => [i / 33, 0]),
			}),
			'"layers[0].x" must be a list of 1 to 32 [at, value] keyframes.',
		],
		[
			one({ source: "incoming", y: [[0, 0], [1]] }),
			'"layers[0].y[1]" must be a pair of finite numbers, [at, value].',
		],
		[
			one({ source: "incoming", y: [{ at: 0, value: 0 }] }),
			'"layers[0].y[0]" must be a pair of finite numbers, [at, value].',
		],
		[
			one({ source: "incoming", scale: [[0, "2"]] }),
			'"layers[0].scale[0]" must be a pair of finite numbers, [at, value].',
		],
		[
			one({ source: "incoming", scale: [[0, 1, 2]] }),
			'"layers[0].scale[0]" must be a pair of finite numbers, [at, value].',
		],
		[
			one({ source: "incoming", scale: [[0, Number.POSITIVE_INFINITY]] }),
			'"layers[0].scale[0]" must be a pair of finite numbers, [at, value].',
		],
		[
			one({ source: "incoming", opacity: [[Number.NaN, 1]] }),
			'"layers[0].opacity[0]" must be a pair of finite numbers, [at, value].',
		],
		[
			one({
				source: "incoming",
				opacity: [
					[0, 1],
					[0.5, 0],
					[0.5, 1],
				],
			}),
			'"layers[0].opacity[2]" must come later than the keyframe before it.',
		],
		[
			one({
				source: "incoming",
				opacity: [
					[0.5, 1],
					[0.2, 0],
				],
			}),
			'"layers[0].opacity[1]" must come later than the keyframe before it.',
		],
		// Both land on 1 once they are pulled into 0..1.
		[
			one({
				source: "incoming",
				opacity: [
					[1, 1],
					[2, 0],
				],
			}),
			'"layers[0].opacity[1]" must come later than the keyframe before it.',
		],
		[
			one({ source: "incoming", show: [0, 1] }),
			'"layers[0].show" must be an object.',
		],
		[
			one({ source: "incoming", show: { from: 0, until: 1 } }),
			'"layers[0].show" has an unknown field "until".',
		],
		[
			one({ source: "incoming", show: { from: "0" } }),
			'"layers[0].show.from" must be a finite number.',
		],
		[
			one({ source: "incoming", show: { to: null } }),
			'"layers[0].show.to" must be a finite number.',
		],
		[
			one({ source: "incoming", show: { from: 0.5, to: 0.5 } }),
			'"layers[0].show.to" must be above "layers[0].show.from".',
		],
		[
			one({ source: "incoming", show: { to: 0 } }),
			'"layers[0].show.to" must be above "layers[0].show.from".',
		],
		[
			one({ source: "incoming", origin: "center" }),
			'"layers[0].origin" must be an object.',
		],
		[
			one({ source: "incoming", origin: { x: 0.5, y: 0.5, z: 0 } }),
			'"layers[0].origin" has an unknown field "z".',
		],
		[
			one({ source: "incoming", origin: { x: 0.5 } }),
			'"layers[0].origin.y" must be a finite number.',
		],
		[
			one({ source: "incoming", origin: { x: "left", y: 0 } }),
			'"layers[0].origin.x" must be a finite number.',
		],
		[
			one({ source: "incoming", clip: "left" }),
			'"layers[0].clip" must be an object.',
		],
		[
			one({
				source: "incoming",
				clip: { edge: "left", inset: RISE, blur: 4 },
			}),
			'"layers[0].clip" has an unknown field "blur".',
		],
		[
			one({ source: "incoming", clip: { inset: RISE } }),
			'"layers[0].clip.edge" must be one of left, right, top, bottom, top-left, top-right, bottom-left, bottom-right.',
		],
		[
			one({ source: "incoming", clip: { edge: "diagonal", inset: RISE } }),
			'"layers[0].clip.edge" must be one of left, right, top, bottom, top-left, top-right, bottom-left, bottom-right.',
		],
		[
			one({ source: "incoming", clip: { edge: "left" } }),
			'"layers[0].clip.inset" must be a list of 1 to 32 [at, value] keyframes.',
		],
		[
			one({ source: "incoming" }, { easing: "bounce" }),
			'"easing" must be one of linear, ease, ease-in, ease-out, ease-in-out.',
		],
		[
			one({ source: "incoming" }, { easing: (t: number) => t }),
			'"easing" must be one of linear, ease, ease-in, ease-out, ease-in-out.',
		],
		[
			one({ source: "incoming" }, { defaultDuration: "1s" }),
			'"defaultDuration" must be a finite number.',
		],
		[
			one({ source: "incoming" }, { defaultDuration: Number.NaN }),
			'"defaultDuration" must be a finite number.',
		],
		[
			one({ source: "incoming" }, { category: "glitch" }),
			'"category" must be one of basic, motion, blur, creative.',
		],
		[
			one({ source: "incoming" }, { description: 7 }),
			'"description" must be text of at most 120 characters.',
		],
		[
			one({ source: "incoming" }, { description: "x".repeat(121) }),
			'"description" must be text of at most 120 characters.',
		],
		// A second layer is named by its own index.
		[
			{ layers: [{ source: "outgoing" }, { source: "incoming", zoom: 2 }] },
			'"layers[1]" has an unknown field "zoom".',
		],
	];
	for (const [raw, message] of cases) assert.equal(refusal(raw), message);
	for (const [, message] of cases) {
		assert.match(message, /^[^.\n]+(\.[^.\n]+)*\.$/, "one sentence");
		assert.ok(message.length < 120, message);
	}

	// Not JSON at all.
	const loop: Record<string, unknown> = { layers: [{ source: "incoming" }] };
	loop.self = loop;
	assert.equal(refusal(loop), "The transition spec must be plain JSON.");
	assert.equal(
		refusal({ layers: [{ source: "incoming" }], n: 1n }),
		"The transition spec must be plain JSON.",
	);
	const trap = {
		get layers(): never {
			throw new Error("boom");
		},
	};
	assert.equal(refusal(trap), "The transition spec must be plain JSON.");
});

test("bounds: 8 KB of JSON, 8 layers, 32 keyframes a track, numbers pulled into their ranges", () => {
	// Size is checked before anything else, so an oversized unknown field is "too big", not "unknown".
	assert.equal(
		refusal({ layers: [{ source: "incoming" }], pad: "x".repeat(9000) }),
		"The transition spec must be 8 KB of JSON or less.",
	);
	// Bytes, not characters: 3000 three-byte characters are over, though under 8192 characters.
	assert.equal(
		refusal({ layers: [{ source: "incoming" }], pad: "€".repeat(3000) }),
		"The transition spec must be 8 KB of JSON or less.",
	);

	// The largest things that pass.
	const full = Array.from({ length: 32 }, (_, i) => [i / 32, 0.5]);
	assert.ok(
		parseTransitionSpec({
			layers: Array.from({ length: 8 }, () => ({
				source: "incoming",
				opacity: full,
			})),
		}).ok,
	);
	assert.ok(
		parseTransitionSpec(
			one({ source: "incoming" }, { description: "x".repeat(120) }),
		).ok,
	);

	const parsed = parseTransitionSpec({
		defaultDuration: 99,
		layers: [
			{
				source: "outgoing",
				show: { from: -1, to: 7 },
				opacity: [
					[-5, -1],
					[0.5, 2],
				],
				x: [[0, -9]],
				y: [[0, 9]],
				scale: [
					[0, -1],
					[1, 1000],
				],
				origin: { x: -1, y: 3 },
				clip: { edge: "top", inset: [[0, 4]] },
			},
		],
	});
	assert.deepEqual(parsed, {
		ok: true,
		spec: {
			defaultDuration: 10,
			layers: [
				{
					source: "outgoing",
					show: { from: 0, to: 1 },
					opacity: [
						[0, 0],
						[0.5, 1],
					],
					x: [[0, -2]],
					y: [[0, 2]],
					scale: [
						[0, 0],
						[1, 10],
					],
					origin: { x: 0, y: 1 },
					clip: { edge: "top", inset: [[0, 1]] },
				},
			],
		},
	});
	const short = parseTransitionSpec(
		one({ source: "incoming" }, { defaultDuration: 0 }),
	);
	assert.equal(short.ok && short.spec.defaultDuration, 0.1);

	// What comes back is a copy: nothing of the input is in it.
	const raw = { layers: [{ source: "incoming", opacity: [[0, 0.5]] }] };
	const copy = parseTransitionSpec(raw);
	assert.ok(copy.ok);
	assert.deepEqual(copy.spec, raw);
	assert.notEqual(copy.spec.layers, raw.layers);
	assert.notEqual(copy.spec.layers[0].opacity, raw.layers[0].opacity);
	assert.notEqual(copy.spec.layers[0].opacity?.[0], raw.layers[0].opacity[0]);

	// Parsing what the parser gave back changes nothing.
	for (const spec of [
		CROSSFADE,
		slideSpec("up", true),
		slideSpec("left", false),
		dipSpec("white", 0.1).spec,
	]) {
		const first = parseTransitionSpec(asJson(spec));
		assert.ok(first.ok);
		assert.deepEqual(first.spec, asJson(spec));
		assert.deepEqual(parseTransitionSpec(first.spec), first);
	}
});

/** One frame from the registered render, on a recording context of its own (no engine, no global canvas). */
function renderOnce(
	progress: number,
	params: Record<string, unknown> = {},
	size: [number, number] = [64, 36],
): DrawLog {
	const calls: DrawLog = [];
	const ctx = new Proxy(
		{},
		{
			get:
				(_t, key) =>
				(...args: unknown[]) =>
					void calls.push([
						String(key),
						...args.map((a) =>
							a === FROM ? "<from>" : a === TO ? "<to>" : a,
						),
					]),
			set: (_t, key, value) => {
				calls.push([`=${String(key)}`, value]);
				return true;
			},
		},
	);
	const render = getTransition(ID)?.render;
	assert.ok(render);
	render({
		ctx,
		from: FROM,
		to: TO,
		progress,
		width: size[0],
		height: size[1],
		params,
	} as never);
	return JSON.parse(JSON.stringify(calls));
}

function withSpec<T>(spec: unknown, run: () => T): T {
	const off = registerTransitionSpec(ID, "Spec", spec as TransitionSpec);
	try {
		return run();
	} finally {
		off();
	}
}

test("a diagonal clip: the built-in diagonal wipe's calls, and its three mirror images", async () => {
	const diagonal = (edge: string, inset = FALL): TransitionSpec =>
		({
			layers: [
				{ source: "outgoing" },
				{ source: "incoming", clip: { edge, inset } },
			],
		}) as TransitionSpec;
	// The built-in grows from the top left, so the spec hides from the bottom right.
	await assertSameDrawing(diagonal("bottom-right"), "wipe", {
		direction: "diagonal",
	});

	// A quarter of the way: the edge has crossed (64 + 36) / 4 = 25 pixels.
	const path = (edge: string) =>
		withSpec(diagonal(edge), () => renderOnce(0.25)).filter(([name]) =>
			["moveTo", "lineTo"].includes(name),
		);
	assert.deepEqual(path("bottom-right"), [
		["moveTo", 0, 0],
		["lineTo", 25, 0],
		["lineTo", -11, 36],
		["lineTo", 0, 36],
	]);
	assert.deepEqual(path("bottom-left"), [
		["moveTo", 64, 0],
		["lineTo", 39, 0],
		["lineTo", 75, 36],
		["lineTo", 64, 36],
	]);
	assert.deepEqual(path("top-right"), [
		["moveTo", 0, 36],
		["lineTo", 25, 36],
		["lineTo", -11, 0],
		["lineTo", 0, 0],
	]);
	assert.deepEqual(path("top-left"), [
		["moveTo", 64, 36],
		["lineTo", 39, 36],
		["lineTo", 75, 0],
		["lineTo", 64, 0],
	]);
	// The whole layer: save, the path, the clip, the frame, restore.
	assert.deepEqual(
		withSpec(diagonal("top-left"), () => renderOnce(1)).map(([name]) => name),
		[
			"drawImage",
			"save",
			"beginPath",
			"moveTo",
			"lineTo",
			"lineTo",
			"lineTo",
			"closePath",
			"clip",
			"drawImage",
			"restore",
		],
	);
});

/**
 * A scratch `OffscreenCanvas` that records. Its calls go in their own log, so
 * what lands on the scratch canvas and what lands on the frame stay apart.
 */
function installScratchCanvas(): {
	scratch: DrawLog;
	made: Array<{ width: number; height: number }>;
	restore: () => void;
} {
	const scratch: DrawLog = [];
	const made: Array<{ width: number; height: number }> = [];
	const g = globalThis as Record<string, unknown>;
	const before = g.OffscreenCanvas;
	class Scratch {
		constructor(
			public width: number,
			public height: number,
		) {
			made.push(this);
		}
		toJSON() {
			return "<scratch>";
		}
		getContext() {
			return new Proxy(
				{},
				{
					get: (_t, key) => {
						if (key === "createLinearGradient")
							return (...line: number[]) => {
								const stops: unknown[] = [];
								scratch.push(["createLinearGradient", ...line]);
								return {
									addColorStop: (at: number, color: string) =>
										void stops.push([at, color]),
									toJSON: () => ({ gradient: stops }),
								};
							};
						return (...args: unknown[]) =>
							void scratch.push([
								String(key),
								...args.map((a) =>
									a === FROM ? "<from>" : a === TO ? "<to>" : a,
								),
							]);
					},
					set: (_t, key, value) => {
						scratch.push([`=${String(key)}`, value]);
						return true;
					},
				},
			);
		}
	}
	g.OffscreenCanvas = Scratch;
	return {
		scratch,
		made,
		restore: () => {
			g.OffscreenCanvas = before;
		},
	};
}

const softWipe = (
	edge: string,
	feather: unknown,
	more: Record<string, unknown> = {},
): unknown => ({
	layers: [
		{ source: "outgoing" },
		{ source: "incoming", clip: { edge, inset: FALL, feather }, ...more },
	],
});

test("a feather of 0 draws what no feather draws, and never makes a scratch canvas", () => {
	const fake = installScratchCanvas();
	try {
		for (const edge of ["right", "top", "bottom-right", "top-left"]) {
			const hard = withSpec(
				{
					layers: [
						{ source: "outgoing" },
						{ source: "incoming", clip: { edge, inset: FALL } },
					],
				},
				() => SWEEP.map((p) => renderOnce(p)),
			);
			assert.deepEqual(
				withSpec(softWipe(edge, 0), () => SWEEP.map((p) => renderOnce(p))),
				hard,
				`${edge}, feather 0`,
			);
			// A setting that is at 0, by default or because the stored value was pulled up to it.
			const bySetting = {
				...(softWipe(edge, { param: "soft" }) as object),
				params: [
					{
						key: "soft",
						label: "Softness",
						type: "number",
						min: 0,
						max: 0.5,
						default: 0,
					},
				],
			};
			assert.deepEqual(
				withSpec(bySetting, () => SWEEP.map((p) => renderOnce(p))),
				hard,
				`${edge}, the setting's default`,
			);
			assert.deepEqual(
				withSpec(bySetting, () =>
					SWEEP.map((p) => renderOnce(p, { soft: -3 })),
				),
				hard,
				`${edge}, a stored value under the range`,
			);
		}
		assert.deepEqual(fake.made, []);
		assert.deepEqual(fake.scratch, []);
	} finally {
		fake.restore();
	}
});

test("a feathered clip: the frame on a scratch canvas, a gradient mask over it, one drawImage onto the frame", () => {
	const fake = installScratchCanvas();
	try {
		// Half way with a feather of 0.25: the band runs from 0.375 to 0.625 of the width.
		const frame = withSpec(softWipe("right", 0.25), () => renderOnce(0.5));
		assert.deepEqual(frame, [
			["drawImage", "<from>", 0, 0, 64, 36],
			["drawImage", "<scratch>", 0, 0, 64, 36],
		]);
		assert.deepEqual(JSON.parse(JSON.stringify(fake.scratch)), [
			["save"],
			["clearRect", 0, 0, 64, 36],
			["drawImage", "<to>", 0, 0, 64, 36],
			["restore"],
			["save"],
			["=globalCompositeOperation", "destination-in"],
			["createLinearGradient", 24, 0, 40, 0],
			[
				"=fillStyle",
				{
					gradient: [
						[0, "rgba(0,0,0,1)"],
						[1, "rgba(0,0,0,0)"],
					],
				},
			],
			["fillRect", 0, 0, 64, 36],
			["restore"],
		]);
		assert.deepEqual(fake.made.length, 1);
		assert.deepEqual([fake.made[0].width, fake.made[0].height], [64, 36]);
		assert.ok(
			![...frame, ...fake.scratch].some(([name]) => name === "=filter"),
			"no ctx.filter",
		);

		// The line the mask fades along, solid end first, for every edge and corner.
		const line = (edge: string, progress: number, feather = 0.25) => {
			fake.scratch.length = 0;
			withSpec(softWipe(edge, feather), () => renderOnce(progress));
			const found = fake.scratch.find(
				([name]) => name === "createLinearGradient",
			);
			assert.ok(found, edge);
			return found.slice(1);
		};
		assert.deepEqual(line("right", 0.5), [24, 0, 40, 0]);
		assert.deepEqual(line("left", 0.5), [40, 0, 24, 0]);
		assert.deepEqual(line("bottom", 0.5), [0, 13.5, 0, 22.5]);
		assert.deepEqual(line("top", 0.5), [0, 22.5, 0, 13.5]);
		// A corner: the band is 0.375 to 0.625 of width + height, and each point is
		// half its offset along each axis from the showing corner.
		assert.deepEqual(line("bottom-right", 0.5), [18.75, 18.75, 31.25, 31.25]);
		assert.deepEqual(line("bottom-left", 0.5), [45.25, 18.75, 32.75, 31.25]);
		assert.deepEqual(line("top-right", 0.5), [18.75, 17.25, 31.25, 4.75]);
		assert.deepEqual(line("top-left", 0.5), [45.25, 17.25, 32.75, 4.75]);
		// Nothing shows at the start (the band ends at the showing edge) and
		// everything at the end (it starts at the far edge).
		assert.deepEqual(line("right", 0), [-16, 0, 0, 0]);
		assert.deepEqual(line("right", 1), [64, 0, 80, 0]);
		assert.deepEqual(line("bottom-right", 0), [-12.5, -12.5, 0, 0]);
		assert.deepEqual(line("bottom-right", 1), [50, 50, 62.5, 62.5]);

		// The layer's own shift, scale and opacity: the first two on the scratch
		// canvas, under the mask; the opacity on the frame.
		fake.scratch.length = 0;
		const moved = withSpec(
			softWipe("right", 0.25, {
				x: [[0, 0.5]],
				scale: [[0, 2]],
				opacity: [[0, 0.5]],
			}),
			() => renderOnce(0.5),
		);
		assert.deepEqual(moved, [
			["drawImage", "<from>", 0, 0, 64, 36],
			["=globalAlpha", 0.5],
			["drawImage", "<scratch>", 0, 0, 64, 36],
			["=globalAlpha", 1],
		]);
		assert.deepEqual(JSON.parse(JSON.stringify(fake.scratch.slice(0, 7))), [
			["save"],
			["clearRect", 0, 0, 64, 36],
			["translate", 64, 18],
			["scale", 2, 2],
			["translate", -32, -18],
			["drawImage", "<to>", 0, 0, 64, 36],
			["restore"],
		]);

		// The same frame again draws the same calls: the scratch canvas is cleared first.
		const again = () => {
			fake.scratch.length = 0;
			const frameCalls = withSpec(softWipe("top-left", 0.1), () =>
				renderOnce(0.3),
			);
			return JSON.stringify([frameCalls, fake.scratch]);
		};
		assert.equal(again(), again());

		// A setting drives it, and a stored value over the range is pulled down to it.
		const bySetting = {
			...(softWipe("right", { param: "soft" }) as object),
			params: [
				{
					key: "soft",
					label: "Softness",
					type: "number",
					min: 0,
					max: 0.25,
					default: 0.1,
				},
			],
		};
		const lineWith = (params: Record<string, unknown>) => {
			fake.scratch.length = 0;
			withSpec(bySetting, () => renderOnce(0.5, params));
			return fake.scratch
				.find(([name]) => name === "createLinearGradient")
				?.slice(1);
		};
		assert.deepEqual(lineWith({ soft: 0.25 }), [24, 0, 40, 0]);
		assert.deepEqual(lineWith({ soft: 99 }), [24, 0, 40, 0]);
		assert.deepEqual(lineWith({}), lineWith({ soft: 0.1 }));
		assert.deepEqual(lineWith({ soft: "wide" }), lineWith({ soft: 0.1 }));
	} finally {
		fake.restore();
	}

	// Where no scratch canvas can be made (here: no OffscreenCanvas, no document) the edge is hard.
	assert.equal(typeof (globalThis as Record<string, unknown>).document, "undefined");
	assert.deepEqual(
		withSpec(softWipe("right", 0.25), () => renderOnce(0.5)),
		withSpec(softWipe("right", 0), () => renderOnce(0.5)),
	);
});

const SETTINGS = [
	{
		key: "amount",
		label: "Zoom amount",
		type: "number",
		min: 1,
		max: 4,
		default: 2,
		step: 0.1,
		unit: "x",
	},
	{
		key: "from",
		label: "Wipe from",
		type: "choice",
		default: "right",
		options: [
			{ value: "right", label: "Left to right" },
			{ value: "left", label: "Right to left" },
			{ value: "bottom-right", label: "Top left corner" },
		],
	},
	{ key: "flash", label: "Flash", type: "boolean", default: false },
	{ key: "tint", label: "Flash colour", type: "color", default: "#ffffff" },
	{
		key: "pace",
		label: "Pace",
		type: "choice",
		default: "linear",
		options: [
			{ value: "linear", label: "Even" },
			{ value: "ease-in", label: "Slow start" },
		],
	},
];

const WITH_SETTINGS = {
	easing: { param: "pace" },
	params: SETTINGS,
	layers: [
		{
			source: "outgoing",
			scale: [
				[0, 1],
				[1, { param: "amount" }],
			],
			origin: { x: 0.5, y: 0.5 },
		},
		{
			source: "incoming",
			clip: { edge: { param: "from" }, inset: FALL },
		},
		{
			source: "color",
			color: { param: "tint" },
			when: { param: "flash" },
			opacity: [[0, 0.5]],
		},
	],
};

test("settings: the parser's copy, the descriptor's fields and defaults", () => {
	const parsed = parseTransitionSpec(asJson(WITH_SETTINGS as never));
	assert.ok(parsed.ok);
	assert.deepEqual(parsed.spec, WITH_SETTINGS);
	assert.deepEqual(parseTransitionSpec(parsed.spec), parsed);

	// Numbers are pulled in: the bounds into -1000 to 1000, the default into the bounds.
	const pulled = parseTransitionSpec({
		layers: [
			{
				source: "incoming",
				opacity: [[0, { param: "n", times: 500, plus: -500 }]],
			},
		],
		params: [
			{
				key: "n",
				label: "N",
				type: "number",
				min: -5000,
				max: 5000,
				default: 9999,
				step: 0,
			},
			{ key: "m", label: "M", type: "number", min: 0, max: 1, default: -2 },
		],
	});
	assert.ok(pulled.ok);
	assert.deepEqual(pulled.spec.params, [
		{
			key: "n",
			label: "N",
			type: "number",
			min: -1000,
			max: 1000,
			default: 1000,
			step: 0.001,
		},
		{ key: "m", label: "M", type: "number", min: 0, max: 1, default: 0 },
	]);
	assert.deepEqual(pulled.spec.layers[0].opacity, [
		[0, { param: "n", times: 100, plus: -100 }],
	]);

	const off = registerTransitionSpec(ID, "Spec", WITH_SETTINGS as never);
	try {
		const made = getTransition(ID);
		assert.ok(made);
		// The inspector draws these: labels and bounds from the spec, nothing per id.
		assert.deepEqual(made.params, [
			{
				key: "amount",
				type: "number",
				label: "Zoom amount",
				min: 1,
				max: 4,
				step: 0.1,
				unit: "x",
			},
			{
				key: "from",
				type: "choice",
				label: "Wipe from",
				options: SETTINGS[1].options,
			},
			{ key: "flash", type: "boolean", label: "Flash" },
			{ key: "tint", type: "color", label: "Flash colour" },
			{
				key: "pace",
				type: "choice",
				label: "Pace",
				options: SETTINGS[4].options,
			},
		]);
		const defaults = {
			amount: 2,
			from: "right",
			flash: false,
			tint: "#ffffff",
			pace: "linear",
		};
		assert.deepEqual(made.defaults?.(), defaults);
		assert.notEqual(made.defaults?.(), made.defaults?.(), "a new object");
		// What a new transition of the type is stored with.
		assert.deepEqual(core.defaultTransitionParams(ID), defaults);
	} finally {
		off();
	}
	// A spec with no settings has neither.
	const offPlain = registerTransitionSpec(ID, "Plain", CROSSFADE);
	assert.equal("params" in (getTransition(ID) ?? {}), false);
	assert.equal("defaults" in (getTransition(ID) ?? {}), false);
	offPlain();
});

test("settings: a frame reads the stored values, pulls numbers into range and falls back to the default", async () => {
	const off = registerTransitionSpec(ID, "Spec", WITH_SETTINGS as never);
	try {
		const scaleOf = (params: Record<string, unknown>, progress = 1) =>
			renderOnce(progress, params).find(([name]) => name === "scale")?.[1];
		assert.equal(scaleOf({}), 2, "the default");
		assert.equal(scaleOf({ amount: 3 }), 3);
		assert.equal(scaleOf({ amount: 3 }, 0.5), 2, "half way from 1 to 3");
		assert.equal(scaleOf({ amount: 99 }), 4, "over the range");
		assert.equal(scaleOf({ amount: -99 }), 1, "under it");
		for (const bad of ["3", null, Number.NaN, Number.POSITIVE_INFINITY, {}])
			assert.equal(scaleOf({ amount: bad }), 2, `not a number: ${bad}`);

		// A choice picks the clip's edge; one that is not offered is the default.
		const clipOf = (params: Record<string, unknown>) =>
			renderOnce(0.25, params).filter(([name]) =>
				["rect", "moveTo"].includes(name),
			);
		assert.deepEqual(clipOf({}), [["rect", 0, 0, 16, 36]]);
		assert.deepEqual(clipOf({ from: "left" }), [["rect", 48, 0, 16, 36]]);
		assert.deepEqual(clipOf({ from: "bottom-right" }), [["moveTo", 0, 0]]);
		assert.deepEqual(clipOf({ from: "top" }), clipOf({}), "not an option");
		assert.deepEqual(clipOf({ from: 7 }), clipOf({}));

		// A boolean switches a layer, and a colour fills it.
		const fillOf = (params: Record<string, unknown>) =>
			renderOnce(0.5, params).filter(([name]) =>
				["=fillStyle", "fillRect"].includes(name),
			);
		assert.deepEqual(fillOf({}), []);
		assert.deepEqual(fillOf({ flash: "yes" }), [], "not a boolean");
		assert.deepEqual(fillOf({ flash: true }), [
			["=fillStyle", "#ffffff"],
			["fillRect", 0, 0, 64, 36],
		]);
		assert.deepEqual(fillOf({ flash: true, tint: "#102030" })[0], [
			"=fillStyle",
			"#102030",
		]);
		for (const bad of ["url(x)", "red", "#12", 5])
			assert.deepEqual(
				fillOf({ flash: true, tint: bad })[0],
				["=fillStyle", "#ffffff"],
				`not a colour: ${bad}`,
			);

		// A choice of curve: ease-in at a half is a quarter.
		assert.equal(scaleOf({ amount: 3, pace: "ease-in" }, 0.5), 1.5);
		assert.equal(scaleOf({ amount: 3, pace: "bounce" }, 0.5), 2);

		// Through the engine, as the preview and the export draw it: the stored params arrive.
		const drawn = withoutEngineWrap(await draw(ID, { amount: 3 }, 1));
		assert.deepEqual(
			drawn.find(([name]) => name === "scale"),
			["scale", 3, 3],
		);
		// Keys the spec did not declare are ignored.
		assert.deepEqual(
			renderOnce(0.4, { amount: 3, zzz: 1, layers: [] }),
			renderOnce(0.4, { amount: 3 }),
		);
	} finally {
		off();
	}

	// `times` and `plus`, then the field's own range: scale stops at 10, opacity at 1.
	const scaled = {
		params: [
			{ key: "n", label: "N", type: "number", min: 0, max: 8, default: 1 },
		],
		layers: [
			{
				source: "incoming",
				scale: [[0, { param: "n", times: 2, plus: 1 }]],
				opacity: [[0, { param: "n", times: 0.25 }]],
			},
		],
	};
	withSpec(scaled, () => {
		const at = (n: number) => {
			const calls = renderOnce(0.5, { n });
			return [
				calls.find(([name]) => name === "scale")?.[1],
				calls.find(([name]) => name === "=globalAlpha")?.[1],
			];
		};
		assert.deepEqual(at(1), [3, 0.25]);
		assert.deepEqual(at(2), [5, 0.5]);
		assert.deepEqual(at(8), [10, 1]);
	});

	// A choice gates layers by option.
	const gated = {
		params: [
			{
				key: "dir",
				label: "Direction",
				type: "choice",
				default: "left",
				options: [
					{ value: "left", label: "Left" },
					{ value: "up", label: "Up" },
				],
			},
			{ key: "keep", label: "Keep", type: "boolean", default: true },
		],
		layers: [
			{ source: "outgoing", when: { param: "keep" } },
			{
				source: "incoming",
				when: { param: "dir", is: "left" },
				x: [
					[0, 1],
					[1, 0],
				],
			},
			{
				source: "incoming",
				when: { param: "dir", is: "up" },
				y: [
					[0, 1],
					[1, 0],
				],
			},
			{ source: "color", color: "black", when: { param: "keep", is: false } },
		],
	};
	withSpec(gated, () => {
		assert.deepEqual(renderOnce(0.5), [
			["drawImage", "<from>", 0, 0, 64, 36],
			["drawImage", "<to>", 32, 0, 64, 36],
		]);
		assert.deepEqual(renderOnce(0.5, { dir: "up", keep: false }), [
			["drawImage", "<to>", 0, 18, 64, 36],
			["=fillStyle", "black"],
			["fillRect", 0, 0, 64, 36],
		]);
	});
});

test("settings: what the parser refuses", () => {
	const num = (more: Record<string, unknown> = {}) => ({
		key: "n",
		label: "N",
		type: "number",
		min: 0,
		max: 1,
		default: 0,
		...more,
	});
	const choice = (more: Record<string, unknown> = {}) => ({
		key: "c",
		label: "C",
		type: "choice",
		default: "left",
		options: [
			{ value: "left", label: "Left" },
			{ value: "sideways", label: "Sideways" },
		],
		...more,
	});
	const spec = (params: unknown, layer: unknown = { source: "incoming" }) => ({
		layers: [layer],
		params,
	});
	const without = (o: Record<string, unknown>, key: string) => {
		const { [key]: _gone, ...rest } = o;
		return rest;
	};
	const cases: Array<[unknown, string]> = [
		[spec({}), '"params" must be a list of at most 8 params.'],
		[
			spec(Array.from({ length: 9 }, (_, i) => num({ key: `n${i}` }))),
			'"params" must be a list of at most 8 params.',
		],
		[spec(["amount"]), '"params[0]" must be an object.'],
		[
			spec([without(num(), "type")]),
			'"params[0].type" must be one of number, choice, boolean, color.',
		],
		[
			spec([num({ type: "text" })]),
			'"params[0].type" must be one of number, choice, boolean, color.',
		],
		[
			spec([num({ render: "x" })]),
			'"params[0]" has an unknown field "render".',
		],
		[
			spec([num({ options: [] })]),
			'"params[0]" has an unknown field "options".',
		],
		[
			spec([{ key: "b", label: "B", type: "boolean", default: true, min: 0 }]),
			'"params[0]" has an unknown field "min".',
		],
		...["Amount", "1st", "a-b", "", "x".repeat(33), "curve", 7].map(
			(key): [unknown, string] => [
				spec([num({ key })]),
				'"params[0].key" must be a lower-case letter, then up to 31 letters or digits, and not curve.',
			],
		),
		[
			spec([num(), num({ label: "Again" })]),
			'"params[1].key" is already a param.',
		],
		...["", "   ", "x".repeat(81), 7, undefined].map(
			(label): [unknown, string] => [
				spec([num({ label })]),
				'"params[0].label" must be text of 1 to 80 characters.',
			],
		),
		[
			spec([without(num(), "min")]),
			'"params[0].min" must be a finite number.',
		],
		[
			spec([num({ max: "1" })]),
			'"params[0].max" must be a finite number.',
		],
		[
			spec([num({ min: 1, max: 1 })]),
			'"params[0].max" must be above "params[0].min".',
		],
		// Both land on 1000 once they are pulled in.
		[
			spec([num({ min: 2000, max: 3000 })]),
			'"params[0].max" must be above "params[0].min".',
		],
		[
			spec([without(num(), "default")]),
			'"params[0].default" must be a finite number.',
		],
		[
			spec([num({ step: "small" })]),
			'"params[0].step" must be a finite number.',
		],
		[
			spec([num({ unit: "x".repeat(9) })]),
			'"params[0].unit" must be text of at most 8 characters.',
		],
		[
			spec([{ key: "b", label: "B", type: "boolean", default: 1 }]),
			'"params[0].default" must be true or false.',
		],
		...["white", "#fff", "red", "url(x)", 0].map(
			(value): [unknown, string] => [
				spec([{ key: "k", label: "K", type: "color", default: value }]),
				'"params[0].default" must be a hex colour such as #1a2b3c.',
			],
		),
		[
			spec([choice({ options: [{ value: "left", label: "Left" }] })]),
			'"params[0].options" must be a list of 2 to 12 options.',
		],
		[
			spec([
				choice({
					options: Array.from({ length: 13 }, (_, i) => ({
						value: `o${i}`,
						label: "O",
					})),
				}),
			]),
			'"params[0].options" must be a list of 2 to 12 options.',
		],
		[
			spec([choice({ options: ["left", "right"] })]),
			'"params[0].options[0]" must be an object.',
		],
		[
			spec([
				choice({
					options: [
						{ value: "left", label: "Left", icon: "x" },
						{ value: "up", label: "Up" },
					],
				}),
			]),
			'"params[0].options[0]" has an unknown field "icon".',
		],
		[
			spec([
				choice({
					options: [
						{ value: "left", label: "Left" },
						{ value: "Up there", label: "Up" },
					],
				}),
			]),
			'"params[0].options[1].value" must be lower-case letters, digits and hyphens, 32 at most.',
		],
		[
			spec([
				choice({
					options: [
						{ value: "left", label: "Left" },
						{ value: "left", label: "Left again" },
					],
				}),
			]),
			'"params[0].options[1].value" is already an option.',
		],
		[
			spec([
				choice({
					options: [
						{ value: "left", label: "Left" },
						{ value: "up", label: "" },
					],
				}),
			]),
			'"params[0].options[1].label" must be text of 1 to 80 characters.',
		],
		[
			spec([choice({ default: "down" })]),
			'"params[0].default" must be one of left, sideways.',
		],

		// References: to a param the spec declares, of the kind the place takes.
		[
			spec([num()], { source: "incoming", opacity: [[0, { param: "gone" }]] }),
			'"layers[0].opacity[0][1].param" must name one of the spec\'s params.',
		],
		[
			{ layers: [{ source: "incoming", opacity: [[0, { param: "n" }]] }] },
			'"layers[0].opacity[0][1].param" must name one of the spec\'s params.',
		],
		[
			spec([num()], { source: "incoming", opacity: [[0, {}]] }),
			'"layers[0].opacity[0][1].param" must name one of the spec\'s params.',
		],
		[
			spec([num()], {
				source: "incoming",
				opacity: [[0, { param: "n", pow: 2 }]],
			}),
			'"layers[0].opacity[0][1]" has an unknown field "pow".',
		],
		[
			spec([num()], {
				source: "incoming",
				opacity: [[0, { param: "n", times: "2" }]],
			}),
			'"layers[0].opacity[0][1].times" must be a finite number.',
		],
		[
			spec([choice()], { source: "incoming", scale: [[0, { param: "c" }]] }),
			'"layers[0].scale[0][1]" needs a number param, and "c" is a choice param.',
		],
		// A keyframe's time stays a number.
		[
			spec([num()], { source: "incoming", opacity: [[{ param: "n" }, 1]] }),
			'"layers[0].opacity[0]" must be a pair of finite numbers, [at, value].',
		],
		[
			spec([num()], { source: "incoming", show: { from: { param: "n" } } }),
			'"layers[0].show.from" must be a finite number.',
		],
		[
			spec([choice()], {
				source: "incoming",
				origin: { x: { param: "c" }, y: 0 },
			}),
			'"layers[0].origin.x" needs a number param, and "c" is a choice param.',
		],
		[
			spec([choice()], {
				source: "incoming",
				clip: { edge: "left", inset: RISE, feather: { param: "c" } },
			}),
			'"layers[0].clip.feather" needs a number param, and "c" is a choice param.',
		],
		[
			spec([num()], {
				source: "incoming",
				clip: { edge: "left", inset: RISE, feather: "soft" },
			}),
			'"layers[0].clip.feather" must be a finite number.',
		],
		[
			spec([num()], {
				source: "incoming",
				clip: { edge: { param: "n" }, inset: RISE },
			}),
			'"layers[0].clip.edge" needs a choice param, and "n" is a number param.',
		],
		[
			spec([choice()], {
				source: "incoming",
				clip: { edge: { param: "c" }, inset: RISE },
			}),
			'"layers[0].clip.edge" cannot take the param "c": its option "sideways" is not one of left, right, top, bottom, top-left, top-right, bottom-left, bottom-right.',
		],
		[
			spec([choice()], {
				source: "incoming",
				clip: { edge: { param: "c", times: 2 }, inset: RISE },
			}),
			'"layers[0].clip.edge" has an unknown field "times".',
		],
		[
			{ ...spec([choice()]), easing: { param: "c" } },
			'"easing" cannot take the param "c": its option "left" is not one of linear, ease, ease-in, ease-out, ease-in-out.',
		],
		[
			spec([num()], { source: "color", color: { param: "n" } }),
			'"layers[0].color" needs a color param, and "n" is a number param.',
		],
		[
			spec([num()], { source: "incoming", when: "n" }),
			'"layers[0].when" must be an object.',
		],
		[
			spec([num()], { source: "incoming", when: { param: "n" } }),
			'"layers[0].when" needs a boolean or choice param, and "n" is a number param.',
		],
		[
			spec([choice()], { source: "incoming", when: { param: "c" } }),
			'"layers[0].when.is" must be one of left, sideways.',
		],
		[
			spec([choice()], { source: "incoming", when: { param: "c", is: "up" } }),
			'"layers[0].when.is" must be one of left, sideways.',
		],
		[
			spec([{ key: "b", label: "B", type: "boolean", default: true }], {
				source: "incoming",
				when: { param: "b", is: "yes" },
			}),
			'"layers[0].when.is" must be true or false.',
		],
		[
			spec([{ key: "b", label: "B", type: "boolean", default: true }], {
				source: "incoming",
				when: { param: "b", unless: true },
			}),
			'"layers[0].when" has an unknown field "unless".',
		],
	];
	for (const [raw, message] of cases) assert.equal(refusal(raw), message);
	for (const [, message] of cases)
		assert.match(message, /^[^\n]+\.$/, "one line, ending in a full stop");

	// The largest that passes: 8 params, 12 options.
	assert.ok(
		parseTransitionSpec(
			spec([
				...Array.from({ length: 7 }, (_, i) => num({ key: `n${i}` })),
				choice({
					options: Array.from({ length: 12 }, (_, i) => ({
						value: `o${i}`,
						label: "O",
					})),
					default: "o3",
				}),
			]),
		).ok,
	);
	// A refused spec registers nothing.
	assert.throws(
		() =>
			registerTransitionSpec(ID, "Bad", spec([num({ key: "curve" })]) as never),
		/"params\[0\]\.key" must be a lower-case letter/,
	);
	assert.equal(getTransition(ID), undefined);
});

test("registerTransitionSpec: the descriptor it makes, its unregister, and what it refuses", () => {
	const before = listTransitions().map((t) => t.id);
	let changes = 0;
	const stop = onTransitionsChanged(() => changes++);
	try {
		const off = registerTransitionSpec(ID, "Soft Push", {
			...slideSpec("left", true),
			defaultDuration: 0.6,
			description: "Push with a soft start",
		});
		const made = getTransition(ID);
		assert.ok(made);
		assert.deepEqual(
			{ ...made, render: typeof made.render },
			{
				id: ID,
				label: "Soft Push",
				description: "Push with a soft start",
				category: "motion",
				defaultDuration: 0.6,
				render: "function",
			},
		);
		assert.deepEqual(
			listTransitions().map((t) => t.id),
			[...before, ID],
			"after the built-ins, in the picker's list",
		);
		assert.equal(changes, 1);

		// The id is taken now, by a spec or by code.
		assert.throws(
			() => registerTransitionSpec(ID, "Again", CROSSFADE),
			/Transition "plugin-acme-pack\/spec" is already registered\./,
		);

		off();
		assert.equal(getTransition(ID), undefined);
		assert.equal(changes, 2);
		off();
		assert.equal(changes, 2, "a second call does nothing");

		// An unregister that is called late leaves alone whatever took the id since.
		const other = {
			id: ID,
			label: "Other",
			category: "basic" as const,
			defaultDuration: 1,
			render() {},
		};
		registerTransition(other);
		off();
		assert.equal(getTransition(ID), other);
		unregisterTransition(ID);

		// Defaults: a second, the built-ins' own, in the group for what is not built in.
		const offDefault = registerTransitionSpec(ID, "Plain", CROSSFADE);
		assert.equal(getTransition(ID)?.defaultDuration, 1);
		assert.equal(getTransition(ID)?.category, "creative");
		assert.equal("description" in (getTransition(ID) ?? {}), false);
		offDefault();
		// A duration outside 0.1 to 10 seconds is pulled in, so the registry never sees 0.
		const offLong = registerTransitionSpec(ID, "Long", {
			...CROSSFADE,
			defaultDuration: 0,
		});
		assert.equal(getTransition(ID)?.defaultDuration, 0.1);
		offLong();

		// The registry's own refusals come through as they are.
		assert.throws(
			() => registerTransitionSpec("glitch", "Glitch", CROSSFADE),
			/Transition id "glitch" must look like owner\/name\./,
		);
		assert.throws(
			() => registerTransitionSpec("Acme/Glitch", "Glitch", CROSSFADE),
			/must look like owner\/name/,
		);
		assert.throws(
			() => registerTransitionSpec("crossfade", "Crossfade", CROSSFADE),
			/Transition "crossfade" is already registered\./,
		);

		// A spec that never went through the parser is checked here, with the parser's sentence.
		assert.throws(
			() =>
				registerTransitionSpec(ID, "Bad", {
					layers: [{ source: "incoming", filter: "blur(4px)" }],
				} as never),
			{
				message:
					'Transition "plugin-acme-pack/spec": "layers[0]" has an unknown field "filter".',
			},
		);
		assert.throws(() => registerTransitionSpec(ID, "Bad", null as never), {
			message:
				'Transition "plugin-acme-pack/spec": The transition spec must be an object.',
		});
		for (const label of ["", "   ", "x".repeat(81), 7, undefined]) {
			assert.throws(
				() => registerTransitionSpec(ID, label as never, CROSSFADE),
				{
					message:
						'Transition "plugin-acme-pack/spec" needs a label of 1 to 80 characters.',
				},
			);
		}
		assert.equal(
			getTransition(ID),
			undefined,
			"a refused spec is not half-registered",
		);
		assert.equal(changes, 8, "and each refusal told no one");
	} finally {
		stop();
		unregisterTransition(ID);
	}
	assert.deepEqual(
		listTransitions().map((t) => t.id),
		before,
	);
});

test("a spec whose plugin is switched off draws as a crossfade, like any id nothing registered", async () => {
	const off = registerTransitionSpec(ID, "Spec", slideSpec("left", true));
	const on = await draw(ID, {}, 0.3);
	off();
	const gone = await draw(ID, {}, 0.3);
	assert.notDeepEqual(gone, on);
	assert.deepEqual(gone, await draw("crossfade", {}, 0.3));
});

test("the core package exports the declarative path beside the registry", () => {
	assert.equal(core.parseTransitionSpec, parseTransitionSpec);
	assert.equal(core.registerTransitionSpec, registerTransitionSpec);
	assert.equal(typeof core.registerTransition, "function");
});
