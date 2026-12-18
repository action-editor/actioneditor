/**
 * A caption animation written as data
 * (packages/actioneditor-core/src/text/declarative-caption-animation.ts): the
 * parser refuses what it should with a sentence that names the field and
 * keeps numbers in their ranges, a spec for a built-in gives the frames the
 * built-in gives at every time, the function made from a spec is pure, and a
 * spec can be registered and taken out again.
 *
 * Run: pnpm exec tsx test/declarative-caption-animation.test.ts
 */
import assert from "node:assert/strict";
import {
	type AnimatedCaptionFrame,
	getCaptionAnimation,
	listCaptionAnimations,
	registerCaptionAnimation,
	renderAnimatedCaption,
	unregisterCaptionAnimation,
} from "../packages/actioneditor-core/src/text/caption-animation-renderer";
import {
	type CaptionAnimationSpec,
	parseCaptionAnimationSpec,
	registerCaptionAnimationSpec,
} from "../packages/actioneditor-core/src/text/declarative-caption-animation";
import type { Subtitle } from "../packages/actioneditor-core/src/types/timeline";

let passed = 0;
function test(name: string, fn: () => void) {
	fn();
	passed++;
	console.log(`ok - ${name}`);
}

/** The sentence a spec is refused with. */
function refusal(raw: unknown): string {
	const result = parseCaptionAnimationSpec(raw);
	assert.equal(result.ok, false, "expected a refusal");
	return result.ok ? "" : result.error;
}

function parsed(raw: unknown): CaptionAnimationSpec {
	const result = parseCaptionAnimationSpec(raw);
	if (!result.ok) throw new Error(result.error);
	return result.spec;
}

const from = (a: number, b: number) => [
	{ at: 0, value: a },
	{ at: 1, value: b },
];

/** Register a spec, hand back its `render`, and take it out again when `use` is done. */
function withSpec<T>(
	spec: CaptionAnimationSpec,
	use: (render: (s: Subtitle, t: number) => AnimatedCaptionFrame) => T,
): T {
	const remove = registerCaptionAnimationSpec("spec-test/one", "One", spec);
	try {
		return use(getCaptionAnimation("spec-test/one")!.render);
	} finally {
		remove();
	}
}

// ─── The built-ins, as specs ─────────────────────────────────────────────────

const HIDDEN_UNTIL_SPOKEN = {
	upcoming: { style: "hidden", opacity: 0 },
} as const;

const BUILT_IN_SPECS: Record<string, CaptionAnimationSpec> = {
	"word-highlight": {
		states: {
			upcoming: { color: "upcoming" },
			active: {
				style: "highlighted",
				scale: 1.15,
				offsetY: -2,
				color: "highlight",
			},
		},
	},
	"word-by-word": { show: "active" },
	karaoke: {
		states: {
			upcoming: { color: "upcoming-or-dim" },
			active: { scale: 1.05, color: "highlight" },
		},
	},
	bounce: {
		states: {
			upcoming: { style: "hidden", opacity: 0, scale: 0, offsetY: 20 },
		},
		word: {
			in: {
				duration: 0.3,
				easing: "easeOutBounce",
				tracks: {
					opacity: from(0, 1),
					scale: from(0.5, 1),
					offsetY: from(20, 0),
				},
			},
		},
	},
	pop: {
		word: {
			active: {
				duration: 0.18,
				easing: "easeOutBack",
				tracks: { scale: from(1, 1.15) },
			},
		},
	},
	fade: {
		states: HIDDEN_UNTIL_SPOKEN,
		word: { in: { duration: 0.25, tracks: { opacity: from(0, 1) } } },
	},
	slide: {
		offsetUnit: "em",
		states: HIDDEN_UNTIL_SPOKEN,
		word: {
			in: {
				duration: 0.25,
				easing: "easeOutCubic",
				tracks: { opacity: from(0, 1), offsetY: from(0.5, 0) },
			},
		},
	},
};

const STYLE = {
	fontFamily: "Inter",
	fontSize: 40,
	color: "#ffffff",
	backgroundColor: "#000000",
	position: "bottom",
} as const;

