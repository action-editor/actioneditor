/**
 * A presenter overlay is supposed to sit over the footage. It did not: the bake
 * goes through `MediaRecorder`, whose WebM has no alpha channel, so the cutout
 * was thrown away and the editor covered for it by painting the presenter onto a
 * solid colour card. That card is what shipped in every export — a rectangle
 * behind the presenter, in a product whose whole point is compositing.
 *
 * The fix carries the alpha as pixels: each baked frame is colour on top, matte
 * below. These tests pin the arithmetic (it has to survive a round trip
 * exactly), that both the bake and both decoders agree on the layout, and that
 * the flag saying "this file is packed" survives a save and reload — because a
 * decoder that misses that flag draws the matte as if it were picture, which is
 * worse than the bug it replaced.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	ALPHA_MATTE_PACKING,
	looksPacked,
	packAlphaMatte,
	packedMatteSize,
	unpackAlphaMatte,
	unpackedMatteSize,
} from "../packages/actioneditor-core/src/video/alpha-matte";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

/** A 2x2 frame: opaque red, half-transparent green, clear blue, opaque white. */
function sample(): Uint8ClampedArray {
	return new Uint8ClampedArray([
		255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 0, 255, 255, 255, 255,
	]);
}

test("a frame survives the round trip byte for byte", () => {
	const original = sample();
	const packed = packAlphaMatte(original, 2, 2);
	const back = unpackAlphaMatte(packed, 2, 2);
	assert.deepEqual(
		Array.from(back),
		Array.from(original),
		"anything lost here shows up as a halo around the presenter",
	);
});

test("the packed frame is twice as tall and fully opaque", () => {
	const packed = packAlphaMatte(sample(), 2, 2);
	assert.deepEqual(packedMatteSize(2, 2), { width: 2, height: 4 });
	assert.equal(packed.length, 2 * 4 * 4);
	for (let i = 3; i < packed.length; i += 4) {
		assert.equal(
			packed[i],
			255,
			"an encoder that drops alpha must have nothing to drop",
		);
	}
});

test("the matte half is the alpha, greyscale", () => {
	const packed = packAlphaMatte(sample(), 2, 2);
	const matte = packed.slice(2 * 2 * 4);
	// Source alphas were 255, 128, 0, 255.
	assert.deepEqual(
		[matte[0], matte[4], matte[8], matte[12]],
		[255, 128, 0, 255],
	);
	for (let i = 0; i < matte.length; i += 4) {
		assert.equal(matte[i], matte[i + 1], "R and G must agree");
		assert.equal(matte[i], matte[i + 2], "R and B must agree");
	}
});

test("colour is kept straight, not multiplied by its own alpha", () => {
	// Premultiplied colour would store this pixel's green as 128 and need a
	// division to recover, which quantises exactly where it is visible: the soft
	// edge of a hairline.
	const packed = packAlphaMatte(sample(), 2, 2);
	assert.equal(packed[4 + 1], 255, "the half-transparent green stays 255");
	// And a fully transparent pixel keeps its colour rather than going black,
	// so a transparent edge does not darken when it is later blended.
	assert.equal(packed[8 + 2], 255, "the clear blue keeps its blue");
});

test("sizes invert each other", () => {
	const packed = packedMatteSize(512, 512);
	assert.deepEqual(unpackedMatteSize(packed.width, packed.height), {
		width: 512,
		height: 512,
	});
});

test("a frame that cannot be packed is recognised as such", () => {
	assert.equal(looksPacked(512, 1024), true);
	assert.equal(
		looksPacked(512, 513),
		false,
		"an odd height cannot split into two halves",
	);
	assert.equal(looksPacked(0, 0), false);
	assert.equal(
		looksPacked(512, 512, { width: 512, height: 512 }),
		false,
		"an unpacked frame flagged as packed must not be sliced in half",
	);
	assert.equal(looksPacked(512, 1024, { width: 512, height: 512 }), true);
});

