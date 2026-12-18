/**
 * A text animation written as data
 * (packages/actioneditor-core/src/text/declarative-text-animation.ts): the
 * parser refuses what it should with a sentence that names the field and
 * keeps numbers in their ranges, a spec for a built-in gives what the
 * built-in gives at every progress, the function made from a spec is pure,
 * and a spec can be registered and taken out again.
 *
 * Run: pnpm exec tsx test/declarative-text-animation.test.ts
 */
import assert from "node:assert/strict";
import {
	parseTextAnimationSpec,
	registerTextAnimationSpec,
	type TextAnimationSpec,
} from "../packages/actioneditor-core/src/text/declarative-text-animation";
import { textAnimationEngine } from "../packages/actioneditor-core/src/text/text-animation";
import {
	ANIMATION_MAP,
	DEFAULT_UNIT_ANIMATION_STATE,
	getPresetInfo,
	type TextAnimationContext,
	type UnitAnimationState,
} from "../packages/actioneditor-core/src/text/text-animation-presets";
import {
	applyTextAnimation,
	getTextAnimation,
	listTextAnimations,
	registerTextAnimation,
	unregisterTextAnimation,
} from "../packages/actioneditor-core/src/text/text-animation-registry";
import type {
	TextAnimation,
	TextAnimationPreset,
	TextClip,
} from "../packages/actioneditor-core/src/text/types";

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`ok - ${name}`);
}

/** The sentence a spec is refused with. */
function refusal(raw: unknown): string {
	const result = parseTextAnimationSpec(raw);
	assert.equal(result.ok, false, "expected a refusal");
	return result.ok ? "" : result.error;
}

function parsed(raw: unknown): TextAnimationSpec {
	const result = parseTextAnimationSpec(raw);
	if (!result.ok) throw new Error(result.error);
	return result.spec;
}

const from = (a: number, b: number) => [
	{ at: 0, value: a },
	{ at: 1, value: b },
];

// ─── The built-ins, as specs ─────────────────────────────────────────────────
// Each says what the built-in does with the clip's default settings.

const BUILT_IN_SPECS: Partial<Record<TextAnimationPreset, TextAnimationSpec>> =
	{
		fade: {
			stagger: 0.03,
			in: { easing: "easeOutQuad", tracks: { opacity: from(0, 1) } },
		},
		"slide-up": {
			unit: "word",
			stagger: 0.03,
			in: {
				easing: "easeOutCubic",
				tracks: { opacity: from(0, 1), offsetY: from(-50, 0) },
			},
		},
		"slide-down": {
			unit: "word",
			stagger: 0.03,
			in: {
				easing: "easeOutCubic",
				tracks: { opacity: from(0, 1), offsetY: from(50, 0) },
			},
		},
		"slide-left": {
			stagger: 0.03,
			in: {
				easing: "easeOutCubic",
				tracks: { opacity: from(0, 1), offsetX: from(-50, 0) },
			},
		},
		"slide-right": {
			stagger: 0.03,
			in: {
				easing: "easeOutCubic",
				tracks: { opacity: from(0, 1), offsetX: from(50, 0) },
			},
		},
		scale: {
			stagger: 0.03,
			in: {
				easing: "easeOutBack",
				tracks: { opacity: from(0, 1), scale: from(0, 1) },
			},
		},
		blur: {
			unit: "word",
			stagger: 0.03,
			in: {
				easing: "easeOutQuad",
				tracks: { opacity: from(0, 1), blur: from(10, 0) },
			},
		},
		rotate: {
			stagger: 0.03,
			in: {
				easing: "easeOutBack",
				tracks: {
					opacity: from(0, 1),
					rotation: from(180, 0),
					scale: from(0, 1),
				},
			},
		},
	};

function context(
	animation: TextAnimation,
	progress: number,
	isIn: boolean,
	index: number,
	totalUnits: number,
): TextAnimationContext {
	return {
		unit: { text: "a", index, totalUnits, x: 0, y: 0, width: 0, height: 0 },
		progress,
		isIn,
		animation,
		totalDuration: 3,
	};
}