const SUBTITLES: Subtitle[] = [
	// Words one after another.
	{
		id: "plain",
		text: "hello big world",
		startTime: 1,
		endTime: 4,
		words: [
			{ text: "hello", startTime: 1, endTime: 2 },
			{ text: "big", startTime: 2, endTime: 3 },
			{ text: "world", startTime: 3, endTime: 4 },
		],
	},
	// Gaps between words, words shorter than any entrance, a word of no length, the caption's own colours and size.
	{
		id: "ragged",
		text: "so it is a go now",
		startTime: 10,
		endTime: 13,
		style: { ...STYLE, highlightColor: "#00ff88", upcomingColor: "#888888" },
		captionStyle: { font: { size: 64 } },
		words: [
			{ text: "so", startTime: 10.2, endTime: 10.25 },
			{ text: "it", startTime: 10.3, endTime: 10.42 },
			{ text: "is", startTime: 10.9, endTime: 11.6 },
			{ text: "a", startTime: 11.6, endTime: 11.6 },
			{ text: "go", startTime: 11.7, endTime: 11.71 },
			{ text: "now", startTime: 12.2, endTime: 12.9 },
		],
	},
	// A style with no highlight or upcoming colour, and one word.
	{
		id: "single",
		text: "wow",
		startTime: 0,
		endTime: 1,
		style: STYLE,
		words: [{ text: "wow", startTime: 0.25, endTime: 0.75 }],
	},
	// No word times: static text.
	{ id: "no-words", text: "no word times here", startTime: 5, endTime: 6 },
	{
		id: "empty-words",
		text: "no word times here",
		startTime: 5,
		endTime: 6,
		words: [],
	},
];

function sameFrame(
	mine: AnimatedCaptionFrame,
	theirs: AnimatedCaptionFrame,
	what: string,
) {
	assert.equal(mine.visible, theirs.visible, `${what} visible`);
	assert.equal(
		mine.segments.length,
		theirs.segments.length,
		`${what} segments`,
	);
	mine.segments.forEach((segment, i) => {
		const other = theirs.segments[i]!;
		const at = `${what} word ${i}`;
		assert.equal(segment.text, other.text, `${at} text`);
		assert.equal(segment.style, other.style, `${at} style`);
		assert.equal(segment.color, other.color, `${at} color`);
		for (const key of ["opacity", "scale", "offsetY", "offsetX"] as const) {
			const a = segment[key] ?? 0;
			const b = other[key] ?? 0;
			assert.ok(Math.abs(a - b) <= 1e-6, `${at} ${key}: ${a} is not ${b}`);
		}
	});
}

test("a spec for a built-in gives the frames the built-in gives, at every time", () => {
	let compared = 0;
	for (const [id, spec] of Object.entries(BUILT_IN_SPECS)) {
		const builtIn = getCaptionAnimation(id)!.render;
		withSpec(spec, (render) => {
			for (const subtitle of SUBTITLES) {
				// From before the caption to after it, in steps that land on the word times and between them.
				const steps = Math.round(
					(subtitle.endTime - subtitle.startTime + 1) * 200,
				);
				for (let step = 0; step <= steps; step++) {
					const time = subtitle.startTime - 0.5 + step / 200;
					sameFrame(
						render(subtitle, time),
						builtIn(subtitle, time),
						`${id} "${subtitle.id}" at ${time}`,
					);
					compared++;
				}
				// The word times themselves, exactly.
				for (const word of subtitle.words ?? []) {
					for (const time of [word.startTime, word.endTime]) {
						sameFrame(
							render(subtitle, time),
							builtIn(subtitle, time),
							`${id} "${subtitle.id}" at ${time}`,
						);
					}
				}
			}
		});
	}
	assert.ok(compared > 15_000, `${compared} frames compared`);
});

test("the built-in specs are not the same as each other", () => {
	// A guard on the test above: it would pass if every animation drew static text.
	const subtitle = SUBTITLES[0]!;
	const frames = Object.values(BUILT_IN_SPECS).map((spec) =>
		withSpec(spec, (render) =>
			JSON.stringify([render(subtitle, 1.5), render(subtitle, 2.05)]),
		),
	);
	assert.equal(new Set(frames).size, frames.length);
});

