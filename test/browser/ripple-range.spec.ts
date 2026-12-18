import path from "node:path";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { addSpecBundle, gotoHarness, type SpecBundle, specBundle, specBundleOutput, specResolve } from "./harness";

/**
 * "Ripple Delete All Tracks" on the real project store.
 *
 * Taking 2.4 s out of the middle of a finished video has to cut the footage at
 * the right source frame, take the voice, music, captions, titles and markers
 * with it, re-fit the backdrop, and come back whole on ONE undo. The store runs
 * the action executor over the live project and records titles, captions,
 * markers and speed on a second stack, which only a real page can run.
 */

let bundle: SpecBundle;

test.beforeAll(async () => {
	const result = await build({
		entryPoints: [path.join(import.meta.dirname, "ripple-range-entry.ts")],
		bundle: true,
		write: false,
		format: "iife",
		platform: "browser",
		target: "chrome110",
		...specResolve(),
		...specBundleOutput("ripple-range"),
		logLevel: "silent",
	});
	bundle = specBundle(result.outputFiles);
});

test.beforeEach(async ({ page }) => {
	await gotoHarness(page);
	await addSpecBundle(page, bundle);
	await expect
		.poll(() => page.evaluate(() => typeof window.__rippleTest?.setup))
		.toBe("function");
});

test("2.4 s out of every track, and one undo puts all of it back", async ({ page }) => {
	const run = await page.evaluate(async () => {
		const t = window.__rippleTest;
		const titles = await t.setup();
		const before = t.snapshot();
		const depthBefore = t.historyDepth();
		const result = await t.ripple(12, 14.4);
		const after = t.snapshot();
		const playheadAfter = t.playhead();
		await t.undo();
		const undone = t.snapshot();
		await t.redo();
		const redone = t.snapshot();
		return { titles, before, depthBefore, result, after, playheadAfter, undone, redone };
	});

	expect(run.result.success).toBe(true);
	const { before, after } = run;
	const onTrack = (snap: typeof after, id: string) =>
		(snap.tracks.find((tr) => tr.id === id)?.clips ?? []).map((c) => ({
			id: c.id,
			start: c.startTime,
			duration: c.duration,
			in: c.inPoint,
			out: c.outPoint,
		}));

	// The reversed shot across the range: a head and a tail, each still playing
	// the source frames it played before (a reversed clip loses the END of its
	// source from its front).
	const video = onTrack(after, "v");
	expect(video.slice(0, 2)).toEqual([
		{ id: "a", start: 0, duration: 10, in: 0, out: 10 },
		{ id: "b", start: 10, duration: 2, in: 23, out: 25 },
	]);
	const tailId = video[2].id;
	expect(tailId).not.toBe("b");
	expect(video[2]).toEqual({ id: tailId, start: 12, duration: 15.6, in: 5, out: 20.6 });
	// The speed engine measures each piece against its own span.
	expect(after.speed.b).toMatchObject({ reverse: true, originalDuration: 2 });
	expect(after.speed[tailId]).toMatchObject({ clipId: tailId, reverse: true, originalDuration: 15.6 });
	// The pan carries on from the frame at each cut.
	const vTrack = after.tracks.find((tr) => tr.id === "v");
	const keys = (id: string) =>
		vTrack?.clips.find((c) => c.id === id)?.keyframes.map((k) => [k.id, k.time, Math.round((k.value as number) * 1e6) / 1e6]);
	expect(keys("b")).toEqual([
		["x0", 0, 0],
		["x1", 2, 20],
	]);
	expect(keys(tailId)).toEqual([
		["x0", 0, 44],
		["x1", 15.6, 200],
	]);
	// The crossfade into the shot stays.
	expect(vTrack?.transitions.map((x) => x.id)).toEqual(["t-ab"]);

	// The music: a head and a tail, volume held at each cut, fades on the outer edges.
	const music = after.tracks.find((tr) => tr.id === "music")?.clips ?? [];
	expect(music.map((c) => [c.startTime, c.duration, c.inPoint, c.outPoint])).toEqual([
		[0, 12, 0, 12],
		[12, 15.6, 14.4, 30],
	]);
	expect(music[0].automation?.volume).toEqual([
		{ time: 0, value: 1 },
		{ time: 12, value: 0.6 },
	]);
	expect(music[1].automation?.volume).toEqual([
		{ time: 0, value: 0.52 },
		{ time: 15.6, value: 0 },
	]);
	expect([music[0].fade, music[1].fade]).toEqual([
		{ fadeIn: 1, fadeOut: 0 },
		{ fadeIn: 0, fadeOut: 2 },
	]);

	// The slide that started inside the range starts where it began, shorter;
	// the later one slides left.
	expect(onTrack(after, "img")).toEqual([
		{ id: "still", start: 12, duration: 3.6, in: 0, out: 3.6 },
		{ id: "card", start: 19.6, duration: 2, in: 0, out: 2 },
	]);
	// The title inside the range is gone, the later one moved.
	expect(after.titles.map((x) => [x.id, x.startTime, x.duration])).toEqual([
		[run.titles.later, 17.6, 4],
	]);
	// Captions and markers.
	expect(after.subtitles.map((s) => [s.id, s.startTime, s.endTime])).toEqual([
		["s1", 2, 4],
		["s3", 17.6, 19.6],
	]);
	expect(after.markers.map((m) => [m.id, m.time])).toEqual([
		["mk1", 5],
		["mk2", 22.6],
	]);
	// The backdrop is re-fitted and the video is 2.4 s shorter.
	expect(onTrack(after, "bg")).toEqual([{ id: "backdrop", start: 0, duration: 27.6, in: 0, out: 27.6 }]);
	expect(after.duration).toBe(27.6);
	// The playhead stays on the frame it was on.
	expect(run.playheadAfter).toBe(17.6);

	// ONE undo: every track, title, caption, marker, the backdrop and the speed
	// engine are as they were, and the tail piece's speed data is gone.
	expect(run.undone).toEqual(before);
	// Redo gives back exactly the edit, the same tail id included.
	expect(run.redone).toEqual(after);
});

