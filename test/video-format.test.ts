/**
 * The canvas is decided on the first authoring call and every later position is
 * a fraction of it, so the sizing resolver has two jobs that matter more than
 * picking a default: never silently honour half of a contradictory request, and
 * always say out loud what it had to guess.
 */
import assert from "node:assert/strict";

import { ALL_TOOLS } from "../lib/mcp/registry";
import {
	dimensionsFor,
	dimensionsForRatio,
	PLATFORM_PRESETS,
	RATIO_PRESETS,
	RESOLUTION_IDS,
	resolveVideoFormat,
	tryResolveVideoFormat,
	type videoFormatCatalog,
	VideoFormatError,
} from "../lib/mcp/video-format";

// ── presets are internally consistent ────────────────────────────────────────

for (const preset of RATIO_PRESETS) {
	const { width, height } = dimensionsForRatio(preset.id, "1080p");
	assert.equal(
		Math.min(width, height),
		1080,
		`${preset.id} at 1080p puts 1080 on the short side`,
	);
	assert.ok(
		Math.abs(width / height - preset.w / preset.h) < 0.02,
		`${preset.id} renders at its own ratio (got ${width}x${height})`,
	);
	assert.equal(width % 2, 0, `${preset.id} width is even (encoders require it)`);
	assert.equal(height % 2, 0, `${preset.id} height is even`);

	const expected =
		preset.w === preset.h
			? "square"
			: preset.w < preset.h
				? "portrait"
				: "landscape";
	assert.equal(
		preset.orientation,
		expected,
		`${preset.id} is labelled ${expected}`,
	);
}

// The sizes the rest of the app already ships, so nothing moves under it.
const at1080 = (id: string) => dimensionsForRatio(id, "1080p");
assert.deepEqual(at1080("9:16"), { width: 1080, height: 1920 });
assert.deepEqual(at1080("16:9"), { width: 1920, height: 1080 });
assert.deepEqual(at1080("4:5"), { width: 1080, height: 1350 });
assert.deepEqual(at1080("4:3"), { width: 1440, height: 1080 });
assert.deepEqual(at1080("1:1"), { width: 1080, height: 1080 });
assert.deepEqual(at1080("21:9"), { width: 2520, height: 1080 });
assert.deepEqual(dimensionsForRatio("9:16", "4k"), {
	width: 2160,
	height: 3840,
});
assert.deepEqual(dimensionsFor(16, 9, 720), { width: 1280, height: 720 });

// ── all three supplied: resolved exactly, nothing to ask ─────────────────────

{
	const format = resolveVideoFormat({
		ratio: "16:9",
		orientation: "landscape",
		resolution: "4k",
	});
	assert.deepEqual(
		[format.width, format.height],
		[3840, 2160],
		"16:9 at 4k is 3840x2160",
	);
	assert.equal(format.complete, true);
	assert.deepEqual(format.assumed, []);
	assert.equal(format.question, undefined, "nothing left to ask");
}

// Ratio entails orientation, so ratio + resolution is already complete.
{
	const format = resolveVideoFormat({ ratio: "9:16", resolution: "1080p" });
	assert.equal(format.orientation, "portrait");
	assert.equal(format.complete, true);
	assert.deepEqual(format.assumed, []);
}

// ── partial input: resolves, but says what it guessed ────────────────────────

{
	// An unanswered size question resolves in favour of quality: 9:16 at 4k.
	const format = resolveVideoFormat({});
	assert.deepEqual([format.width, format.height], [2160, 3840]);
	assert.equal(format.resolution, "4k");
	assert.equal(format.complete, false);
	assert.deepEqual(format.assumed, ["ratio", "orientation", "resolution"]);
	assert.ok(format.question, "a bare call must come back with a question");
	assert.ok(
		format.question.options.length >= RATIO_PRESETS.length,
		"the question offers every shape as a concrete option",
	);
}

{
	// Orientation alone can't distinguish 9:16 from 4:5, so the shape is a guess.
	const format = resolveVideoFormat({ orientation: "vertical" });
	assert.equal(format.ratio, "9:16");
	assert.equal(format.orientation, "portrait");
	assert.deepEqual(format.assumed, ["ratio", "resolution"]);
	assert.ok(format.question);
}

{
	// Shape known, size not: ask only about the resolution.
	const format = resolveVideoFormat({ ratio: "1:1" });
	assert.deepEqual(format.assumed, ["resolution"]);
	assert.ok(format.question?.question.includes("4k"));
	assert.ok(
		format.question?.options.every((o) => o.ratio === "1:1"),
		"a settled ratio isn't re-litigated by the resolution question",
	);
	assert.ok(
		format.question?.options.some((o) => o.resolution === "720p"),
		"and every cheaper tier is offered, since 4k is the expensive default",
	);
}