test("the function made from a spec is pure: the same subtitle and time give the same frame", () => {
	const spec: CaptionAnimationSpec = {
		show: "started",
		offsetUnit: "em",
		in: {
			duration: 0.4,
			easing: "easeOutBack",
			stagger: 0.05,
			tracks: { scale: from(0.6, 1), opacity: from(0, 1) },
		},
		out: {
			duration: 0.3,
			tracks: { opacity: from(1, 0), offsetY: from(0, 0.4) },
		},
		word: {
			in: {
				duration: 0.2,
				easing: "easeOutCubic",
				tracks: { offsetX: from(-0.3, 0) },
			},
			active: {
				duration: 0.15,
				tracks: {
					scale: [
						{ at: 0, value: 1 },
						{ at: 0.5, value: 1.3 },
						{ at: 1, value: 1.1 },
					],
				},
			},
			out: { duration: 0.5, tracks: { opacity: from(1, 0.6) } },
		},
		states: {
			active: { color: "#ffcc00" },
			spoken: { color: "upcoming-or-dim" },
		},
	};
	withSpec(spec, (render) => {
		const subtitle = Object.freeze({ ...SUBTITLES[1]! });
		const sweep = () => {
			const out: AnimatedCaptionFrame[] = [];
			for (let step = 0; step <= 400; step++)
				out.push(render(subtitle, 9.8 + step / 100));
			return out;
		};
		const first = sweep();
		// Out of order in between, so nothing can be remembered from the call before.
		render(subtitle, 12.3);
		render(SUBTITLES[0]!, 1.5);
		const once = render(subtitle, 11);
		assert.deepEqual(render(subtitle, 11), once);
		assert.deepEqual(sweep(), first);
		// A frame is the caller's own: changing one does not change the next.
		(once.segments as unknown[]).length = 0;
		assert.notEqual(render(subtitle, 11).segments.length, 0);
		for (const frame of first) {
			for (const segment of frame.segments) {
				for (const n of [
					segment.opacity,
					segment.scale,
					segment.offsetY,
					segment.offsetX ?? 0,
				]) {
					assert.ok(Number.isFinite(n));
				}
			}
		}
		// The subtitle was frozen: nothing wrote to it.
		assert.deepEqual(subtitle, SUBTITLES[1]);
	});
});