test("a short buffer is refused rather than read past", () => {
	assert.throws(() => packAlphaMatte(new Uint8ClampedArray(4), 2, 2));
	assert.throws(() => unpackAlphaMatte(new Uint8ClampedArray(16), 2, 2));
});

test("both bakes record the packed canvas, not the presenter's", () => {
	const avatar = read("lib/video-template/avatar.ts");
	const talking = read("lib/video-template/talking-object.ts");

	assert.match(
		avatar,
		/captureSource: HTMLCanvasElement = packer\?\.canvas/,
		"the avatar bake has to record the packed surface",
	);
	assert.match(
		talking,
		/canvas: packer\?\.canvas \?\? canvas/,
		"so does the talking-object bake",
	);
	for (const [name, src] of [
		["avatar", avatar],
		["talking-object", talking],
	] as const) {
		assert.match(
			src,
			/alphaPacking: ALPHA_MATTE_PACKING/,
			`${name} has to report that its output is packed, or nothing unpacks it`,
		);
	}

	// A card painted behind the presenter fills in the very alpha the packing
	// exists to carry, so the two must be mutually exclusive.
	assert.match(
		talking,
		/background: packer \? undefined : opts\.background/,
		"the talking-object bake must not paint a card under a packed frame",
	);
	assert.match(
		avatar,
		/const useCard =\s*\n?\s*!packer &&/,
		"the avatar bake must only use a card when it could not pack",
	);
});