// ── contradictions are refused, with the choice spelled out ──────────────────

{
	const err = assertThrows(() =>
		resolveVideoFormat({ ratio: "16:9", orientation: "portrait" }),
	);
	assert.ok(err.question, "a contradiction carries the question to ask");
	assert.deepEqual(err.question?.fields, ["ratio", "orientation"]);
	assert.ok(
		err.question?.options.some((o) => o.ratio === "9:16"),
		"offers the flip",
	);
	assert.ok(
		err.question?.options.some((o) => o.ratio === "16:9"),
		"offers keeping what was named",
	);
}

{
	// Pixels that aren't the ratio the caller also named.
	const err = assertThrows(() =>
		resolveVideoFormat({ ratio: "9:16", width: 1920, height: 1080 }),
	);
	assert.ok(err.question?.fields.includes("ratio"));
}

{
	const err = assertThrows(() =>
		resolveVideoFormat({ width: 1080, height: 1920, resolution: "4k" }),
	);
	assert.ok(err.question?.fields.includes("resolution"));
}

// ── explicit pixels pin everything ───────────────────────────────────────────

{
	const format = resolveVideoFormat({ width: 1080, height: 1920 });
	assert.equal(format.ratio, "9:16");
	assert.equal(format.orientation, "portrait");
	assert.equal(format.resolution, "1080p");
	assert.equal(format.complete, true);
	assert.equal(format.question, undefined);
}

{
	// Off-preset but valid: named, not rejected.
	const format = resolveVideoFormat({ width: 1000, height: 1000 });
	assert.equal(format.ratio, "1:1");
	assert.equal(format.orientation, "square");
	assert.equal(format.resolution, "custom");
}

{
	// Odd dimensions are nudged even rather than handed to the encoder as-is.
	const format = resolveVideoFormat({ width: 1081, height: 1921 });
	assert.equal(format.width % 2, 0);
	assert.equal(format.height % 2, 0);
}

// ── forgiving input ──────────────────────────────────────────────────────────

assert.equal(resolveVideoFormat({ ratio: "9x16" }).ratio, "9:16");
assert.equal(resolveVideoFormat({ ratio: "1920:1080" }).ratio, "16:9");
assert.equal(resolveVideoFormat({ resolution: "4K" }).resolution, "4k");
assert.equal(resolveVideoFormat({ resolution: "2160p" }).resolution, "4k");
assert.equal(resolveVideoFormat({ orientation: "Horizontal" }).ratio, "16:9");
assert.equal(
	resolveVideoFormat({ ratio: "portrait" }).ratio,
	"9:16",
	"an orientation word in the ratio slot is read as an orientation",
);
// ── platforms: the answer that settles shape and resolution together ─────────

// Every preset must resolve from its id, its human label AND its aliases. The
// label is what a user actually types ("YouTube Shorts"), and matching it only
// in the hyphenated id form is the bug this guards.
for (const preset of PLATFORM_PRESETS) {
	for (const spelling of [
		preset.id,
		preset.label,
		preset.label.toLowerCase(),
		preset.id.replace(/-/g, " "),
		preset.id.replace(/-/g, "_"),
		...preset.aliases,
	]) {
		const format = resolveVideoFormat({ platform: spelling });
		assert.equal(
			format.platform,
			preset.id,
			`"${spelling}" resolves to ${preset.id}`,
		);
		assert.equal(format.ratio, preset.ratio, `${spelling} → ${preset.ratio}`);
		assert.equal(
			format.resolution,
			preset.resolution,
			`${spelling} → ${preset.resolution}`,
		);
	}
	assert.ok(
		RATIO_PRESETS.some((r) => r.id === preset.ratio),
		`${preset.id} posts at a ratio we actually offer`,
	);
	assert.ok(
		RESOLUTION_IDS.includes(preset.resolution),
		`${preset.id} names a resolution tier we support`,
	);
}

// The two the user is most likely to name, spelled the way they'd say them.
for (const spelling of ["YouTube Shorts", "facebook reels"]) {
	const { width, height, resolution } = resolveVideoFormat({
		platform: spelling,
	});
	assert.deepEqual(
		{ width, height, resolution },
		{ width: 2160, height: 3840, resolution: "4k" },
		`"${spelling}" builds a 9:16 canvas at 4k`,
	);
}