test("what the parts of a spec mean", () => {
	const subtitle = SUBTITLES[0]!;
	const near = (a: number | undefined, b: number, what: string) =>
		assert.ok(
			typeof a === "number" && Math.abs(a - b) <= 1e-9,
			`${what}: ${a} is not ${b}`,
		);

	// show: "started" leaves out the words still to come, and nothing is visible before the first.
	withSpec({ show: "started" }, (render) => {
		assert.deepEqual(render(subtitle, 0.9), { segments: [], visible: false });
		assert.deepEqual(
			render(subtitle, 2.5).segments.map((s) => [s.text, s.style]),
			[
				["hello", "normal"],
				["big", "active"],
			],
		);
	});

	// States: each with its own look; what is left out is at rest.
	withSpec(
		{
			states: {
				upcoming: { opacity: 0.4, color: "#abc" },
				active: {
					scale: 1.2,
					offsetX: 3,
					offsetY: -4,
					style: "highlighted",
					color: "highlight",
				},
				spoken: { opacity: 0.8, style: "active" },
			},
		},
		(render) => {
			assert.deepEqual(render(subtitle, 2.5).segments, [
				{ text: "hello", style: "active", opacity: 0.8, scale: 1, offsetY: 0 },
				{
					text: "big",
					style: "highlighted",
					opacity: 1,
					scale: 1.2,
					offsetY: -4,
					offsetX: 3,
					color: "#ffff00",
				},
				{
					text: "world",
					style: "normal",
					opacity: 0.4,
					scale: 1,
					offsetY: 0,
					color: "#abc",
				},
			]);
		},
	);

	// Colours come from the caption where it has them.
	const colours: CaptionAnimationSpec = {
		states: {
			upcoming: { color: "upcoming" },
			active: { color: "highlight" },
			spoken: { color: "upcoming-or-dim" },
		},
	};
	withSpec(colours, (render) => {
		assert.deepEqual(
			render(subtitle, 2.5).segments.map((s) => s.color),
			["rgba(255, 255, 255, 0.5)", "#ffff00", undefined],
		);
		assert.equal("color" in render(subtitle, 2.5).segments[2]!, false);
		const own: Subtitle = {
			...subtitle,
			style: { ...STYLE, highlightColor: "#111111", upcomingColor: "#222222" },
		};
		assert.deepEqual(
			render(own, 2.5).segments.map((s) => s.color),
			["#222222", "#111111", "#222222"],
		);
	});

	// word.in keeps its last values; word.active is only while the word is spoken, and no longer than
	// the word; word.out starts when the word has been spoken. An upcoming word has none of them.
	withSpec(
		{
			word: {
				in: {
					duration: 0.5,
					tracks: { offsetY: from(10, 0), opacity: from(0, 1) },
				},
				active: { duration: 4, tracks: { scale: from(1, 2) } },
				out: {
					duration: 0.5,
					tracks: { opacity: from(1, 0.5), scale: from(1, 0.5) },
				},
			},
		},
		(render) => {
			const [hello, big, world] = render(subtitle, 2.25).segments;
			near(hello!.opacity, 0.75, "spoken a quarter second ago");
			near(hello!.scale, 0.75, "spoken a quarter second ago");
			near(hello!.offsetY, 0, "its entrance is over");
			near(big!.opacity, 0.5, "half way in");
			near(big!.offsetY, 5, "half way in");
			near(
				big!.scale,
				1.25,
				"a quarter of the word, which is shorter than the phase",
			);
			assert.deepEqual(world, {
				text: "world",
				style: "normal",
				opacity: 1,
				scale: 1,
				offsetY: 0,
			});
			near(
				render(subtitle, 3.9).segments[0]!.opacity,
				0.5,
				"word.out keeps its last value",
			);
		},
	);

	// The caption's own in and out, one word after another; offsets in font sizes.
	withSpec(
		{
			offsetUnit: "em",
			in: {
				duration: 0.2,
				stagger: 0.1,
				tracks: { opacity: from(0, 1), offsetY: from(1, 0) },
			},
			out: { duration: 0.2, stagger: 0.1, tracks: { opacity: from(1, 0) } },
			states: { active: { offsetX: 0.25 } },
		},
		(render) => {
			const arriving = render(subtitle, 1.15).segments;
			near(arriving[0]!.opacity, 0.75, "first word");
			near(arriving[0]!.offsetY, 0.25 * 24, "a quarter of the default size");
			near(arriving[0]!.offsetX, 0.25 * 24, "the active word's own offset");
			near(
				arriving[1]!.opacity,
				0.25,
				"second word, a tenth of a second later",
			);
			near(arriving[2]!.opacity, 0, "third word");
			assert.deepEqual(
				render(subtitle, 2.5).segments.map((s) => s.opacity),
				[1, 1, 1],
			);
			// Leaving: the last word is gone at the end, the first a fifth of a second before.
			const leaving = render(subtitle, 3.75).segments;
			near(leaving[0]!.opacity, 0.25, "first word");
			near(leaving[1]!.opacity, 0.75, "second word");
			near(leaving[2]!.opacity, 1, "third word");
			assert.deepEqual(
				render(subtitle, 4).segments.map((s) => s.opacity),
				[0, 0, 0],
			);
			const big: Subtitle = {
				...subtitle,
				captionStyle: { font: { size: 80 } },
			};
			near(render(big, 1.15).segments[0]!.offsetY, 20, "a quarter of 80");
			// A caption with no word times is one segment, and still arrives and leaves.
			const whole = render(SUBTITLES[3]!, 5.1).segments;
			assert.equal(whole.length, 1);
			assert.equal(whole[0]!.text, "no word times here");
			near(whole[0]!.opacity, 0.5, "the whole text");
			near(whole[0]!.offsetY, 12, "the whole text");
		},
	);
});