function close(a: number | undefined, b: number | undefined, what: string) {
	assert.ok(
		typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= 1e-6,
		`${what}: ${a} is not ${b}`,
	);
}

function sameState(
	mine: UnitAnimationState,
	theirs: UnitAnimationState,
	what: string,
) {
	close(mine.opacity, theirs.opacity, `${what} opacity`);
	close(mine.scale.x, theirs.scale.x, `${what} scale.x`);
	close(mine.scale.y, theirs.scale.y, `${what} scale.y`);
	close(mine.rotation, theirs.rotation, `${what} rotation`);
	close(mine.offsetX, theirs.offsetX, `${what} offsetX`);
	close(mine.offsetY, theirs.offsetY, `${what} offsetY`);
	close(mine.blur, theirs.blur, `${what} blur`);
	close(mine.skewX ?? 0, theirs.skewX ?? 0, `${what} skewX`);
	close(mine.skewY ?? 0, theirs.skewY ?? 0, `${what} skewY`);
	assert.equal(mine.color, theirs.color, `${what} color`);
}

test("a spec for a built-in gives what the built-in gives, at every progress", () => {
	const timings: Array<
		Pick<TextAnimation, "inDuration" | "outDuration" | "stagger">
	> = [
		{ inDuration: 0.5, outDuration: 0.3 },
		{ inDuration: 0.5, outDuration: 0.3, stagger: 0 },
		{ inDuration: 0.6, outDuration: 0.4, stagger: 0.03 },
		{ inDuration: 1.5, outDuration: 1, stagger: 0.1 },
		// The staggers add up to more than the phase is long.
		{ inDuration: 0.3, outDuration: 0.2, stagger: 0.1 },
	];
	let compared = 0;
	for (const [preset, spec] of Object.entries(BUILT_IN_SPECS) as Array<
		[TextAnimationPreset, TextAnimationSpec]
	>) {
		const id = `spec-test/${preset}`;
		const remove = registerTextAnimationSpec(id, preset, spec);
		const builtIn = ANIMATION_MAP[preset];
		for (const timing of timings) {
			for (const totalUnits of [1, 6, 12]) {
				const theirs: TextAnimation = {
					preset,
					params: getPresetInfo(preset)?.defaultParams ?? {},
					...timing,
				};
				const mine: TextAnimation = { ...theirs, preset: id, params: {} };
				// With the clip's params empty too: the built-in then falls back to the same numbers.
				const bare: TextAnimation = { ...theirs, params: {} };
				const stagger = timing.stagger || 0.03;
				const fits = timing.inDuration - (totalUnits - 1) * stagger >= 0.1;
				for (let index = 0; index < totalUnits; index++) {
					for (const isIn of [true, false]) {
						for (let step = 0; step <= 100; step++) {
							const progress = step / 100;
							// Held, with staggers longer than the phase: see the next test.
							if (isIn && step === 100 && !fits) continue;
							const what = `${preset} ${JSON.stringify(timing)} unit ${index}/${totalUnits} ${isIn ? "in" : "out"} ${progress}`;
							const got = applyTextAnimation(
								context(mine, progress, isIn, index, totalUnits),
							);
							sameState(
								got,
								builtIn(context(theirs, progress, isIn, index, totalUnits)),
								what,
							);
							sameState(
								got,
								builtIn(context(bare, progress, isIn, index, totalUnits)),
								`${what} (bare)`,
							);
							compared++;
						}
					}
				}
			}
		}
		remove();
	}
	assert.ok(compared > 100_000, `${compared} states compared`);
});

test("held text is in place, also when the staggers add up to more than the in phase", () => {
	const remove = registerTextAnimationSpec(
		"spec-test/fade",
		"Fade",
		BUILT_IN_SPECS.fade!,
	);
	const animation: TextAnimation = {
		preset: "spec-test/fade",
		params: {},
		inDuration: 0.3,
		outDuration: 0.2,
		stagger: 0.1,
	};
	for (let index = 0; index < 12; index++) {
		assert.equal(
			applyTextAnimation(context(animation, 1, true, index, 12)).opacity,
			1,
		);
	}
	// The built-in leaves the last letters out there.
	assert.equal(
		ANIMATION_MAP.fade({
			...context({ ...animation, preset: "fade" }, 1, true, 11, 12),
		}).opacity,
		0,
	);
	remove();
});