test("neither bake waits for a frame nobody is going to paint", () => {
	// `editor_add_presenter` reported 35% for minutes on the headless worker and
	// never finished. The talking-object bake stepped its loop with
	// requestAnimationFrame, which an uncomposited page never calls, and the
	// progress heartbeat around it was busy telling the relay's stall watchdog that
	// all was well. Both bakes now go through one recorder that ticks on a timer.
	const recorder = read("lib/video-template/bake-recorder.ts");
	assert.match(recorder, /setTimeout\(tick, frameDuration\)/);
	// Called, not merely named: the module comment explains what it replaced.
	assert.doesNotMatch(recorder, /requestAnimationFrame\(/);
	for (const [name, path] of [
		["avatar", "lib/video-template/avatar.ts"],
		["talking-object", "lib/video-template/talking-object.ts"],
	] as const) {
		const src = read(path);
		assert.match(src, /recordCanvasBake\(/, `the ${name} bake must use the shared recorder`);
		assert.doesNotMatch(
			src,
			/requestAnimationFrame\(/,
			`the ${name} bake must not depend on the page being composited`,
		);
	}

	// A recorder that never flushes would hang just as thoroughly as the old loop,
	// and the chunks already collected are a usable video.
	assert.match(recorder, /Promise\.race\(\[\s*flushed,/);
});

test("the presenter says which stage it is in", () => {
	// One unchanging "baking…" is indistinguishable from a hang to whoever is
	// waiting on the job, which is the other half of the same bug report.
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const presenter = ops.slice(
		ops.indexOf("history.beginGroup(`Add ${mode} presenter`)"),
	);
	for (const stage of ["character", "voice", "bake", "upload"]) {
		assert.ok(
			presenter.includes(`${stage}:`),
			`the presenter op has to map the ${stage} stage onto a percentage`,
		);
	}

	// The heartbeat re-emits the newest report rather than its own opening line, or
	// the bar would snap back to 35% every twelve seconds.
	assert.match(ops, /const inner: Report = \(p\) => \{\s*\n\s*latest = p;/);
	assert.match(ops, /message: `\$\{latest\.message\} \(\$\{secs\}s elapsed\)`/);

	// And the one unbounded step inside the bake — a 1GB LLM drawing the character
	// — falls back to the deterministic shape instead of waiting forever.
	assert.match(
		read("lib/video-template/talking-object.ts"),
		/timeoutMs: AI_BODY_BUDGET_MS/,
	);
	assert.match(read("lib/video-template/svg-generator.ts"), /const bounded = async/);
});

test("the export unpacks before compositing", () => {
	const engine = read("packages/actioneditor-core/src/video/video-engine.ts");
	assert.match(
		engine,
		/mediaItem\.alphaPacking === ALPHA_MATTE_PACKING/,
		"export has to notice packed media",
	);
	const decode = engine.slice(
		engine.indexOf("private async decodePackedAlphaFrame"),
		engine.indexOf("private async seekVideoElement"),
	);
	assert.ok(decode.length > 0, "there should be a dedicated decode");
	assert.match(
		decode,
		/imageSmoothingEnabled = false/,
		"resampling bleeds the matte into the colour across the seam",
	);
	assert.match(
		decode,
		/unpackAlphaMatte\(/,
		"and it should use the shared unpacking, not its own",
	);
	assert.doesNotMatch(
		decode,
		/fillStyle = "#000000"/,
		"filling black first would destroy the transparency being recovered",
	);
	assert.match(
		decode,
		/looksPacked\(/,
		"media wrongly flagged as packed should fall back, not get sliced",
	);
});

test("the preview unpacks the same way", () => {
	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	assert.match(preview, /unpackAlphaMatteFrame\(video\)/);
	const helper = read(
		"packages/actioneditor-editor/editor/preview/alpha-matte-frame.ts",
	);
	assert.match(
		helper,
		/from "@actioneditor\/core"/,
		"the layout must come from one place, or preview and export drift apart",
	);
	assert.match(helper, /imageSmoothingEnabled = false/);
	assert.match(helper, /looksPacked\(/);
});

test("the packing flag survives a save and reload", () => {
	const extensions = read("lib/editor/extensions.ts");
	const sync = read("lib/editor/ext-sync.ts");
	const reconstruct = read("lib/editor/reconstruct-template-graphics.ts");
	const host = read(
		"app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx",
	);

	// A template stores media as a URL, which cannot say how the file behind it
	// stores transparency — so the flag has to ride in the extension blob.
	assert.match(extensions, /mediaItems\?: Record<string, MediaItemExt>/);
	assert.match(
		extensions,
		/mediaItems: \(v\) => Object\.keys\(v\)\.length > 0/,
		"a bucket missing from BUCKETS is dropped on save with no trace",
	);
	// The bucket now also carries `sourceLineage` for prepared upscale children,
	// so match the field rather than the whole assignment — the assertion is
	// that alphaPacking is collected, not that it is collected alone.
	assert.match(
		sync,
		/extensions\.mediaItems\[media\.id\] = \{[\s\S]{0,400}?alphaPacking: media\.alphaPacking/,
		"the save path has to collect it",
	);
	assert.match(
		sync,
		/isNonEmpty\(existing\.mediaItems\)/,
		"and carry it forward when the session never loaded that media",
	);
	assert.match(
		sync,
		/alphaPacking: flags\.alphaPacking/,
		"reload has to put the flag back on the media item",
	);
	assert.match(
		sync,
		/export function applyPersistedMediaFlags/,
		"id regeneration means the flag is matched by URL, not by last session's id",
	);
	assert.match(
		reconstruct,
		/applyPersistedMediaFlags\(/,
		"reconstructTemplateGraphics has to put the flag back on reload",
	);
	// The editor host's open puts it back through that same function.
	assert.match(
		host,
		/await reconstructTemplateGraphics\(orProject as never, \{/,
		"the editor host has to put the flag back on reload",
	);
});

test("the presenter's transparency is no longer described as impossible", () => {
	// The tools told callers the presenter could not be transparent. It can now,
	// and a tool description that lies is how an agent builds the wrong thing.
	const tools = readSource("lib/mcp/tools/editor.ts");
	assert.doesNotMatch(
		tools,
		/NOT transparent/,
		"editor_add_presenter should no longer claim the bake is opaque",
	);
	assert.equal(ALPHA_MATTE_PACKING, "vertical-matte");
});