test("a field the parser does not know, or a value of the wrong kind, is refused in one sentence", () => {
	const good = { show: "all" };
	const phase = { duration: 0.2, tracks: { opacity: from(0, 1) } };
	assert.equal(refusal(undefined), "The spec must be a JSON object.");
	assert.equal(refusal("pop"), "The spec must be a JSON object.");
	assert.equal(refusal([good]), "The spec must be a JSON object.");
	assert.equal(refusal(new Date()), "The spec must be a JSON object.");
	assert.equal(
		refusal({ ...good, in: { ...phase, duration: 1n } }),
		"The spec must be plain JSON.",
	);
	const loop: Record<string, unknown> = { ...good };
	loop.word = loop;
	assert.equal(refusal(loop), "The spec must be plain JSON.");

	const nothing =
		'The spec needs at least one of "show", "in", "out", "word" and "states".';
	assert.equal(refusal({}), nothing);
	assert.equal(refusal({ description: "Nothing", offsetUnit: "em" }), nothing);

	const unknown = '" is not a field a caption animation has.';
	assert.equal(refusal({ ...good, render: "x" }), `"render${unknown}`);
	assert.equal(refusal({ ...good, draw: {} }), `"draw${unknown}`);
	assert.equal(
		refusal(JSON.parse('{"__proto__": {}, "show": "all"}')),
		`"__proto__${unknown}`,
	);
	assert.equal(
		refusal({ in: { ...phase, unit: "word" } }),
		`"in.unit${unknown}`,
	);
	assert.equal(
		refusal({ word: { in: { ...phase, stagger: 0.1 } } }),
		`"word.in.stagger${unknown}`,
	);
	assert.equal(refusal({ word: { enter: phase } }), `"word.enter${unknown}`);
	assert.equal(
		refusal({ out: { duration: 1, tracks: { rotation: from(0, 90) } } }),
		`"out.tracks.rotation${unknown}`,
	);
	assert.equal(
		refusal({ out: { duration: 1, tracks: { blur: from(0, 9) } } }),
		`"out.tracks.blur${unknown}`,
	);
	assert.equal(
		refusal({
			in: {
				duration: 1,
				tracks: { scale: [{ at: 0, value: 1, ease: "linear" }] },
			},
		}),
		`"in.tracks.scale[0].ease${unknown}`,
	);
	assert.equal(refusal({ states: { past: {} } }), `"states.past${unknown}`);
	assert.equal(
		refusal({ states: { active: { rotation: 4 } } }),
		`"states.active.rotation${unknown}`,
	);

	assert.equal(
		refusal({ ...good, description: {} }),
		'"description" must be text of at most 200 characters.',
	);
	assert.equal(
		refusal({ ...good, description: "x".repeat(201) }),
		'"description" must be text of at most 200 characters.',
	);
	assert.equal(
		refusal({ show: "spoken" }),
		'"show" must be one of all, started, active.',
	);
	assert.equal(
		refusal({ ...good, offsetUnit: "%" }),
		'"offsetUnit" must be one of px, em.',
	);

	assert.equal(refusal({ in: 3 }), '"in" must be an object.');
	assert.equal(refusal({ out: [phase] }), '"out" must be an object.');
	assert.equal(refusal({ word: "in" }), '"word" must be an object.');
	assert.equal(
		refusal({ word: {} }),
		'"word" must have at least one of in, active and out.',
	);
	assert.equal(
		refusal({ word: { active: null } }),
		'"word.active" must be an object.',
	);
	assert.equal(refusal({ states: [] }), '"states" must be an object.');
	assert.equal(
		refusal({ states: {} }),
		'"states" must have at least one of upcoming, active and spoken.',
	);
	assert.equal(
		refusal({ states: { spoken: "dim" } }),
		'"states.spoken" must be an object.',
	);

	assert.equal(
		refusal({ in: { tracks: { opacity: from(0, 1) } } }),
		'"in.duration" must be a finite number.',
	);
	assert.equal(
		refusal({ in: { ...phase, duration: "1s" } }),
		'"in.duration" must be a finite number.',
	);
	assert.equal(
		refusal({ word: { out: { ...phase, duration: Number.NaN } } }),
		'"word.out.duration" must be a finite number.',
	);
	assert.equal(
		refusal({ out: { ...phase, stagger: Number.POSITIVE_INFINITY } }),
		'"out.stagger" must be a finite number.',
	);
	assert.equal(
		refusal({ in: { duration: 1 } }),
		'"in.tracks" must be an object.',
	);
	assert.equal(
		refusal({ in: { duration: 1, tracks: {} } }),
		'"in.tracks" must have at least one track.',
	);
	const easing =
		'" must be one of the editor\'s easing names, such as "easeOutCubic".';
	assert.equal(
		refusal({ in: { ...phase, easing: "spring" } }),
		`"in.easing${easing}`,
	);
	assert.equal(
		refusal({ in: { ...phase, easing: "constructor" } }),
		`"in.easing${easing}`,
	);
	assert.equal(
		refusal({
			word: {
				in: {
					duration: 1,
					tracks: {
						scale: [
							{ at: 0, value: 1 },
							{ at: 1, value: 2, easing: 4 },
						],
					},
				},
			},
		}),
		`"word.in.tracks.scale[1].easing${easing}`,
	);

	const list = '" must be a list of 1 to 32 keyframes.';
	assert.equal(
		refusal({ in: { duration: 1, tracks: { opacity: [] } } }),
		`"in.tracks.opacity${list}`,
	);
	assert.equal(
		refusal({ in: { duration: 1, tracks: { opacity: 0.5 } } }),
		`"in.tracks.opacity${list}`,
	);
	const many = (n: number) =>
		Array.from({ length: n }, (_, i) => ({ at: i / n, value: 1 }));
	assert.equal(
		refusal({
			word: { active: { duration: 1, tracks: { offsetY: many(33) } } },
		}),
		`"word.active.tracks.offsetY${list}`,
	);
	assert.equal(
		parseCaptionAnimationSpec({
			word: { active: { duration: 1, tracks: { offsetY: many(32) } } },
		}).ok,
		true,
	);

	assert.equal(
		refusal({ in: { duration: 1, tracks: { opacity: ["0"] } } }),
		'"in.tracks.opacity[0]" must be an object.',
	);
	assert.equal(
		refusal({ in: { duration: 1, tracks: { opacity: [{ value: 1 }] } } }),
		'"in.tracks.opacity[0].at" must be a finite number.',
	);
	assert.equal(
		refusal({
			in: { duration: 1, tracks: { opacity: [{ at: 0, value: "1" }] } },
		}),
		'"in.tracks.opacity[0].value" must be a finite number.',
	);
	const order =
		'"in.tracks.offsetX[1].at" must be greater than the keyframe before it.';
	assert.equal(
		refusal({
			in: {
				duration: 1,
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
				duration: 1,
				tracks: {
					offsetX: [
						{ at: 0.5, value: 1 },
						{ at: 0.1, value: 2 },
					],
				},
			},
		}),
		order,
	);

	assert.equal(
		refusal({ states: { active: { opacity: "1" } } }),
		'"states.active.opacity" must be a finite number.',
	);
	assert.equal(
		refusal({ states: { active: { scale: Number.NaN } } }),
		'"states.active.scale" must be a finite number.',
	);
	assert.equal(
		refusal({ states: { upcoming: { offsetX: null } } }),
		'"states.upcoming.offsetX" must be a finite number.',
	);
	assert.equal(
		refusal({ states: { spoken: { offsetY: [] } } }),
		'"states.spoken.offsetY" must be a finite number.',
	);
	assert.equal(
		refusal({ states: { active: { style: "bold" } } }),
		'"states.active.style" must be one of normal, highlighted, hidden, active.',
	);
	const colour =
		'"states.active.color" must be highlight, upcoming, upcoming-or-dim or a hex colour such as #ffcc00.';
	for (const bad of [
		"red",
		"rgb(1,2,3)",
		"#12",
		"#12345",
		"#gggggg",
		"url(x)",
		"linear-gradient(red, blue)",
		"",
		7,
		null,
	]) {
		assert.equal(refusal({ states: { active: { color: bad } } }), colour);
	}
	for (const fine of [
		"#abc",
		"#abcd",
		"#A1B2C3",
		"#a1b2c3d4",
		"highlight",
		"upcoming",
		"upcoming-or-dim",
	]) {
		assert.equal(
			parseCaptionAnimationSpec({ states: { active: { color: fine } } }).ok,
			true,
			fine,
		);
	}
});

