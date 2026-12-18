import assert from "node:assert/strict";
import { test } from "node:test";
import {
	DEFAULT_CLIP_TIMING,
	TIMING_CLIP_META_KEY,
	hasElasticTiming,
	isDefaultClipTiming,
	normalizeClipTiming,
	readClipTiming,
	resolveClipTimings,
	resolveEditTiming,
	withClipTiming,
	type TimedClipInput,
} from "../lib/clip/timing";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";

const clip = (over: Partial<TimedClipInput> & { id: string }): TimedClipInput => ({
	trackKey: "0",
	start: 0,
	length: 0,
	...over,
});

/* ── marker round-trip ────────────────────────────────────────────── */

test("a default policy writes no marker at all", () => {
	const bare = { start: 0, length: 5 };
	assert.equal(withClipTiming(bare, DEFAULT_CLIP_TIMING), bare);
	assert.equal(withClipTiming(bare, null), bare);
	assert.ok(!(TIMING_CLIP_META_KEY in withClipTiming(bare, DEFAULT_CLIP_TIMING)));
});

test("stamping a policy also writes the id afterClipId references", () => {
	const out = withClipTiming<Record<string, unknown>>(
		{ start: 0, length: 5 },
		{ length: "source", anchor: "start" },
		"abc",
	);
	assert.equal(out.id, "abc");
	assert.deepEqual(readClipTiming(out), { length: "source", anchor: "start" });
});

test("re-stamping a default policy strips a stale marker", () => {
	const stamped = withClipTiming({ start: 0, length: 5 }, { length: "fill", anchor: "start" });
	assert.ok(TIMING_CLIP_META_KEY in stamped);
	const cleared = withClipTiming(stamped, DEFAULT_CLIP_TIMING);
	assert.ok(!(TIMING_CLIP_META_KEY in cleared));
});

test("normalize drops fields that do not apply to the anchor", () => {
	// A clip dragged from the tail back to the head must not keep fromEndSec.
	assert.deepEqual(normalizeClipTiming({ length: "fixed", anchor: "start", fromEndSec: 5 }), {
		length: "fixed",
		anchor: "start",
	});
	assert.deepEqual(normalizeClipTiming({ length: "fixed", anchor: "after", fromEndSec: 5, afterClipId: "s1" }), {
		length: "fixed",
		anchor: "after",
		afterClipId: "s1",
	});
	assert.deepEqual(normalizeClipTiming({ length: "bogus", anchor: "sideways" }), DEFAULT_CLIP_TIMING);
	assert.equal(normalizeClipTiming(null), null);
});

test("isDefaultClipTiming treats absent and fixed-from-start as the same", () => {
	assert.ok(isDefaultClipTiming(null));
	assert.ok(isDefaultClipTiming({ length: "fixed", anchor: "start" }));
	assert.ok(!isDefaultClipTiming({ length: "source", anchor: "start" }));
	assert.ok(!isDefaultClipTiming({ length: "fixed", anchor: "end", fromEndSec: 5 }));
});

/* ── one seam: intro + source + outro ─────────────────────────────── */

test("one seam resolves intro, footage and a from-end outro", () => {
	const r = resolveClipTimings([
		clip({ id: "intro", start: 0, length: 5 }),
		clip({ id: "src", trackKey: "1", length: 0, sourceDuration: 30, timing: { length: "source", anchor: "start" } }),
		clip({ id: "outro", trackKey: "2", length: 5, timing: { length: "fixed", anchor: "end", fromEndSec: 5 } }),
		clip({ id: "caption", trackKey: "3", timing: { length: "fill", anchor: "start" } }),
	]);

	assert.equal(r.duration, 40);
	assert.deepEqual(r.clips.intro, { start: 0, length: 5 });
	assert.deepEqual(r.clips.src, { start: 5, length: 30 });
	// fromEndSec 5 with length 5 lands the outro exactly on the end.
	assert.deepEqual(r.clips.outro, { start: 35, length: 5 });
	assert.deepEqual(r.clips.caption, { start: 0, length: 40 });
	assert.equal(r.indeterminate, false);
});