test("the function made from a spec is pure: the same context gives the same state", () => {
	const spec: TextAnimationSpec = {
		unit: "word",
		stagger: 0.05,
		in: {
			easing: "easeOutBack",
			tracks: {
				opacity: from(0, 1),
				offsetY: [
					{ at: 0, value: 40 },
					{ at: 0.6, value: -6, easing: "easeOutCubic" },
					{ at: 1, value: 0, easing: "easeInOutSine" },
				],
				scaleX: from(0.5, 1),
				skewX: from(20, 0),
			},
		},
		out: {
			easing: "easeInQuad",
			tracks: { opacity: from(1, 0), blur: from(0, 12), skewY: from(0, 10) },
		},
	};
	const remove = registerTextAnimationSpec("spec-test/pure", "Pure", spec);
	const animation: TextAnimation = {
		preset: "spec-test/pure",
		params: {},
		inDuration: 0.8,
		outDuration: 0.5,
	};
	const sweep = () => {
		const out: UnitAnimationState[] = [];
		for (const isIn of [true, false]) {
			for (let index = 0; index < 5; index++) {
				for (let step = 0; step <= 50; step++) {
					out.push(
						applyTextAnimation(context(animation, step / 50, isIn, index, 5)),
					);
				}
			}
		}
		return out;
	};
	const first = sweep();
	// Out of order in between, so nothing can be remembered from the call before.
	applyTextAnimation(context(animation, 0.37, false, 3, 5));
	const frozen = Object.freeze({ ...context(animation, 0.5, true, 1, 5) });
	const once = applyTextAnimation(frozen);
	assert.deepEqual(applyTextAnimation(frozen), once);
	assert.deepEqual(sweep(), first);
	// A state is the caller's own: changing one does not change the next.
	once.scale.x = 99;
	once.opacity = 99;
	assert.notEqual(applyTextAnimation(frozen).scale.x, 99);
	assert.notEqual(applyTextAnimation(frozen).opacity, 99);
	assert.equal(DEFAULT_UNIT_ANIMATION_STATE.opacity, 1);
	for (const state of first) {
		for (const n of [
			state.opacity,
			state.scale.x,
			state.scale.y,
			state.rotation,
			state.offsetX,
			state.offsetY,
			state.blur,
		]) {
			assert.ok(Number.isFinite(n));
		}
	}
	remove();
});