test("a spec is at most 8 KB", () => {
	const track = Array.from({ length: 32 }, (_, i) => ({
		at: i / 32,
		value: 0.123456789,
		easing: "easeInOutElastic",
	}));
	const tracks = {
		opacity: track,
		scale: track,
		offsetX: track,
		offsetY: track,
	};
	const big = { in: { duration: 1, tracks }, out: { duration: 1, tracks } };
	assert.ok(JSON.stringify(big).length > 8192);
	assert.equal(refusal(big), "The spec must be at most 8 KB of JSON.");
	assert.equal(
		parseCaptionAnimationSpec({
			in: {
				duration: 1,
				tracks: { opacity: track, scale: track, offsetX: track },
			},
		}).ok,
		true,
	);
	// Bytes, not characters: under 8192 characters and over 8192 bytes.
	const sized = (n: number) => ({
		description: "é".repeat(200),
		in: {
			duration: 1,
			tracks: { opacity: track, scale: track, offsetX: track },
		},
		out: { duration: 1, tracks: { opacity: track.slice(0, n) } },
	});
	let frames = 1;
	while (JSON.stringify(sized(frames + 1)).length <= 8192) frames++;
	const wide = sized(frames);
	const json = JSON.stringify(wide);
	assert.ok(
		json.length <= 8192 && new TextEncoder().encode(json).length > 8192,
		`${json.length} characters`,
	);
	assert.equal(refusal(wide), "The spec must be at most 8 KB of JSON.");
	assert.equal(
		parseCaptionAnimationSpec({ ...wide, description: "e".repeat(200) }).ok,
		true,
	);
});