{
	// A platform settles the shape outright, leaving only the resolution to
	// confirm — and the follow-up names the shape it locked in, so confirming
	// the resolution doesn't read as confirming both.
	const format = resolveVideoFormat({ platform: "tiktok" });
	assert.deepEqual(format.assumed, ["resolution"]);
	assert.match(String(format.question?.question), /TikTok posts at 9:16/);
	assert.ok(
		format.question?.options.some((o) => o.label.includes("current default")),
		"the standing default is marked among the suggestions",
	);
}

{
	// An explicit resolution beats the platform's, and settles the question.
	const format = resolveVideoFormat({
		platform: "youtube shorts",
		resolution: "1080p",
	});
	assert.equal(format.resolution, "1080p");
	assert.equal(format.complete, true);
	assert.equal(format.question, undefined);
}

{
	// A ratio the caller named outright beats the platform's, but is called out
	// — and the follow-up must not then credit TikTok with posting at 16:9.
	const format = resolveVideoFormat({ platform: "tiktok", ratio: "16:9" });
	assert.equal(format.ratio, "16:9");
	assert.ok(format.notes.some((n) => n.includes("letterbox")));
	assert.doesNotMatch(String(format.question?.question), /TikTok posts at 16:9/);
	assert.match(String(format.question?.question), /You asked for 16:9 on TikTok/);
}

{
	// With nothing known, the question to ask is "where is this going", not
	// "what aspect ratio do you want" — and every platform is a suggested answer.
	const question = resolveVideoFormat({}).question;
	assert.match(String(question?.question), /Where is this video going/);
	for (const preset of PLATFORM_PRESETS) {
		assert.ok(
			question?.options.some((o) => o.platform === preset.id),
			`${preset.id} is offered as a one-word answer`,
		);
	}
}

// "auto" has no source to match on a fresh canvas, so it falls back and says so.
{
	const format = resolveVideoFormat({ ratio: "9:16", resolution: "auto" });
	assert.equal(format.resolution, "4k");
	assert.ok(format.notes.some((n) => n.includes("match the source")));
}

// ── unreadable values name the alternatives ──────────────────────────────────

for (const req of [
	{ ratio: "banana" },
	{ orientation: "diagonal" },
	{ resolution: "8k" },
	{ platform: "myspace" },
]) {
	const err = assertThrows(() => resolveVideoFormat(req));
	assert.equal(err.question, undefined, "a typo is the agent's to fix, not the user's");
	assert.ok(
		err.message.length > 40,
		`"${JSON.stringify(req)}" is rejected with the valid options listed`,
	);
}

// ── the non-throwing form used by the tool ───────────────────────────────────

{
	const bad = tryResolveVideoFormat({ ratio: "16:9", orientation: "portrait" });
	assert.equal(bad.ok, false);
	assert.ok(bad.ok === false && bad.question);

	const good = tryResolveVideoFormat({ ratio: "16:9", resolution: "720p" });
	assert.ok(good.ok === true && good.format.width === 1280);
}

// ── the tool is registered and answers both of its jobs ──────────────────────

async function checkTool() {
	const tool = ALL_TOOLS.find((t) => t.name === "video_format_resolve");
	assert.ok(tool, "video_format_resolve is in the registry");
	assert.equal(tool.runtime, "server", "no browser tab needed to pick a size");
	const handler = tool.handler;
	assert.ok(handler, "a server tool carries its own handler");

	const call = (args: Record<string, unknown>) =>
		handler(args, {} as never) as Promise<{
			ok: boolean;
			catalog?: ReturnType<typeof videoFormatCatalog>;
			askUser?: string;
			needsInput?: unknown;
			format?: { width: number; height: number };
		}>;

	const catalog = await call({});
	assert.equal(catalog.ok, true);
	assert.equal(
		catalog.catalog?.ratios.length,
		RATIO_PRESETS.length,
		"a bare call lists every ratio",
	);
	assert.ok(catalog.askUser, "and asks what the user wants");

	const conflicted = await call({ ratio: "16:9", orientation: "portrait" });
	assert.equal(conflicted.ok, false, "the tool reports conflicts, never throws");
	assert.ok(conflicted.needsInput);

	const resolved = await call({
		platform: "instagram-reels",
		resolution: "1080p",
	});
	assert.deepEqual(
		[resolved.format?.width, resolved.format?.height],
		[1080, 1920],
	);
}

function assertThrows(fn: () => unknown): VideoFormatError {
	try {
		fn();
	} catch (err) {
		assert.ok(
			err instanceof VideoFormatError,
			`expected a VideoFormatError, got ${String(err)}`,
		);
		return err as VideoFormatError;
	}
	throw new assert.AssertionError({ message: "expected a throw, got none" });
}

checkTool().then(() => {
	console.log("video-format: all assertions passed");
});
