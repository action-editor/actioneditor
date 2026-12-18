import assert from "node:assert/strict";
import { test } from "node:test";
import {
	addItems,
	advancePlayhead,
	assertLoopValid,
	applyEnabledChange,
	applyLivestreamRestart,
	defaultSettings,
	expandPlaylist,
	parseSettings,
	playheadAfterRemove,
	removeItems,
	reorderItems,
	sameMembership,
	slotIndexAfterEnded,
	sourceItemInputValid,
	classifySourceMedia,
	tickLivestreamClock,
	DEFAULT_IMAGE_HOLD_SEC,
	DEFAULT_RESTART_EVERY_HOURS,
	IDLE_POLL_MS,
	LIVE_POLL_MS,
	canvasPixels,
	isGenericLivestreamName,
	livestreamPollMs,
	nextLivestreamName,
	parseCanvasRatio,
	parseIdleImageUrl,
	playlistCanvasPixels,
	ratioFromPixels,
	ratiosMatch,
	restartDue,
} from "../lib/livestream/settings";
import { collectTemplateAudio } from "../lib/livestream/template-audio";

test("default settings are 16:9 looping", () => {
	const s = defaultSettings();
	assert.equal(s.canvasRatio, "16:9");
	assert.equal(s.loop, true);
	assert.equal(s.endItem, null);
	assert.equal(s.items.length, 0);
	assert.equal(s.enabled, false);
	assert.equal(s.restartEveryHours, DEFAULT_RESTART_EVERY_HOURS);
	assert.equal(s.idleImageUrl, null);
	assert.equal(LIVE_POLL_MS, 10_000);
	assert.equal(livestreamPollMs(true), LIVE_POLL_MS);
	assert.equal(livestreamPollMs(false), IDLE_POLL_MS);
});

test("parseSettings reads items and loop column fallback", () => {
	const s = parseSettings(
		{
			canvasRatio: "9:16",
			items: [
				{ id: "a", kind: "source", url: "https://x/a.mp4" },
				{ kind: "template_group", pipelineId: "p", groupId: "g1" },
			],
		},
		false,
	);
	assert.equal(s.canvasRatio, "9:16");
	assert.equal(s.loop, false);
	assert.equal(s.enabled, true);
	assert.equal(s.restartEveryHours, DEFAULT_RESTART_EVERY_HOURS);
	assert.equal(s.items[0]?.kind, "source");
	assert.equal(s.items[1]?.kind, "template_group");
	assert.ok(s.items[1]?.id);
});

test("legacy playlists stay on; explicit off and 24h restart clock", () => {
	assert.equal(parseSettings({ items: [] }).enabled, true);
	assert.equal(parseSettings({ enabled: false }).enabled, false);
	assert.equal(parseSettings({ restartEveryHours: 0 }).restartEveryHours, null);
	assert.equal(parseSettings({ restartEveryHours: 12 }).restartEveryHours, 12);
	assert.equal(parseIdleImageUrl("https://cdn.example/slate.jpg"), "https://cdn.example/slate.jpg");
	assert.equal(parseIdleImageUrl("http://insecure/slate.jpg"), null);
	assert.equal(
		parseSettings({
			idleImageUrl: "https://cdn.example/slate.jpg",
			idleImageName: "BRB",
		}).idleImageName,
		"BRB",
	);
	assert.equal(parseSettings({ idleImageUrl: "http://x/a.png", idleImageName: "no" }).idleImageUrl, null);

	const off = applyEnabledChange(defaultSettings(), false);
	assert.equal(off.enabled, false);
	const on = applyEnabledChange(off, true, Date.parse("2026-09-16T00:00:00.000Z"));
	assert.equal(on.enabled, true);
	assert.equal(on.sessionEpoch, 1);
	assert.equal(on.liveStartedAt, "2026-09-16T00:00:00.000Z");

	assert.equal(restartDue(on, Date.parse("2026-09-16T23:00:00.000Z")), false);
	assert.equal(restartDue(on, Date.parse("2026-09-17T00:00:00.000Z")), true);

	const stamped = tickLivestreamClock(
		{ ...defaultSettings(), enabled: true, liveStartedAt: null },
		{
			nowPlayingItemId: "a",
			nowPlayingSlotIndex: 2,
			playheadSec: 9,
			skipEpoch: 3,
		},
		Date.parse("2026-09-16T12:00:00.000Z"),
	);
	assert.equal(stamped.changed, true);
	assert.equal(stamped.restarted, false);
	assert.equal(stamped.settings.liveStartedAt, "2026-09-16T12:00:00.000Z");

	const due = tickLivestreamClock(
		on,
		{
			nowPlayingItemId: "a",
			nowPlayingSlotIndex: 2,
			playheadSec: 9,
			skipEpoch: 3,
		},
		Date.parse("2026-09-17T01:00:00.000Z"),
	);
	assert.equal(due.restarted, true);
	assert.equal(due.playhead.nowPlayingSlotIndex, 0);
	assert.equal(due.playhead.skipEpoch, 4);
	assert.equal(due.settings.sessionEpoch, 2);

	const manual = applyLivestreamRestart(on, {
		nowPlayingItemId: "a",
		nowPlayingSlotIndex: 1,
		playheadSec: 4,
		skipEpoch: 1,
	});
	assert.equal(manual.settings.enabled, true);
	assert.equal(manual.playhead.nowPlayingSlotIndex, 0);
});