test("what a spec's phases mean: in, out, no out, only out, tracks with several keyframes", () => {
	const at = (
		id: string,
		progress: number,
		isIn: boolean,
		index = 0,
		total = 1,
		extra: Partial<TextAnimation> = {},
	) =>
		applyTextAnimation(
			context(
				{ preset: id, params: {}, inDuration: 1, outDuration: 1, ...extra },
				progress,
				isIn,
				index,
				total,
			),
		);

	// Several keyframes, each stretch with its own easing; held before the first and after the last.
	let remove = registerTextAnimationSpec("spec-test/steps", "Steps", {
		in: {
			tracks: {
				offsetX: [
					{ at: 0.2, value: 100 },
					{ at: 0.6, value: 20 },
					{ at: 0.8, value: 0, easing: "easeInQuad" },
				],
			},
		},
	});
	assert.equal(at("spec-test/steps", 0, true).offsetX, 100);
	assert.equal(at("spec-test/steps", 0.2, true).offsetX, 100);
	close(at("spec-test/steps", 0.4, true).offsetX, 60, "linear by default");
	close(at("spec-test/steps", 0.6, true).offsetX, 20, "on a keyframe");
	close(
		at("spec-test/steps", 0.7, true).offsetX,
		20 - 20 * 0.25,
		"the keyframe's own easing",
	);
	assert.equal(at("spec-test/steps", 0.9, true).offsetX, 0);
	// No out phase: the in phase backwards.
	close(at("spec-test/steps", 0.6, false).offsetX, 60, "out is in, backwards");
	assert.equal(at("spec-test/steps", 1, false).offsetX, 100);
	// A property with no track is at rest.
	assert.deepEqual(at("spec-test/steps", 0.4, true).scale, { x: 1, y: 1 });
	assert.equal(at("spec-test/steps", 0.4, true).opacity, 1);
	assert.equal("skewX" in at("spec-test/steps", 0.4, true), false);
	remove();

	// An out phase of its own runs forwards: 0 in place, 1 gone.
	remove = registerTextAnimationSpec("spec-test/both", "Both", {
		in: { tracks: { opacity: from(0, 1) } },
		out: { tracks: { opacity: from(1, 0), offsetY: from(0, 30) } },
	});
	close(at("spec-test/both", 0.25, true).opacity, 0.25, "in");
	close(at("spec-test/both", 0.25, false).opacity, 0.75, "out");
	close(at("spec-test/both", 0.25, false).offsetY, 7.5, "out");
	assert.equal(at("spec-test/both", 0.25, true).offsetY, 0);
	remove();

	// Only an out phase: the text arrives with no animation.
	remove = registerTextAnimationSpec("spec-test/leave", "Leave", {
		out: { tracks: { opacity: from(1, 0) } },
	});
	assert.deepEqual(
		at("spec-test/leave", 0.1, true),
		DEFAULT_UNIT_ANIMATION_STATE,
	);
	close(at("spec-test/leave", 0.5, false).opacity, 0.5, "out");
	assert.equal(getTextAnimation("spec-test/leave")?.category, "exit");
	remove();

	// scaleX and scaleY multiply scale.
	remove = registerTextAnimationSpec("spec-test/axes", "Axes", {
		in: {
			tracks: { scale: from(2, 2), scaleX: from(0, 1), scaleY: from(1, 0.5) },
		},
	});
	assert.deepEqual(at("spec-test/axes", 0.5, true).scale, { x: 1, y: 1.5 });
	remove();

	// The stagger: the clip's own, else the spec's; "all" has none.
	remove = registerTextAnimationSpec("spec-test/stagger", "Stagger", {
		stagger: 0.2,
		in: { tracks: { opacity: from(0, 1) } },
	});
	assert.equal(at("spec-test/stagger", 0.2, true, 1, 3).opacity, 0);
	close(
		at("spec-test/stagger", 0.5, true, 1, 3).opacity,
		0.5,
		"the spec's stagger",
	);
	close(
		at("spec-test/stagger", 0.5, true, 1, 3, { stagger: 0.4 }).opacity,
		0.5,
		"the clip's stagger",
	);
	assert.equal(
		at("spec-test/stagger", 0.4, true, 1, 3, { stagger: 0.4 }).opacity,
		0,
	);
	remove();
	remove = registerTextAnimationSpec("spec-test/all", "All", {
		unit: "all",
		stagger: 0.2,
		in: { tracks: { opacity: from(0, 1) } },
	});
	for (let index = 0; index < 4; index++) {
		close(
			at("spec-test/all", 0.3, true, index, 4, { stagger: 0.1 }).opacity,
			0.3,
			"all together",
		);
	}
	assert.deepEqual(getTextAnimation("spec-test/all")?.defaults, {
		params: {},
		unit: "line",
		stagger: 0,
		inDuration: 0.5,
		outDuration: 0.3,
	});
	remove();
});

