/**
 * Default sound per kind: one SFX per enter and exit, none when off, all on
 * the SFX track, gain follows the Look.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SFX_LIBRARY } from "../lib/ai-director/sfx";
import { compileMotion, ENTER, EXIT, lookStyle, LOOKS, normalizeMotion, type MotionContext } from "../lib/template/components/motion";
import { SFX_TRACK_NAME, sfxForEnter, sfxForExit, soundsForMotion } from "../lib/template/components/motion-sound";

const CTX: MotionContext = {
	ratio: "16:9",
	canvasWidth: 1920,
	canvasHeight: 1080,
	clip: { kind: "video", start: 2, duration: 4 },
};

test("one SFX per enter and exit, all on the SFX track", () => {
	for (const enter of ENTER) {
		for (const exit of EXIT) {
			const m = compileMotion({ enter, exit, emphasis: "none" }, CTX);
			// A fade comes and goes quietly; every other enter and exit has a sound.
			const expected = sfxForEnter(enter).length + (sfxForExit(exit) ? 1 : 0);
			assert.equal(m.sounds.length, expected, `${enter}/${exit}`);
			for (const s of m.sounds) {
				assert.equal(s.track, SFX_TRACK_NAME);
				assert.ok(s.sfx in SFX_LIBRARY, `${s.sfx} is in the library`);
				assert.ok(s.at >= 0 && s.at <= m.clipDuration);
			}
		}
	}
});

test("none when sound is off on the clip or the project", () => {
	assert.deepEqual(compileMotion({ sound: false }, CTX).sounds, []);
	assert.deepEqual(compileMotion({}, { ...CTX, soundsEnabled: false }).sounds, []);
	assert.deepEqual(soundsForMotion(normalizeMotion({ sound: false }), { enterSec: 0.5, exitAt: 3 }), []);
});

test("gain follows the Look", () => {
	for (const look of LOOKS) {
		const m = compileMotion({ enter: "fly-left", exit: "none" }, { ...CTX, look });
		assert.equal(m.sounds[0]?.gainDb, lookStyle(look).sfxGainDb, look);
	}
	assert.ok(lookStyle("corporate").sfxGainDb < lookStyle("clean").sfxGainDb);
	assert.ok(lookStyle("punchy").sfxGainDb > lookStyle("clean").sfxGainDb);
});

test("kinds have their own sounds: riser + hit on a chapter card, tick-up on a counter", () => {
	assert.deepEqual(sfxForEnter("none", "chapter_card"), ["riser", "hit"]);
	assert.deepEqual(sfxForEnter("pop", "number_counter"), ["tick"]);
	assert.deepEqual(sfxForEnter("fly-left", "media_swap"), ["swish"]);
	assert.deepEqual(sfxForEnter("fly-left", "step_list"), ["click"]);
	assert.deepEqual(sfxForEnter("none", "sparkle"), ["shimmer"]);
	assert.deepEqual(sfxForEnter("fly-left"), ["whoosh"]);
	assert.deepEqual(sfxForEnter("pop"), ["pop"]);
	assert.equal(sfxForExit("fly-back"), "whoosh");
	const card = compileMotion({}, { ...CTX, kind: "chapter_card" });
	assert.equal(card.sounds.filter((s) => s.sfx === "riser").length, 1);
	assert.equal(card.sounds.filter((s) => s.sfx === "hit").length, 1);
	assert.ok(card.sounds.find((s) => s.sfx === "riser")!.at <= card.sounds.find((s) => s.sfx === "hit")!.at);
});

test("every library sound ships as a file under public/sfx", () => {
	for (const [name, entry] of Object.entries(SFX_LIBRARY)) {
		assert.ok(existsSync(join(process.cwd(), "public", entry.path)), `${name} → ${entry.path}`);
		assert.ok(entry.durationSec > 0);
	}
});