test("an unmeasured source clip falls back to its authored length and reports indeterminate", () => {
	const r = resolveClipTimings([
		clip({ id: "intro", start: 0, length: 5 }),
		clip({ id: "src", trackKey: "1", length: 12, timing: { length: "source", anchor: "start" } }),
	]);
	assert.equal(r.duration, 17);
	assert.deepEqual(r.clips.src, { start: 5, length: 12 });
	assert.equal(r.indeterminate, true);
});

/* ── many seams: intro + src + bumper + src + outro ───────────────── */

test("two seams put a bumper between the elastic bands", () => {
	const r = resolveClipTimings([
		clip({ id: "intro", start: 0, length: 5 }),
		clip({ id: "src1", trackKey: "1", sourceDuration: 30, timing: { length: "source", anchor: "start" } }),
		clip({
			id: "bumper",
			trackKey: "1",
			start: 0,
			length: 3,
			timing: { length: "fixed", anchor: "after", afterClipId: "src1" },
		}),
		clip({ id: "src2", trackKey: "1", start: 1, sourceDuration: 20, timing: { length: "source", anchor: "start" } }),
		clip({ id: "outro", trackKey: "2", length: 5, timing: { length: "fixed", anchor: "end", fromEndSec: 5 } }),
	]);

	// 5 intro + 30 src1 + 3 bumper + 20 src2 + 5 outro
	assert.equal(r.duration, 63);
	assert.deepEqual(r.clips.intro, { start: 0, length: 5 });
	assert.deepEqual(r.clips.src1, { start: 5, length: 30 });
	assert.deepEqual(r.clips.bumper, { start: 35, length: 3 });
	assert.deepEqual(r.clips.src2, { start: 38, length: 20 });
	assert.deepEqual(r.clips.outro, { start: 58, length: 5 });

	const kinds = r.bands.map((b) => b.kind);
	assert.deepEqual(kinds, ["start", "source", "after", "source", "end"]);
});

test("adjacent source clips share one gutter", () => {
	const r = resolveClipTimings([
		clip({ id: "a", sourceDuration: 10, timing: { length: "source", anchor: "start" } }),
		clip({ id: "b", start: 1, sourceDuration: 15, timing: { length: "source", anchor: "start" } }),
	]);
	// Same track, nothing anchored after `a`, so they play in sequence in one band.
	assert.equal(r.duration, 25);
	assert.equal(r.bands.filter((b) => b.kind === "source").length, 1);
	assert.deepEqual(r.clips.a, { start: 0, length: 10 });
	assert.deepEqual(r.clips.b, { start: 10, length: 15 });
});

test("source clips on separate tracks overlap instead of summing", () => {
	const r = resolveClipTimings([
		clip({ id: "footage", trackKey: "0", sourceDuration: 30, timing: { length: "source", anchor: "start" } }),
		clip({ id: "overlay", trackKey: "1", sourceDuration: 12, timing: { length: "source", anchor: "start" } }),
	]);
	assert.equal(r.duration, 30);
	assert.deepEqual(r.clips.footage, { start: 0, length: 30 });
	assert.deepEqual(r.clips.overlay, { start: 0, length: 12 });
});

test("a dangling afterClipId degrades to a start-anchored clip", () => {
	const r = resolveClipTimings([
		clip({ id: "src", sourceDuration: 10, timing: { length: "source", anchor: "start" } }),
		clip({
			id: "orphan",
			start: 2,
			length: 4,
			timing: { length: "fixed", anchor: "after", afterClipId: "deleted" },
		}),
	]);
	// The orphan joins the head band rather than inventing a second seam.
	assert.deepEqual(r.clips.orphan, { start: 2, length: 4 });
	assert.equal(r.bands.filter((b) => b.kind === "after").length, 0);
	assert.equal(r.duration, 16);
});

test("hasElasticTiming only fires on a real policy", () => {
	assert.ok(!hasElasticTiming([clip({ id: "a", length: 5 })]));
	assert.ok(!hasElasticTiming([clip({ id: "a", length: 5, timing: { length: "fill", anchor: "start" } })]));
	assert.ok(hasElasticTiming([clip({ id: "a", timing: { length: "source", anchor: "start" } })]));
	assert.ok(
		hasElasticTiming([clip({ id: "a", timing: { length: "fixed", anchor: "end", fromEndSec: 3 } })]),
	);
});