test("a field the parser does not know, or a value of the wrong kind, is refused in one sentence", () => {
	const good = { in: { tracks: { opacity: from(0, 1) } } };
	assert.equal(refusal(null), "The spec must be a JSON object.");
	assert.equal(refusal("fade"), "The spec must be a JSON object.");
	assert.equal(refusal([good]), "The spec must be a JSON object.");
	assert.equal(refusal(new Map()), "The spec must be a JSON object.");
	assert.equal(
		refusal({ ...good, stagger: 1n }),
		"The spec must be plain JSON.",
	);
	const loop: Record<string, unknown> = { ...good };
	loop.in = loop;
	assert.equal(refusal(loop), "The spec must be plain JSON.");

	assert.equal(refusal({}), 'The spec needs an "in" or an "out" phase.');
	assert.equal(
		refusal({ unit: "word" }),
		'The spec needs an "in" or an "out" phase.',
	);

	assert.equal(
		refusal({ ...good, loop: {} }),
		'"loop" is not a field a text animation has.',
	);
	assert.equal(
		refusal({ ...good, apply: "x" }),
		'"apply" is not a field a text animation has.',
	);
	assert.equal(
		refusal(
			JSON.parse(
				'{"__proto__": {}, "in": {"tracks": {"opacity": [{"at": 0, "value": 1}]}}}',
			),
		),
		'"__proto__" is not a field a text animation has.',
	);
	assert.equal(
		refusal({ in: { tracks: { opacity: from(0, 1) }, duration: 1 } }),
		'"in.duration" is not a field a text animation has.',
	);
	assert.equal(
		refusal({ in: { tracks: { color: from(0, 1) } } }),
		'"in.tracks.color" is not a field a text animation has.',
	);
	assert.equal(
		refusal({
			out: { tracks: { opacity: [{ at: 0, value: 1, ease: "linear" }] } },
		}),
		'"out.tracks.opacity[0].ease" is not a field a text animation has.',
	);

	assert.equal(
		refusal({ ...good, description: 7 }),
		'"description" must be text of at most 200 characters.',
	);
	assert.equal(
		refusal({ ...good, description: "x".repeat(201) }),
		'"description" must be text of at most 200 characters.',
	);
	assert.equal(
		refusal({ ...good, category: "intro" }),
		'"category" must be one of entrance, emphasis, exit, continuous.',
	);
	assert.equal(
		refusal({ ...good, unit: "letter" }),
		'"unit" must be one of all, line, word, character.',
	);
	assert.equal(
		refusal({ ...good, unit: 1 }),
		'"unit" must be one of all, line, word, character.',
	);
	assert.equal(
		refusal({ ...good, stagger: "0.1" }),
		'"stagger" must be a finite number.',
	);
	assert.equal(
		refusal({ ...good, stagger: Number.NaN }),
		'"stagger" must be a finite number.',
	);
	assert.equal(
		refusal({ ...good, inDuration: Number.POSITIVE_INFINITY }),
		'"inDuration" must be a finite number.',
	);
	assert.equal(
		refusal({ ...good, outDuration: null }),
		'"outDuration" must be a finite number.',
	);

	assert.equal(refusal({ in: "fade" }), '"in" must be an object.');
	assert.equal(refusal({ out: [] }), '"out" must be an object.');
	assert.equal(refusal({ in: {} }), '"in.tracks" must be an object.');
	assert.equal(
		refusal({ in: { tracks: {} } }),
		'"in.tracks" must have at least one track.',
	);
	const easing =
		'" must be one of the editor\'s easing names, such as "easeOutCubic".';
	assert.equal(
		refusal({ in: { easing: "bouncy", tracks: { opacity: from(0, 1) } } }),
		`"in.easing${easing}`,
	);
	assert.equal(
		refusal({ in: { easing: "toString", tracks: { opacity: from(0, 1) } } }),
		`"in.easing${easing}`,
	);
	assert.equal(
		refusal({
			in: { easing: { type: "spring" }, tracks: { opacity: from(0, 1) } },
		}),
		`"in.easing${easing}`,
	);
	assert.equal(
		refusal({
			in: {
				tracks: {
					opacity: [
						{ at: 0, value: 0 },
						{ at: 1, value: 1, easing: "ease-out" },
					],
				},
			},
		}),
		`"in.tracks.opacity[1].easing${easing}`,
	);

	const list = '" must be a list of 1 to 32 keyframes.';
	assert.equal(
		refusal({ in: { tracks: { opacity: [] } } }),
		`"in.tracks.opacity${list}`,
	);
	assert.equal(
		refusal({ in: { tracks: { opacity: 1 } } }),
		`"in.tracks.opacity${list}`,
	);
	assert.equal(
		refusal({ in: { tracks: { opacity: { at: 0, value: 1 } } } }),
		`"in.tracks.opacity${list}`,
	);
	const many = (n: number) =>
		Array.from({ length: n }, (_, i) => ({ at: i / n, value: 1 }));
	assert.equal(
		refusal({ out: { tracks: { blur: many(33) } } }),
		`"out.tracks.blur${list}`,
	);
	assert.equal(
		parseTextAnimationSpec({ out: { tracks: { blur: many(32) } } }).ok,
		true,
	);

	assert.equal(
		refusal({ in: { tracks: { opacity: [7] } } }),
		'"in.tracks.opacity[0]" must be an object.',
	);
	assert.equal(
		refusal({ in: { tracks: { opacity: [{ value: 1 }] } } }),
		'"in.tracks.opacity[0].at" must be a finite number.',
	);
	assert.equal(
		refusal({ in: { tracks: { opacity: [{ at: 0 }] } } }),
		'"in.tracks.opacity[0].value" must be a finite number.',
	);
	assert.equal(
		refusal({
			in: { tracks: { opacity: [{ at: 0, value: Number.NEGATIVE_INFINITY }] } },
		}),
		'"in.tracks.opacity[0].value" must be a finite number.',
	);
	const order =
		'"in.tracks.offsetX[1].at" must be greater than the keyframe before it.';
	assert.equal(
		refusal({
			in: {
				tracks: {
					offsetX: [
						{ at: 0.5, value: 1 },
						{ at: 0.5, value: 2 },
					],
				},
			},
		}),
		order,
	);
	assert.equal(
		refusal({
			in: {
				tracks: {
					offsetX: [
						{ at: 0.5, value: 1 },
						{ at: 0.2, value: 2 },
					],
				},
			},
		}),
		order,
	);
	// Two keyframes past the end are the same place once they are brought into range.
	assert.equal(
		refusal({
			in: {
				tracks: {
					offsetX: [
						{ at: 1, value: 1 },
						{ at: 2, value: 2 },
					],
				},
			},
		}),
		order,
	);
});

