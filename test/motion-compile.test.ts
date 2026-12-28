/**
 * Motion model: every enter × rest × exit compiles without NaN and rests inside
 * the canvas; orbit never crosses the face box; follow emits a track request;
 * speed scales durations only; Looks differ and brand colours win; pip-tr on
 * 9:16 resolves above the face; beat snap moves an enter at most 250 ms and
 * never past its anchor word.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { BRAND_LOOKS, parseBrandGuide } from "../lib/pipeline/brand-guide";
import {
	BEAT_SNAP_WINDOW_SEC,
	compileMotion,
	ENTER,
	EXIT,
	FACE_INFLATE,
	inflateFace,
	LEAD_IN_SEC,
	LOOKS,
	lookStyle,
	MOTION_DEFAULTS,
	type MotionContext,
	motionForLook,
	normalizeMotion,
	positionAt,
	REST,
	resolveRest,
	restBoundsOf,
	restZone,
	snapToBeat,
} from "../lib/template/components/motion";
import { CAPTION_BAND_TOP } from "../lib/template/components/catalog";
import { COMPONENT_RATIOS } from "../lib/template/components/types";

const LANDSCAPE: MotionContext = {
	ratio: "16:9",
	canvasWidth: 1920,
	canvasHeight: 1080,
	clip: { kind: "video", start: 4, duration: 5 },
	face: { x: 0.4, y: 0.18, w: 0.2, h: 0.4 },
};

function finiteDeep(value: unknown, path = "root"): void {
	if (typeof value === "number") {
		assert.ok(Number.isFinite(value), `${path} is ${value}`);
	} else if (Array.isArray(value)) {
		value.forEach((v, i) => finiteDeep(v, `${path}[${i}]`));
	} else if (value && typeof value === "object") {
		for (const [k, v] of Object.entries(value)) finiteDeep(v, `${path}.${k}`);
	}
}

test("every enter × rest × exit compiles without NaN and rests inside the canvas", () => {
	for (const ratio of COMPONENT_RATIOS) {
		const portrait = ratio === "9:16" || ratio === "4:5";
		const W = portrait ? 1080 : ratio === "1:1" ? 1080 : 1920;
		const H = portrait ? (ratio === "9:16" ? 1920 : 1350) : 1080;
		for (const enter of ENTER) {
			for (const rest of REST) {
				for (const exit of EXIT) {
					const m = compileMotion(
						{ enter, rest, exit },
						{ ...LANDSCAPE, ratio, canvasWidth: W, canvasHeight: H, face: null },
					);
					finiteDeep(m, `${ratio} ${enter}/${rest}/${exit}`);
					const b = restBoundsOf(m, W, H);
					assert.ok(b.x >= -1e-6 && b.y >= -1e-6, `${ratio} ${rest} rest starts inside`);
					assert.ok(b.x + b.w <= 1 + 1e-6 && b.y + b.h <= 1 + 1e-6, `${ratio} ${rest} rest ends inside`);
					// At the end of the enter the clip sits on its rest centre.
					const at = positionAt(m, m.timing.enter + 0.001);
					const cx = m.props.rect.x + m.props.rect.width / 2;
					const cy = m.props.rect.y + m.props.rect.height / 2;
					assert.ok(Math.abs(at.x - cx) < 2 && Math.abs(at.y - cy) < 2, `${ratio} ${enter}/${rest} settles at rest`);
					assert.ok(m.keyframes.every((k) => k.time >= 0 && k.time <= m.clipDuration + 1e-6));
				}
			}
		}
	}
});

test("orbit never crosses the inflated face box", () => {
	for (const face of [
		{ x: 0.4, y: 0.18, w: 0.2, h: 0.4 },
		{ x: 0.02, y: 0.1, w: 0.25, h: 0.45 },
		{ x: 0.7, y: 0.3, w: 0.28, h: 0.5 },
	]) {
		for (const rest of ["pip-tl", "pip-tr", "pip-bl", "pip-br", "left", "right"] as const) {
			const m = compileMotion({ enter: "orbit", rest }, { ...LANDSCAPE, face });
			assert.ok(m.path, "orbit has a path");
			const box = inflateFace(face);
			for (let t = 0; t <= m.timing.enter; t += 0.02) {
				const p = positionAt(m, t);
				const fx = p.x / 1920;
				const fy = p.y / 1080;
				const inside = fx > box.x && fx < box.x + box.w && fy > box.y && fy < box.y + box.h;
				assert.ok(!inside, `orbit to ${rest} crosses the face at t=${t.toFixed(2)} (${fx.toFixed(2)},${fy.toFixed(2)})`);
			}
		}
	}
	assert.equal(FACE_INFLATE, 0.15);
});

test("follow emits a track request instead of a fixed rest", () => {
	const m = compileMotion({ follow: "hand", rest: "pip-tr" }, LANDSCAPE);
	assert.deepEqual(m.follow?.target, "hand");
	assert.ok(m.follow && Number.isFinite(m.follow.offset.x));
	const fixed = compileMotion({ rest: "pip-tr" }, LANDSCAPE);
	assert.equal(fixed.follow, undefined);
});

test("speed scales durations only", () => {
	const slow = compileMotion({ speed: "slow", enter: "fly-left", exit: "fly-back" }, LANDSCAPE);
	const fast = compileMotion({ speed: "fast", enter: "fly-left", exit: "fly-back" }, LANDSCAPE);
	assert.ok(slow.timing.enter > fast.timing.enter);
	assert.ok(slow.timing.exit > fast.timing.exit);
	assert.deepEqual(slow.props.rect, fast.props.rect);
	assert.deepEqual(slow.restZone, fast.restZone);
	assert.equal(slow.clipStart, fast.clipStart);
	assert.equal(slow.clipDuration, fast.clipDuration);
});

test("each Look produces a distinct spec; brand colours override the frame colour", () => {
	const specs = LOOKS.map((look) => JSON.stringify(motionForLook(look)));
	assert.equal(new Set(specs).size, LOOKS.length);
	assert.deepEqual([...LOOKS], [...BRAND_LOOKS]);
	const plain = lookStyle("punchy");
	const branded = lookStyle("punchy", parseBrandGuide({ colors: { accent: "#ff0000", secondary: "#00ff00" }, fonts: { heading: { family: "Inter", weight: 800 } } }));
	assert.equal(branded.accentColor, "#ff0000");
	assert.equal(branded.frameColor, "#00ff00");
	assert.equal(branded.captions.highlightColor, "#ff0000");
	assert.notEqual(plain.accentColor, branded.accentColor);
	assert.equal(lookStyle("corporate").sfxGainDb, -18);
	assert.equal(lookStyle("punchy").sfxGainDb, -9);
	// A kind keeps the knobs that define it in every Look.
	for (const look of LOOKS) {
		assert.equal(motionForLook(look, "orbit_clip").enter, "orbit");
		assert.equal(motionForLook(look, "phone_frame").frame, "phone");
	}
	// The brand guide stores a look.
	assert.equal(parseBrandGuide({ look: "cinematic" }).look, "cinematic");
	assert.equal(parseBrandGuide({ look: "loud" }).look, undefined);
});

test("pip-tr resolves above the face on 9:16 and stays off the caption band", () => {
	const m = compileMotion(
		{ rest: "pip-tr" },
		{ ...LANDSCAPE, ratio: "9:16", canvasWidth: 1080, canvasHeight: 1920, face: { x: 0.3, y: 0.3, w: 0.4, h: 0.35 } },
	);
	assert.ok(m.restZone.y + m.restZone.h <= 0.3, `rest ends at ${m.restZone.y + m.restZone.h}, above the face`);
	const bottom = restZone("pip-br", "9:16");
	assert.ok(bottom.y + bottom.h <= CAPTION_BAND_TOP + 1e-6, "pip-b* stays above the caption band");
	// Every portrait rest sits inside the centre ~80 %.
	for (const rest of REST) {
		if (rest === "full") continue;
		const z = restZone(rest, "9:16");
		assert.ok(z.x >= 0.1 - 1e-6 && z.x + z.w <= 0.9 + 1e-6, `${rest} inside the safe area`);
	}
	// On 16:9 a pip corner is a corner.
	const land = restZone("pip-tr", "16:9");
	assert.ok(land.x > 0.5 && land.y < 0.1);
});

test("a rest that covers the face moves to the free side, then top, then bottom", () => {
	const face = { x: 0.6, y: 0.05, w: 0.35, h: 0.5 };
	const moved = resolveRest("pip-tr", "16:9", face);
	assert.ok(moved.moved);
	assert.equal(moved.rest, "pip-tl", "mirror onto the free side");
	const kept = resolveRest("pip-tr", "16:9", face, { avoidFace: false });
	assert.ok(!kept.moved);
	const center = resolveRest("center", "16:9", { x: 0.3, y: 0.2, w: 0.4, h: 0.6 });
	assert.ok(!center.moved, "center is never moved");
});

test("beat snap moves an enter at most 250 ms and never past its anchor word", () => {
	assert.equal(BEAT_SNAP_WINDOW_SEC, 0.25);
	assert.deepEqual(snapToBeat(4, [3.9, 5.5]), { start: 3.9, shift: -0.1 });
	assert.deepEqual(snapToBeat(4, [4.4]), { start: 4, shift: 0 });
	assert.deepEqual(snapToBeat(4, [4.2], { start: 4.1, end: 4.5 }), { start: 4, shift: 0 }, "a beat after the word is skipped");
	assert.deepEqual(snapToBeat(4, [3.85, 4.2], { start: 4.1, end: 4.5 }), { start: 3.85, shift: -0.15 });
	const m = compileMotion({}, { ...LANDSCAPE, beats: [3.6, 4.0, 4.4], anchorWord: { start: 4, end: 4.3 } });
	assert.equal(LEAD_IN_SEC, 0.25);
	assert.ok(Math.abs(m.beatShift) <= 0.25);
	assert.ok(m.clipStart <= 4, "the clip is up by its word");
	const off = compileMotion({ snapToBeat: false }, { ...LANDSCAPE, beats: [3.6] });
	assert.equal(off.beatShift, 0);
	assert.equal(off.clipStart, 4 - LEAD_IN_SEC);
});

test("normalizeMotion fills from the defaults and drops unknown values", () => {
	const spec = normalizeMotion({ enter: "pop", rest: "nowhere" as never, follow: "face" });
	assert.equal(spec.enter, "pop");
	assert.equal(spec.rest, MOTION_DEFAULTS.rest);
	assert.equal(spec.follow, "face");
	assert.equal(spec.shadow, true);
});

test("frames become masks and props; shadows follow the Look; tilt3d sets a 3D pose", () => {
	const phone = compileMotion({ frame: "phone", emphasis: "tilt3d" }, LANDSCAPE);
	assert.equal(phone.mask?.shape, "rounded");
	assert.equal(phone.props.frame?.frame, "phone");
	assert.ok(phone.props.rect.height > phone.props.rect.width, "a phone is tall");
	assert.ok(phone.props.perspective && phone.props.rotateY);
	const circle = compileMotion({ frame: "circle" }, LANDSCAPE);
	assert.equal(circle.mask?.shape, "circle");
	assert.equal(Math.round(circle.props.rect.width), Math.round(circle.props.rect.height));
	const none = compileMotion({ shadow: false, frame: "none" }, LANDSCAPE);
	assert.equal(none.props.shadow, undefined);
	assert.equal(none.mask, undefined);
	const text = compileMotion({ frame: "pill" }, { ...LANDSCAPE, clip: { kind: "text", start: 1, duration: 2 } });
	assert.equal(text.mask, undefined, "text is not masked");
	assert.equal(text.props.frame?.frame, "pill");
});

test("a Look's own frame goes round a picture; words and shapes have one only when it is asked for", () => {
	for (const look of LOOKS) {
		for (const kind of [undefined, "callout_box", "quote_card", "cycle"]) {
			for (const clip of ["text", "shape"] as const) {
				const words = compileMotion({ enter: "pop" }, { ...LANDSCAPE, look, kind, clip: { kind: clip, start: 1, duration: 2 } });
				assert.equal(words.props.frame, undefined, `${clip} of ${kind} in ${look}`);
				assert.equal(words.spec.frame, "none");
			}
		}
		assert.ok(compileMotion({ enter: "pop" }, { ...LANDSCAPE, look }).props.frame, `a picture in ${look}`);
	}
});