test("loop:false without endItem is invalid", () => {
	assert.throws(() => assertLoopValid(defaultSettings(false)), /endItem/);
	assert.doesNotThrow(() =>
		assertLoopValid({
			...defaultSettings(false),
			endItem: { id: "e", kind: "source", url: "https://x/e.mp4" },
		}),
	);
});

test("classify photos and audio from name or type", () => {
	assert.equal(classifySourceMedia("still.png"), "image");
	assert.equal(classifySourceMedia("clip", "", "image/jpeg"), "image");
	assert.equal(classifySourceMedia("bed.mp3"), "audio");
	assert.equal(classifySourceMedia("talk.wav", "", "audio/mpeg"), "audio");
	assert.equal(classifySourceMedia("one.MP4"), "video");
});

test("photo sources default to an 8s hold", () => {
	const s = parseSettings({
		items: [{ id: "p", kind: "source", url: "https://x/a.jpg", name: "a.jpg" }],
	});
	const item = s.items[0];
	assert.ok(item && item.kind === "source");
	assert.equal(item.mediaKind, "image");
	assert.equal(item.durationSec, DEFAULT_IMAGE_HOLD_SEC);
});

test("source item needs url or fileId", () => {
	assert.equal(sourceItemInputValid({ id: "1", kind: "source" }), false);
	assert.equal(
		sourceItemInputValid({ id: "1", kind: "source", url: "https://x/a.mp4" }),
		true,
	);
	assert.equal(
		sourceItemInputValid({ id: "1", kind: "source", fileId: "f1" }),
		true,
	);
});

test("reorder must be a permutation", () => {
	const s = addItems(defaultSettings(), [
		{ id: "a", kind: "source", url: "https://x/a.mp4" },
		{ id: "b", kind: "source", url: "https://x/b.mp4" },
	]);
	const next = reorderItems(s, ["b", "a"]);
	assert.deepEqual(
		next.items.map((i) => i.id),
		["b", "a"],
	);
	assert.throws(() => reorderItems(s, ["a"]), /differs/);
	assert.equal(sameMembership(["a", "b"], ["b", "a"]), true);
});

test("template group expands to every non-ignored merge row", () => {
	const s = addItems(defaultSettings(), [
		{ id: "g", kind: "template_group", pipelineId: "p", groupId: "grp" },
	]);
	const slots = expandPlaylist(s, {
		g: [
			{ id: "r1", title: "One" },
			{ id: "r2", title: "Skip", ignored: true },
			{ id: "r3", title: "Three" },
		],
	});
	assert.equal(slots.length, 2);
	assert.equal(slots[0]?.rowId, "r1");
	assert.equal(slots[1]?.rowId, "r3");
	assert.equal(slots[1]?.rowIndex, 1);
});

test("empty merge table is one fallbacks slot", () => {
	const s = addItems(defaultSettings(), [
		{ id: "g", kind: "template_group", pipelineId: "p", groupId: "grp" },
	]);
	assert.equal(expandPlaylist(s, {}).length, 1);
	assert.equal(expandPlaylist(s, { g: [] })[0]?.rowId, null);
});

test("once-through hold lands on looping bumper", () => {
	const s = {
		...defaultSettings(false),
		endItem: { id: "end", kind: "source" as const, url: "https://x/end.mp4" },
		items: [{ id: "a", kind: "source" as const, url: "https://x/a.mp4" }],
	};
	const slots = expandPlaylist(s, {});
	assert.equal(slots.length, 2);
	assert.equal(slots[1]?.isBumper, true);
	const after = advancePlayhead(slots, {
		nowPlayingItemId: "a",
		nowPlayingSlotIndex: 0,
		playheadSec: 9,
		skipEpoch: 0,
	}, { ended: true, loop: false });
	assert.equal(after.nowPlayingItemId, "end");
	const hold = advancePlayhead(slots, after, { ended: true, loop: false });
	assert.equal(hold.nowPlayingItemId, "end");
	assert.equal(hold.skipEpoch, after.skipEpoch);
	assert.equal(slotIndexAfterEnded(slots, 0, false), 1);
	assert.equal(slotIndexAfterEnded(slots, 1, false), 1);
	assert.equal(slotIndexAfterEnded([{ isBumper: false }, { isBumper: false }], 1, true), 0);
});