test("a spec is at most 8 KB", () => {
	const track = Array.from({ length: 32 }, (_, i) => ({
		at: i / 32,
		value: 0.123456789,
		easing: "easeInOutElastic",
	}));
	const tracks = {
		opacity: track,
		offsetX: track,
		offsetY: track,
		scale: track,
		rotation: track,
		blur: track,
	};
	const big = { in: { tracks }, out: { tracks } };
	assert.ok(JSON.stringify(big).length > 8192);
	assert.equal(refusal(big), "The spec must be at most 8 KB of JSON.");
	// Bytes, not characters: 200 letters of two bytes each, and keyframes up to just under 8192 characters.
	const names = [
		"opacity",
		"offsetX",
		"offsetY",
		"scale",
		"rotation",
		"blur",
	] as const;
	const wide: {
		description: string;
		in: { tracks: Record<string, typeof track> };
	} = {
		description: "é".repeat(200),
		in: { tracks: { opacity: [track[0]!] } },
	};
	const length = () => JSON.stringify(wide).length;
	for (let i = 1; i < 32 * names.length; i++) {
		const name = names[Math.floor(i / 32)]!;
		const list = wide.in.tracks[name] ?? [];
		wide.in.tracks[name] = [...list, track[i % 32]!];
		if (length() > 8192) {
			wide.in.tracks[name] = list;
			if (list.length === 0) delete wide.in.tracks[name];
			break;
		}
	}
	assert.ok(
		length() <= 8192 && length() > 8192 - 200,
		`${length()} characters`,
	);
	assert.ok(new TextEncoder().encode(JSON.stringify(wide)).length > 8192);
	assert.equal(refusal(wide), "The spec must be at most 8 KB of JSON.");
	wide.description = "e".repeat(200);
	assert.equal(parseTextAnimationSpec(wide).ok, true);
});