/* ── ShotStack edit resolution ────────────────────────────────────── */

test("resolveEditTiming leaves an edit with no policy untouched", () => {
	const edit = {
		timeline: {
			tracks: [{ clips: [{ asset: { type: "video", src: "a.mp4" }, start: 0, length: 7 }] }],
		},
	};
	const r = resolveEditTiming(edit);
	assert.equal(r.timedClipCount, 0);
	assert.equal(r.duration, 7);
	assert.equal(edit.timeline.tracks[0].clips[0].length, 7);
});

test("resolveEditTiming rewrites start and length from the markers", () => {
	const edit = {
		timeline: {
			tracks: [
				{
					clips: [
						withClipTiming({ asset: { type: "video", src: "clip.mp4" }, start: 0, length: 4 }, { length: "source", anchor: "start" }, "src"),
						withClipTiming({ asset: { type: "image", src: "cta.png" }, start: 0, length: 5 }, { length: "fixed", anchor: "end", fromEndSec: 5 }, "outro"),
					],
				},
				{
					clips: [
						withClipTiming({ asset: { type: "image", src: "bg.png" }, start: 0, length: 1 }, { length: "fill", anchor: "start" }, "bg"),
					],
				},
			],
		},
	};

	const r = resolveEditTiming(edit, { sourceDurations: { src: 25 } });
	assert.equal(r.duration, 30);
	assert.equal(r.indeterminate, false);
	assert.equal(r.timedClipCount, 3);

	const [src, outro] = edit.timeline.tracks[0].clips;
	assert.equal(src.length, 25);
	assert.equal(src.start, 0);
	assert.equal(outro.start, 25);
	assert.equal(outro.length, 5);
	const bg = edit.timeline.tracks[1].clips[0];
	assert.equal(bg.start, 0);
	assert.equal(bg.length, 30);
});

/* ── converter round-trip ─────────────────────────────────────────── */

test("the converter round-trips openreelTiming including anchor after", () => {
	const source = withClipTiming(
		{ asset: { type: "video", src: "https://cdn.test/footage.mp4" }, start: 5, length: 30 },
		{ length: "source", anchor: "start" },
		"src1",
	);
	const bumper = withClipTiming(
		{ asset: { type: "image", src: "https://cdn.test/bumper.png" }, start: 0, length: 3 },
		{ length: "fixed", anchor: "after", afterClipId: "src1" },
		"bumper1",
	);
	const outro = withClipTiming(
		{ asset: { type: "image", src: "https://cdn.test/cta.png" }, start: 58, length: 5 },
		{ length: "fixed", anchor: "end", fromEndSec: 5 },
		"outro1",
	);
	const plain = { asset: { type: "image", src: "https://cdn.test/logo.png" }, start: 0, length: 5 };

	const edit = {
		output: { size: { width: 1080, height: 1920 }, fps: 30 },
		timeline: { tracks: [{ clips: [plain, source, bumper, outro] }] },
	};

	const project = shotstackToOpenReel(edit as never);
	const clips = project.timeline.tracks.flatMap((t) => t.clips);
	const byId = new Map(clips.map((c) => [c.id, c]));

	assert.deepEqual(byId.get("src1")?.timing, { length: "source", anchor: "start" });
	assert.deepEqual(byId.get("bumper1")?.timing, {
		length: "fixed",
		anchor: "after",
		afterClipId: "src1",
	});
	assert.deepEqual(byId.get("outro1")?.timing, {
		length: "fixed",
		anchor: "end",
		fromEndSec: 5,
	});

	const back = openReelToShotstack(project);
	const outClips = (back.timeline?.tracks ?? []).flatMap((t) => t.clips) as Array<
		Record<string, unknown>
	>;
	const outById = new Map(outClips.filter((c) => c.id).map((c) => [c.id as string, c]));

	assert.deepEqual(readClipTiming(outById.get("src1")!), { length: "source", anchor: "start" });
	assert.deepEqual(readClipTiming(outById.get("bumper1")!), {
		length: "fixed",
		anchor: "after",
		afterClipId: "src1",
	});
	assert.deepEqual(readClipTiming(outById.get("outro1")!), {
		length: "fixed",
		anchor: "end",
		fromEndSec: 5,
	});

	// A clip that never opted in stays free of the marker (and of a forced id).
	const untimed = outClips.find(
		(c) => ((c.asset as Record<string, unknown>)?.src as string) === "https://cdn.test/logo.png",
	);
	assert.ok(untimed, "expected the plain clip to survive export");
	assert.equal(readClipTiming(untimed!), null);
});