test("a number outside its range is brought into it", () => {
	const tracks = {
		opacity: [
			{ at: -2, value: -1 },
			{ at: 3, value: 2 },
		],
		scale: from(-1, 99),
		offsetX: from(-1e6, 1e6),
		offsetY: from(-2001, 2001),
	};
	const state = { opacity: 5, scale: 50, offsetX: -1e6, offsetY: 1e6 };
	const inRange = {
		opacity: from(0, 1),
		scale: from(0, 10),
		offsetX: from(-2000, 2000),
		offsetY: from(-2000, 2000),
	};
	assert.deepEqual(
		parsed({
			in: { duration: 0, stagger: -1, tracks },
			out: { duration: 99, stagger: 9, tracks },
			word: { active: { duration: -5, tracks } },
			states: { active: state, upcoming: { opacity: -1, scale: -1 } },
		}),
		{
			in: { duration: 0.01, stagger: 0, tracks: inRange },
			out: { duration: 10, stagger: 2, tracks: inRange },
			word: { active: { duration: 0.01, tracks: inRange } },
			states: {
				upcoming: { opacity: 0, scale: 0 },
				active: { opacity: 1, scale: 10, offsetX: -2000, offsetY: 2000 },
			},
		},
	);
	// In font sizes the offsets have a range of their own.
	assert.deepEqual(
		parsed({
			offsetUnit: "em",
			word: { in: { duration: 1, tracks } },
			states: { spoken: state },
		}),
		{
			offsetUnit: "em",
			word: {
				in: {
					duration: 1,
					tracks: {
						...inRange,
						offsetX: from(-50, 50),
						offsetY: from(-50, 50),
					},
				},
			},
			states: { spoken: { opacity: 1, scale: 10, offsetX: -50, offsetY: 50 } },
		},
	);
});

test("a good spec comes back as a copy, and parsing it again changes nothing", () => {
	const raw = {
		description: "Words rise as they are spoken",
		show: "started",
		offsetUnit: "em",
		in: {
			duration: 0.3,
			easing: "easeOutBack",
			stagger: 0.04,
			tracks: { scale: from(0.8, 1) },
		},
		out: { duration: 0.2, tracks: { opacity: from(1, 0) } },
		word: {
			in: {
				duration: 0.25,
				easing: "easeOutCubic",
				tracks: { opacity: from(0, 1), offsetY: from(0.5, 0) },
			},
			active: {
				duration: 0.2,
				tracks: {
					scale: [
						{ at: 0, value: 1 },
						{ at: 1, value: 1.1, easing: "easeOutBack" },
					],
				},
			},
			out: { duration: 0.4, tracks: { opacity: from(1, 0.7) } },
		},
		states: {
			upcoming: { style: "hidden", opacity: 0 },
			active: { color: "highlight", style: "active" },
			spoken: { color: "#ffffffcc" },
		},
	};
	const before = JSON.stringify(raw);
	const spec = parsed(raw);
	assert.deepEqual(spec, raw);
	assert.notEqual(spec, raw);
	assert.notEqual(spec.word?.in?.tracks.opacity, raw.word.in.tracks.opacity);
	assert.equal(JSON.stringify(raw), before);
	assert.deepEqual(parsed(spec), spec);
	// Through JSON and back, as it comes from a plugin.json.
	assert.deepEqual(parsed(JSON.parse(JSON.stringify(spec))), spec);
	// Every built-in's spec is one the parser takes as it is.
	for (const builtIn of Object.values(BUILT_IN_SPECS))
		assert.deepEqual(parsed(builtIn), builtIn);
});