test("a number outside its range is brought into it", () => {
	const spec = parsed({
		stagger: 9,
		inDuration: -1,
		outDuration: 99,
		in: {
			tracks: {
				opacity: [
					{ at: -1, value: -3 },
					{ at: 4, value: 7 },
				],
				offsetX: from(-1e9, 1e9),
				offsetY: from(-2001, 2001),
				scale: from(-1, 11),
				scaleX: from(-1, 11),
				scaleY: from(-1, 11),
				rotation: from(-1e6, 1e6),
				blur: from(-5, 500),
				skewX: from(-90, 90),
				skewY: from(-180, 180),
			},
		},
	});
	assert.deepEqual(spec, {
		stagger: 2,
		inDuration: 0,
		outDuration: 30,
		in: {
			tracks: {
				opacity: from(0, 1),
				offsetX: from(-2000, 2000),
				offsetY: from(-2000, 2000),
				scale: from(0, 10),
				scaleX: from(0, 10),
				scaleY: from(0, 10),
				rotation: from(-3600, 3600),
				blur: from(0, 100),
				skewX: from(-89, 89),
				skewY: from(-89, 89),
			},
		},
	});
});

test("a good spec comes back as a copy, and parsing it again changes nothing", () => {
	const raw = {
		description: "Rises and settles",
		category: "entrance",
		unit: "word",
		stagger: 0.08,
		inDuration: 0.6,
		outDuration: 0.3,
		in: {
			easing: "easeOutCubic",
			tracks: { opacity: from(0, 1), offsetY: from(30, 0) },
		},
		out: {
			tracks: {
				opacity: [
					{ at: 0, value: 1 },
					{ at: 1, value: 0, easing: "easeInQuad" },
				],
			},
		},
	};
	const before = JSON.stringify(raw);
	const spec = parsed(raw);
	assert.deepEqual(spec, raw);
	assert.notEqual(spec, raw);
	assert.notEqual(spec.in?.tracks.opacity, raw.in.tracks.opacity);
	assert.equal(JSON.stringify(raw), before);
	assert.deepEqual(parsed(spec), spec);
	// Through JSON and back, as it comes from a plugin.json.
	assert.deepEqual(parsed(JSON.parse(JSON.stringify(spec))), spec);
});

test("a spec is registered like any animation, and the function returned takes it out", () => {
	const spec = BUILT_IN_SPECS["slide-up"]!;
	const before = listTextAnimations().length;
	const remove = registerTextAnimationSpec("plugin-acme-tools/rise", "Rise", {
		...spec,
		description: "Rises",
		inDuration: 0.7,
	});
	const def = getTextAnimation("plugin-acme-tools/rise");
	assert.equal(def?.label, "Rise");
	assert.equal(def?.description, "Rises");
	assert.equal(def?.category, "entrance");
	assert.deepEqual(def?.defaults, {
		params: {},
		unit: "word",
		stagger: 0.03,
		inDuration: 0.7,
		outDuration: 0.3,
	});
	assert.equal(listTextAnimations().length, before + 1);
	assert.equal(listTextAnimations().at(-1), def);

	// The engine draws it, and a new clip gets its defaults.
	assert.deepEqual(
		textAnimationEngine.createAnimationPreset(
			"plugin-acme-tools/rise",
			0.7,
			0.3,
		),
		{
			preset: "plugin-acme-tools/rise",
			// The engine's own default, which a spec does not read.
			params: { easing: "ease-out" },
			inDuration: 0.7,
			outDuration: 0.3,
			stagger: 0.03,
			unit: "word",
		},
	);
	const clip = {
		id: "c1",
		trackId: "t1",
		startTime: 0,
		duration: 2,
		text: "hi yo",
		style: {
			fontFamily: "Inter",
			fontSize: 40,
			color: "#fff",
			letterSpacing: 0,
			lineHeight: 1.2,
		},
		transform: {
			position: { x: 0.5, y: 0.5 },
			scale: { x: 1, y: 1 },
			rotation: 0,
			opacity: 1,
			anchor: { x: 0.5, y: 0.5 },
		},
		keyframes: [],
		animation: {
			preset: "plugin-acme-tools/rise",
			params: {},
			inDuration: 0.5,
			outDuration: 0.5,
			unit: "word",
		},
	} as unknown as TextClip;
	const arriving = textAnimationEngine.getAnimatedState(
		clip,
		0.1,
	).characterStates;
	assert.equal(arriving?.length, 5);
	assert.ok(arriving![0]!.opacity > 0 && arriving![0]!.opacity < 1);
	assert.ok(arriving![0]!.offsetY < 0);
	assert.ok(arriving![4]!.opacity < arriving![0]!.opacity);
	const held = textAnimationEngine.getAnimatedState(clip, 1).characterStates;
	assert.deepEqual(
		held?.map((c) => [c.opacity, c.offsetX, c.offsetY, c.scale, c.rotation]),
		Array.from({ length: 5 }, () => [1, 0, 0, 1, 0]),
	);

	// The id is taken while it is registered.
	assert.throws(
		() => registerTextAnimationSpec("plugin-acme-tools/rise", "Rise", spec),
		/Text animation "plugin-acme-tools\/rise" is already registered\./,
	);

	remove();
	assert.equal(getTextAnimation("plugin-acme-tools/rise"), undefined);
	assert.equal(listTextAnimations().length, before);
	assert.deepEqual(
		applyTextAnimation(
			context(
				{
					preset: "plugin-acme-tools/rise",
					params: {},
					inDuration: 1,
					outDuration: 1,
				},
				0.2,
				true,
				0,
				1,
			),
		),
		DEFAULT_UNIT_ANIMATION_STATE,
	);
	// Again is nothing, and it does not take out what another registered under the id since.
	remove();
	const other = {
		id: "plugin-acme-tools/rise",
		label: "Other",
		apply: () => DEFAULT_UNIT_ANIMATION_STATE,
	};
	registerTextAnimation(other);
	remove();
	assert.equal(getTextAnimation("plugin-acme-tools/rise"), other);
	assert.equal(unregisterTextAnimation("plugin-acme-tools/rise"), true);
	assert.equal(listTextAnimations().length, before);
});