test("remove now-playing bumps skip_epoch", () => {
	const s = addItems(defaultSettings(), [
		{ id: "a", kind: "source", url: "https://x/a.mp4" },
		{ id: "b", kind: "source", url: "https://x/b.mp4" },
	]);
	const playhead = {
		nowPlayingItemId: "a",
		nowPlayingSlotIndex: 0,
		playheadSec: 0,
		skipEpoch: 2,
	};
	const { settings, removedNowPlaying } = removeItems(s, ["a"], playhead);
	assert.equal(removedNowPlaying, true);
	const slots = expandPlaylist(settings, {});
	const next = playheadAfterRemove(slots, playhead, true);
	assert.equal(next.nowPlayingItemId, "b");
	assert.ok(next.skipEpoch > playhead.skipEpoch);
});

test("Livestream 1, 2, … skips taken names and generic aliases", () => {
	assert.equal(nextLivestreamName([]), "Livestream 1");
	assert.equal(nextLivestreamName(["Livestream 1", "Livestream 3"]), "Livestream 2");
	assert.equal(nextLivestreamName(["livestream 1", "Livestream 2"]), "Livestream 3");
	assert.equal(isGenericLivestreamName("stream-probe"), true);
	assert.equal(isGenericLivestreamName("New Livestream"), true);
	assert.equal(isGenericLivestreamName("Livestream 1"), false);
});

test("canvas pixels and nearest product ratio", () => {
	assert.deepEqual(canvasPixels("16:9"), { width: 1920, height: 1080 });
	assert.deepEqual(canvasPixels("9:16"), { width: 1080, height: 1920 });
	assert.deepEqual(canvasPixels("1:1"), { width: 1080, height: 1080 });
	assert.deepEqual(canvasPixels("4:5"), { width: 1080, height: 1350 });
	assert.equal(ratioFromPixels(1920, 1080), "16:9");
	assert.equal(ratioFromPixels(1080, 1920), "9:16");
	assert.equal(ratioFromPixels(1280, 720), "16:9");
	assert.equal(ratioFromPixels(1080, 1080), "1:1");
	assert.equal(ratioFromPixels(1080, 1440), "3:4");
	assert.equal(parseCanvasRatio("16x10"), "8:5");
	assert.equal(ratioFromPixels(1920, 1200), "8:5");
	assert.equal(ratioFromPixels(0, 1080), null);
	assert.equal(ratiosMatch("16:9", "1920:1080"), true);
	assert.equal(ratiosMatch("4:5", "3:4"), false);
	assert.deepEqual(
		playlistCanvasPixels({
			canvasRatio: "16:10",
			canvasWidth: 1920,
			canvasHeight: 1200,
		}),
		{ width: 1920, height: 1200 },
	);
});

test("collectTemplateAudio finds Shotstack and OpenReel MP3s", () => {
	const shotstack = collectTemplateAudio({
		timeline: {
			duration: 12,
			soundtrack: { src: "https://cdn.example/bed.mp3", volume: 0.4 },
			tracks: [
				{
					clips: [
						{
							asset: { type: "audio", src: "https://cdn.example/vo.mp3" },
							start: 1,
							length: 5,
							volume: 0.8,
						},
						{
							asset: { type: "video", src: "https://cdn.example/clip.mp4" },
							start: 0,
							length: 8,
						},
					],
				},
			],
		},
	});
	assert.equal(shotstack.length, 2);
	assert.equal(shotstack[0]?.url, "https://cdn.example/bed.mp3");
	assert.equal(shotstack[1]?.url, "https://cdn.example/vo.mp3");
	assert.equal(shotstack[1]?.start, 1);

	const openreel = collectTemplateAudio({
		mediaLibrary: {
			items: [
				{
					id: "a1",
					type: "audio",
					originalUrl: "https://cdn.example/hook.mp3",
				},
			],
		},
		timeline: {
			tracks: [
				{
					type: "audio",
					muted: false,
					clips: [
						{
							mediaId: "a1",
							startTime: 0,
							duration: 8,
							inPoint: 0.5,
							volume: 1,
						},
					],
				},
			],
		},
	});
	assert.equal(openreel.length, 1);
	assert.equal(openreel[0]?.url, "https://cdn.example/hook.mp3");
	assert.equal(openreel[0]?.offset, 0.5);
	assert.equal(
		collectTemplateAudio({
			timeline: { tracks: [{ clips: [{ asset: { type: "audio", src: "http://insecure/a.mp3" }, length: 3 }] }] },
		}).length,
		0,
	);
});