test("a save writes no trim for an image, and drops a trim that is back at zero", () => {
	const edit = {
		output: { size: { width: 1920, height: 1080 }, fps: 30 },
		timeline: {
			tracks: [
				{
					clips: [
						{ asset: { type: "image", src: "https://cdn.test/slide.png" }, start: 10, length: 5 },
						{ asset: { type: "video", src: "https://cdn.test/take.mp4", trim: 5 }, start: 0, length: 4 },
					],
				},
			],
		},
	};
	const project = shotstackToOpenReel(edit as never);
	const clips = project.timeline.tracks.flatMap((t) => t.clips);
	const image = clips.find((c) => c.startTime === 10);
	const video = clips.find((c) => c.startTime === 0);
	assert.ok(image && video);
	assert.equal(video.inPoint, 5, "the loaded trim is the clip's in point");

	// An image has no source time: an in point on it (the MCP's source trim put
	// one there) must not be saved as a trim nothing reads.
	(image as { inPoint: number }).inPoint = 2;
	// The video's in point is reset; the loaded asset still carries trim 5.
	(video as { inPoint: number }).inPoint = 0;

	const back = openReelToShotstack(project);
	const out = (back.timeline?.tracks ?? []).flatMap((t) => t.clips) as Array<{
		asset: Record<string, unknown>;
	}>;
	const outImage = out.find((c) => c.asset.src === "https://cdn.test/slide.png");
	const outVideo = out.find((c) => c.asset.src === "https://cdn.test/take.mp4");
	assert.ok(outImage && outVideo);
	assert.equal("trim" in outImage.asset, false, "an image saves no trim");
	assert.equal("trim" in outVideo.asset, false, "a trim back at zero is not saved again");
});

test("a replaced media item saves its own URL and picture type", () => {
	const edit = {
		output: { size: { width: 1920, height: 1080 }, fps: 30 },
		timeline: {
			tracks: [
				{ clips: [{ asset: { type: "video", src: "https://cdn.test/OLD.mp4" }, start: 0, length: 4 }] },
			],
		},
	};
	const project = shotstackToOpenReel(edit as never);
	const clip = project.timeline.tracks.flatMap((t) => t.clips)[0];
	const item = project.mediaLibrary.items.find((m) => m.id === clip?.mediaId);
	assert.ok(item);

	// What replaceMedia leaves when the URL travels with the new file.
	Object.assign(item, { originalUrl: "https://cdn.test/NEW.mp4", isPlaceholder: false });
	const saved = openReelToShotstack(project).timeline?.tracks.flatMap((t) => t.clips)[0] as {
		asset: Record<string, unknown>;
	};
	assert.equal(saved.asset.src, "https://cdn.test/NEW.mp4", "the save points at the new file");
	assert.equal(saved.asset.type, "video");

	// A video clip given a still is saved as an image asset.
	Object.assign(item, { originalUrl: "https://cdn.test/NEW.png", name: "NEW.png", type: "image" });
	const still = openReelToShotstack(project).timeline?.tracks.flatMap((t) => t.clips)[0] as {
		asset: Record<string, unknown>;
	};
	assert.equal(still.asset.src, "https://cdn.test/NEW.png");
	assert.equal(still.asset.type, "image");
});

test("resolveEditTiming can measure by src when a clip has no id", () => {
	const edit = {
		timeline: {
			tracks: [
				{
					clips: [
						withClipTiming({ asset: { type: "video", src: "row.mp4" }, start: 0, length: 2 }, { length: "source", anchor: "start" }),
					],
				},
			],
		},
	};
	const r = resolveEditTiming(edit, {
		durationForSrc: (src) => (src === "row.mp4" ? 18 : undefined),
	});
	assert.equal(r.duration, 18);
	assert.equal(edit.timeline.tracks[0].clips[0].length, 18);
});