test("registering refuses what the registry refuses, and a spec the parser refuses", () => {
	const spec = BUILT_IN_SPECS.fade!;
	const before = listTextAnimations().length;
	assert.throws(
		() => registerTextAnimationSpec("rise", "Rise", spec),
		/Text animation id "rise" must look like owner\/name\./,
	);
	assert.throws(
		() => registerTextAnimationSpec("fade", "Fade", spec),
		/Text animation "fade" is already registered\./,
	);
	assert.throws(
		() => registerTextAnimationSpec("acme/rise", " ", spec),
		/Text animation "acme\/rise" needs a label\./,
	);
	assert.throws(
		() =>
			registerTextAnimationSpec("acme/rise", "Rise", { in: { tracks: {} } }),
		{
			message:
				'Text animation "acme/rise" has a spec that cannot be used: "in.tracks" must have at least one track.',
		},
	);
	assert.throws(
		() =>
			registerTextAnimationSpec("acme/rise", "Rise", {
				...spec,
				apply: () => null,
			} as unknown as TextAnimationSpec),
		{
			message:
				'Text animation "acme/rise" has a spec that cannot be used: "apply" is not a field a text animation has.',
		},
	);
	assert.throws(
		() =>
			registerTextAnimationSpec(
				"acme/rise",
				"Rise",
				undefined as unknown as TextAnimationSpec,
			),
		/The spec must be a JSON object\./,
	);
	assert.equal(listTextAnimations().length, before);

	// What is registered is the checked copy: a number out of range is in range when drawn,
	// and changing the object afterwards changes nothing.
	const loose = {
		in: {
			tracks: {
				opacity: [
					{ at: 0, value: -5 },
					{ at: 1, value: 1 },
				],
			},
		},
	};
	const remove = registerTextAnimationSpec("acme/rise", "Rise", loose);
	const ctx = context(
		{ preset: "acme/rise", params: {}, inDuration: 1, outDuration: 1 },
		0,
		true,
		0,
		1,
	);
	assert.equal(applyTextAnimation(ctx).opacity, 0);
	loose.in.tracks.opacity[0]!.value = 0.9;
	assert.equal(applyTextAnimation(ctx).opacity, 0);
	remove();
});

console.log(`\n${passed} passed`);