test("several clips' time comes out in one step, with no two pieces sharing an id", async ({ page }) => {
	const run = await page.evaluate(async () => {
		const t = window.__rippleTest;
		await t.setup();
		const before = t.snapshot();
		// Two separate spans, 12–18 and 22–24, cut in the same few milliseconds.
		const result = await t.rippleClips(["still", "card"]);
		const after = t.snapshot();
		const playheadAfter = t.playhead();
		await t.undo();
		return { before, result, after, playheadAfter, undone: t.snapshot() };
	});

	expect(run.result?.success).toBe(true);
	const music = run.after.tracks.find((tr) => tr.id === "music")?.clips ?? [];
	expect(music.map((c) => [c.startTime, c.duration, c.inPoint, c.outPoint])).toEqual([
		[0, 12, 0, 12],
		[12, 4, 18, 22],
		[16, 6, 24, 30],
	]);
	const ids = run.after.tracks.flatMap((tr) => tr.clips.map((c) => c.id));
	expect(new Set(ids).size).toBe(ids.length);
	// The playhead sat between the two spans: it moves by the first one only.
	expect(run.playheadAfter).toBe(14);
	expect(run.undone).toEqual(run.before);
});

test("a locked track in the way refuses the whole edit and names the track", async ({ page }) => {
	const run = await page.evaluate(async () => {
		const t = window.__rippleTest;
		await t.setup({ lockMusic: true });
		const before = t.snapshot();
		const depthBefore = t.historyDepth();
		const result = await t.ripple(12, 14.4);
		return {
			before,
			depthBefore,
			result,
			after: t.snapshot(),
			depthAfter: t.historyDepth(),
			playhead: t.playhead(),
		};
	});

	expect(run.result.success).toBe(false);
	if (!run.result.success) {
		expect(run.result.error).toContain('"music"');
		expect(run.result.lockedTracks).toEqual(["music"]);
	}
	expect(run.after).toEqual(run.before);
	expect(run.depthAfter).toEqual(run.depthBefore);
	expect(run.playhead).toBe(20);
});