test("a spec is registered like any animation, and the function returned takes it out", () => {
	const subtitle: Subtitle = {
		...SUBTITLES[0]!,
		animationStyle: "plugin-acme-tools/rise" as never,
	};
	const before = listCaptionAnimations().length;
	const STATIC = {
		segments: [
			{
				text: "hello big world",
				style: "normal",
				opacity: 1,
				scale: 1,
				offsetY: 0,
			},
		],
		visible: true,
	};
	// Not registered: static text.
	assert.deepEqual(renderAnimatedCaption(subtitle, 2.5), STATIC);

	const remove = registerCaptionAnimationSpec(
		"plugin-acme-tools/rise",
		"Rise",
		BUILT_IN_SPECS.slide!,
	);
	const animation = getCaptionAnimation("plugin-acme-tools/rise");
	assert.equal(animation?.label, "Rise");
	assert.equal(animation?.draw, undefined);
	assert.equal(listCaptionAnimations().length, before + 1);
	assert.equal(listCaptionAnimations().at(-1), animation);
	// The renderer the preview and the export both ask draws it.
	assert.deepEqual(
		renderAnimatedCaption(subtitle, 2.5).segments.map((s) => [
			s.text,
			s.style,
			s.opacity,
		]),
		[
			["hello", "normal", 1],
			["big", "active", 1],
			["world", "hidden", 0],
		],
	);
	assert.deepEqual(renderAnimatedCaption(subtitle, 9), {
		segments: [],
		visible: false,
	});

	// The id is taken while it is registered.
	assert.throws(
		() =>
			registerCaptionAnimationSpec(
				"plugin-acme-tools/rise",
				"Rise",
				BUILT_IN_SPECS.fade!,
			),
		/Caption animation "plugin-acme-tools\/rise" is already registered\./,
	);

	remove();
	assert.equal(getCaptionAnimation("plugin-acme-tools/rise"), undefined);
	assert.equal(listCaptionAnimations().length, before);
	assert.deepEqual(renderAnimatedCaption(subtitle, 2.5), STATIC);
	// Again is nothing, and it does not take out what another registered under the id since.
	remove();
	const other = {
		id: "plugin-acme-tools/rise",
		label: "Other",
		render: () => ({ segments: [], visible: false }),
	};
	registerCaptionAnimation(other);
	remove();
	assert.equal(getCaptionAnimation("plugin-acme-tools/rise"), other);
	assert.equal(unregisterCaptionAnimation("plugin-acme-tools/rise"), true);
	assert.equal(listCaptionAnimations().length, before);
});

test("registering refuses what the registry refuses, and a spec the parser refuses", () => {
	const spec = BUILT_IN_SPECS.fade!;
	const before = listCaptionAnimations().length;
	assert.throws(
		() => registerCaptionAnimationSpec("rise", "Rise", spec),
		/Caption animation id "rise" must look like owner\/name\./,
	);
	assert.throws(
		() => registerCaptionAnimationSpec("fade", "Fade", spec),
		/Caption animation id "fade" must look like owner\/name\./,
	);
	assert.throws(
		() => registerCaptionAnimationSpec("acme/rise", "", spec),
		/Caption animation "acme\/rise" needs a label\./,
	);
	assert.throws(
		() => registerCaptionAnimationSpec("acme/rise", "Rise", { word: {} }),
		{
			message:
				'Caption animation "acme/rise" has a spec that cannot be used: "word" must have at least one of in, active and out.',
		},
	);
	assert.throws(
		() =>
			registerCaptionAnimationSpec("acme/rise", "Rise", {
				...spec,
				render: () => null,
			} as unknown as CaptionAnimationSpec),
		{
			message:
				'Caption animation "acme/rise" has a spec that cannot be used: "render" is not a field a caption animation has.',
		},
	);
	assert.throws(
		() =>
			registerCaptionAnimationSpec(
				"acme/rise",
				"Rise",
				null as unknown as CaptionAnimationSpec,
			),
		/The spec must be a JSON object\./,
	);
	assert.equal(listCaptionAnimations().length, before);

	// What is registered is the checked copy: a number out of range is in range when drawn,
	// and changing the object afterwards changes nothing.
	const loose = { states: { active: { opacity: 7, scale: 3 } } };
	const remove = registerCaptionAnimationSpec("acme/rise", "Rise", loose);
	const render = getCaptionAnimation("acme/rise")!.render;
	assert.equal(render(SUBTITLES[0]!, 1.5).segments[0]!.opacity, 1);
	loose.states.active.scale = 9;
	assert.equal(render(SUBTITLES[0]!, 1.5).segments[0]!.scale, 3);
	remove();
});

console.log(`\n${passed} passed`);
