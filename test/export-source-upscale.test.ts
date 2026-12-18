/**
 * findSourcesNeedingUpscale — which timeline footage is too soft for the export
 * size, and what gets built once.
 *
 * The behaviours worth pinning: captions/text never upscale, the long original
 * is never destroyed, two trims of one parent are two children, a covering
 * child is reused, and a replaced parent invalidates its children.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	buildExtendTrimNeed,
	childTimeToParentTime,
	derivedMediaName,
	findSourcesNeedingUpscale,
	isAlreadyLargeRefusal,
	lineageCovers,
	mediaRevision,
	parentTimeToChildTime,
	parentWindowForTrim,
	pickUpscaleScale,
	planUpscaleChunks,
	resolveClipSource,
	trimEscapesLineage,
	UPSCALE_MAX_FRAMES,
	upscaleChunkSeconds,
} from "../packages/actioneditor-core/src/export/source-upscale";
import type {
	MediaItem,
	Project,
	SourceLineage,
} from "../packages/actioneditor-core/src/types/project";
import type { Clip, Track } from "../packages/actioneditor-core/src/types/timeline";
import { applyPersistedMediaFlags } from "../lib/editor/ext-sync";
import {
	openReelToShotstack,
	shotstackToOpenReel,
} from "../lib/template/converter";

function media(
	id: string,
	over: Partial<MediaItem> & Partial<MediaItem["metadata"]> = {},
): MediaItem {
	const {
		duration,
		width,
		height,
		fileSize,
		...rest
	} = over as Record<string, never> & Partial<MediaItem>;
	return {
		id,
		name: `${id}.mp4`,
		type: "video",
		fileHandle: null,
		blob: null,
		metadata: {
			duration: (duration as unknown as number) ?? 3600,
			width: (width as unknown as number) ?? 1280,
			height: (height as unknown as number) ?? 720,
			frameRate: 30,
			codec: "h264",
			sampleRate: 48000,
			channels: 2,
			fileSize: (fileSize as unknown as number) ?? 1000,
		},
		thumbnailUrl: null,
		waveformData: null,
		originalUrl: `https://cdn.test/${id}.mp4`,
		...(rest as Partial<MediaItem>),
	} as MediaItem;
}

function clip(id: string, mediaId: string, inPoint: number, outPoint: number): Clip {
	return {
		id,
		mediaId,
		trackId: "t1",
		startTime: 0,
		duration: outPoint - inPoint,
		inPoint,
		outPoint,
		effects: [],
		audioEffects: [],
		transform: {} as Clip["transform"],
		volume: 1,
		keyframes: [],
	} as Clip;
}

function track(type: Track["type"], clips: Clip[], id = "t1"): Track {
	return {
		id,
		type,
		name: type,
		clips,
		transitions: [],
		locked: false,
		hidden: false,
		muted: false,
		solo: false,
	};
}

function project(items: MediaItem[], tracks: Track[]): Project {
	return {
		id: "p1",
		name: "p",
		createdAt: 0,
		modifiedAt: 0,
		settings: {
			width: 1920,
			height: 1080,
			frameRate: 30,
			sampleRate: 48000,
			channels: 2,
		},
		mediaLibrary: { items },
		timeline: { tracks, subtitles: [], duration: 120, markers: [] },
	} as Project;
}

const FOUR_K = [3840, 2160] as const;

test("720p footage exported at 4K needs an upscale", () => {
	const p = project(
		[media("m1", { duration: 60 })],
		[track("video", [clip("c1", "m1", 0, 60)])],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 1);
	assert.equal(scan.needs[0].parentMediaId, "m1");
	// The clip uses the whole 60s file, so there is nothing to cut away first.
	assert.equal(scan.needs[0].action, "upscale");
	assert.equal(scan.needs[0].scale, 2);
	assert.deepEqual(scan.needs[0].clipIds, ["c1"]);
});

test("the same clip exported at 720p needs nothing", () => {
	const p = project(
		[media("m1", { duration: 60 })],
		[track("video", [clip("c1", "m1", 0, 60)])],
	);
	const scan = findSourcesNeedingUpscale(p, 1280, 720);
	assert.equal(scan.needs.length, 0);
	assert.equal(scan.skipped[0].reason, "already-sharp");
});

test("text, captions, audio and 3D tracks are never upscaled", () => {
	const p = project(
		[media("m1", { duration: 60 }), media("a1", { type: "audio" })],
		[
			track("text", [clip("c1", "m1", 0, 60)], "t-text"),
			track("captions", [clip("c2", "m1", 0, 60)], "t-cap"),
			track("scene3d", [clip("c3", "m1", 0, 60)], "t-3d"),
			track("audio", [clip("c4", "a1", 0, 60)], "t-aud"),
		],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 0);
	assert.equal(scan.skipped.length, 0);
});

test("a two-minute window of an hour is materialized, not the whole hour", () => {
	const p = project(
		[media("m1", { duration: 3600 })],
		[track("video", [clip("c1", "m1", 600, 720)])],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 1);
	const need = scan.needs[0];
	assert.equal(need.action, "materialize");
	assert.equal(need.windowStartSec, 600);
	assert.equal(need.windowEndSec, 720);
	assert.equal(need.windowDurationSec, 120);
	// 120s of 30 fps footage in pieces of at most 720 frames (23.2 s) is six passes.
	assert.equal(need.chunks, 6);
});

test("two trims of one parent are two children; the parent is untouched", () => {
	const p = project(
		[media("m1", { duration: 3600 })],
		[
			track("video", [
				clip("c1", "m1", 10, 70),
				clip("c2", "m1", 900, 960),
			]),
		],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 2);
	assert.deepEqual(
		scan.needs.map((n) => [n.windowStartSec, n.windowEndSec]),
		[
			[10, 70],
			[900, 960],
		],
	);
	// Nothing in the scan proposes removing or overwriting the parent.
	for (const need of scan.needs) {
		assert.equal(need.parentMediaId, "m1");
		assert.notEqual(need.action, "retarget");
	}
});

test("two clips wanting the identical window share one job", () => {
	const p = project(
		[media("m1", { duration: 3600 })],
		[
			track("video", [
				clip("c1", "m1", 10, 70),
				clip("c2", "m1", 10, 70),
			]),
		],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 1);
	assert.deepEqual(scan.needs[0].clipIds, ["c1", "c2"]);
});

test("a clip already on a covering child is skipped as already-prepared", () => {
	const parent = media("m1", { duration: 3600 });
	const lineage: SourceLineage = {
		parentMediaId: "m1",
		windowStartSec: 600,
		windowEndSec: 720,
		parentWidth: 1280,
		parentHeight: 720,
		parentRevision: mediaRevision(parent),
		upscaledTo: { width: 3840, height: 2160 },
	};
	const child = media("m1-4k", {
		duration: 120,
		width: 3840,
		height: 2160,
		sourceLineage: lineage,
	});
	const p = project(
		[parent, child],
		[track("video", [clip("c1", "m1-4k", 0, 120)])],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 0);
	assert.equal(scan.skipped[0].reason, "already-prepared");
});

test("a covering child is reused by a second clip still on the parent", () => {
	const parent = media("m1", { duration: 3600 });
	const child = media("m1-4k", {
		duration: 120,
		width: 3840,
		height: 2160,
		sourceLineage: {
			parentMediaId: "m1",
			windowStartSec: 600,
			windowEndSec: 720,
			parentWidth: 1280,
			parentHeight: 720,
			parentRevision: mediaRevision(parent),
			upscaledTo: { width: 3840, height: 2160 },
		},
	});
	// The second clip asks for a sub-window of what the child already holds.
	const p = project(
		[parent, child],
		[track("video", [clip("c2", "m1", 620, 700)])],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 1);
	assert.equal(scan.needs[0].action, "retarget");
	assert.equal(scan.needs[0].reuseMediaId, "m1-4k");
});

test("a clip still on the parent with no child needs work", () => {
	const parent = media("m1", { duration: 3600 });
	const child = media("m1-4k", {
		duration: 60,
		width: 3840,
		height: 2160,
		sourceLineage: {
			parentMediaId: "m1",
			windowStartSec: 0,
			windowEndSec: 60,
			parentWidth: 1280,
			parentHeight: 720,
			parentRevision: mediaRevision(parent),
			upscaledTo: { width: 3840, height: 2160 },
		},
	});
	const p = project(
		[parent, child],
		[track("video", [clip("c2", "m1", 2000, 2060)])],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 1);
	assert.equal(scan.needs[0].action, "materialize");
});

test("replacing the parent's bytes makes its children stale", () => {
	const oldParent = media("m1", { duration: 3600 });
	const staleLineage: SourceLineage = {
		parentMediaId: "m1",
		windowStartSec: 600,
		windowEndSec: 720,
		parentWidth: 1280,
		parentHeight: 720,
		parentRevision: mediaRevision(oldParent),
		upscaledTo: { width: 3840, height: 2160 },
	};
	// Same id, different bytes.
	const newParent = media("m1", { duration: 3600, fileSize: 999999 });
	const child = media("m1-4k", {
		duration: 120,
		width: 3840,
		height: 2160,
		sourceLineage: staleLineage,
	});

	assert.equal(
		lineageCovers(
			staleLineage,
			"m1",
			mediaRevision(newParent),
			600,
			720,
			3840,
		),
		false,
	);

	const p = project(
		[newParent, child],
		[track("video", [clip("c1", "m1", 600, 720)])],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 1);
	assert.equal(scan.needs[0].action, "materialize");
});

test("a child upscaled only to 1080p does not satisfy a 4K export", () => {
	const parent = media("m1", { duration: 3600 });
	const lineage: SourceLineage = {
		parentMediaId: "m1",
		windowStartSec: 0,
		windowEndSec: 60,
		parentWidth: 1280,
		parentHeight: 720,
		parentRevision: mediaRevision(parent),
		upscaledTo: { width: 1920, height: 1080 },
	};
	assert.equal(lineageCovers(lineage, "m1", lineage.parentRevision, 0, 60, 3840), false);
	assert.equal(lineageCovers(lineage, "m1", lineage.parentRevision, 0, 60, 1920), true);
});

test("images below the export size need upscaling too", () => {
	const p = project(
		[media("i1", { type: "image", duration: 0, width: 800, height: 450 })],
		[track("image", [clip("c1", "i1", 0, 5)])],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 1);
	assert.equal(scan.needs[0].mediaType, "image");
	assert.equal(scan.needs[0].action, "upscale");
	assert.equal(scan.needs[0].windowDurationSec, 0);
	assert.equal(scan.needs[0].chunks, 1);
});

test("0x0 metadata is 'probe me', not 'already sharp'", () => {
	const p = project(
		[media("m1", { width: 0, height: 0 })],
		[track("video", [clip("c1", "m1", 0, 10)])],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	assert.equal(scan.needs.length, 0);
	assert.equal(scan.skipped[0].reason, "unknown-size");
});

test("a source that even 4x cannot process is reported, not silently dropped", () => {
	const p = project(
		[media("m1", { width: 2560, height: 1440, duration: 30 })],
		[track("video", [clip("c1", "m1", 0, 30)])],
	);
	const scan = findSourcesNeedingUpscale(p, 7680, 4320);
	assert.equal(scan.needs.length, 0);
	assert.equal(scan.skipped[0].reason, "exceeds-worker-limit");
});

test("scale picks the smallest step that reaches the target", () => {
	assert.equal(pickUpscaleScale(1280, 720, 2560), 2);
	assert.equal(pickUpscaleScale(960, 540, 3840), 4);
	// 480p can't reach 4K at all, so take the biggest legal step rather than skip.
	assert.equal(pickUpscaleScale(854, 480, 3840), 4);
	assert.equal(pickUpscaleScale(2560, 1440, 7680), null);
	assert.equal(pickUpscaleScale(0, 0, 3840), null);
});

test("lineage keeps the clip pointed at parent time", () => {
	const parent = media("m1", { duration: 3600 });
	const lineage: SourceLineage = {
		parentMediaId: "m1",
		windowStartSec: 600,
		windowEndSec: 720,
		parentWidth: 1280,
		parentHeight: 720,
		parentRevision: mediaRevision(parent),
		upscaledTo: { width: 3840, height: 2160 },
	};
	const child = media("m1-4k", {
		duration: 120,
		width: 3840,
		height: 2160,
		sourceLineage: lineage,
	});

	const resolved = resolveClipSource(
		clip("c1", "m1-4k", 10, 40),
		child,
		[parent, child],
	);
	assert.equal(resolved.parent.id, "m1");
	assert.equal(resolved.onChild, true);
	assert.equal(resolved.windowStartSec, 610);
	assert.equal(resolved.windowEndSec, 640);

	// A transcript cue at parent time 605 lands 5s into the child.
	assert.equal(parentTimeToChildTime(lineage, 605), 5);
	assert.equal(parentTimeToChildTime(lineage, 30), null);
	assert.equal(childTimeToParentTime(lineage, 5), 605);
});

test("extending a trim past the child's window rematerializes from the parent", () => {
	const lineage: SourceLineage = {
		parentMediaId: "m1",
		windowStartSec: 600,
		windowEndSec: 720,
		parentWidth: 1280,
		parentHeight: 720,
		parentRevision: "r1",
		upscaledTo: { width: 3840, height: 2160 },
	};
	// Inside the 120s window: a plain local trim.
	assert.equal(trimEscapesLineage(lineage, 10, 100), false);
	// Dragging the out-point past the end of the child: needs the parent.
	assert.equal(trimEscapesLineage(lineage, 10, 200), true);

	const window = parentWindowForTrim(lineage, 0, 200, 3600);
	assert.equal(window.windowStartSec, 600);
	assert.equal(window.windowEndSec, 800);

	// Clamp is the PARENT's duration, not the child's.
	const clamped = parentWindowForTrim(lineage, 0, 5000, 3600);
	assert.equal(clamped.windowEndSec, 3600);
});

test("an escaped trim becomes a runnable job against the parent", () => {
	const parent = media("m1", { duration: 3600 });
	const lineage: SourceLineage = {
		parentMediaId: "m1",
		windowStartSec: 600,
		windowEndSec: 720,
		parentWidth: 1280,
		parentHeight: 720,
		parentRevision: mediaRevision(parent),
		upscaledTo: { width: 3840, height: 2160 },
	};
	const child = media("m1-4k", {
		duration: 120,
		width: 3840,
		height: 2160,
		sourceLineage: lineage,
	});
	const library = [parent, child];

	// A trim inside the window needs nothing — the bytes are already here.
	assert.equal(
		buildExtendTrimNeed(clip("c1", "m1-4k", 0, 100), child, library, 0, 100),
		null,
	);

	const need = buildExtendTrimNeed(
		clip("c1", "m1-4k", 0, 120),
		child,
		library,
		0,
		200,
	);
	assert.ok(need, "a trim past the child's end produces a need");
	// Cut from the PARENT, in parent time, and never destroy it.
	assert.equal(need.action, "materialize");
	assert.equal(need.parentMediaId, "m1");
	assert.equal(need.windowStartSec, 600);
	assert.equal(need.windowEndSec, 800);
	assert.equal(need.windowDurationSec, 200);
	assert.deepEqual(need.clipIds, ["c1"]);
	// Rebuilt at the sharpness it already had, not at some fresh export size.
	assert.equal(need.targetWidth, 3840);
	assert.equal(need.targetHeight, 2160);
	// 200s of 30 fps footage at the 720-frame cap (23.2 s a piece).
	assert.equal(need.chunks, 9);

	// The parent is the real limit; asking past it gets the rest, not an error.
	const toEnd = buildExtendTrimNeed(
		clip("c1", "m1-4k", 0, 120),
		child,
		library,
		0,
		9000,
	);
	assert.equal(toEnd?.windowEndSec, 3600);

	// No lineage means no parent to go back to, so nothing to offer.
	assert.equal(
		buildExtendTrimNeed(
			clip("c2", "m1", 0, 500),
			parent,
			library,
			0,
			500,
		),
		null,
	);

	// A parent that vanished from the library cannot be cut from.
	assert.equal(
		buildExtendTrimNeed(clip("c1", "m1-4k", 0, 120), child, [child], 0, 200),
		null,
	);
});

test("chunk planning respects the worker's 45s cap (slow footage; faster footage is held to 720 frames below)", () => {
	assert.deepEqual(planUpscaleChunks(0, 30), [{ startSec: 0, endSec: 30 }]);
	const chunks = planUpscaleChunks(600, 720);
	assert.equal(chunks.length, 3);
	assert.deepEqual(chunks[0], { startSec: 600, endSec: 645 });
	assert.deepEqual(chunks[2], { startSec: 690, endSec: 720 });
});

test("a piece also fits the upscaler's 720-frame cap at the footage's rate", () => {
	// 45 s of 30 fps footage is 1350 frames, which the box and the desktop app both refuse.
	assert.equal(upscaleChunkSeconds(30), 23.2);
	assert.equal(upscaleChunkSeconds(60), 11.6);
	assert.equal(upscaleChunkSeconds(15), 45, "slow footage keeps the 45 s cap");
	assert.equal(upscaleChunkSeconds(undefined), 23.2, "unknown rate: taken as 30 fps");
	for (const fps of [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120]) {
		const secs = upscaleChunkSeconds(fps);
		assert.ok(Math.ceil(secs * fps) <= UPSCALE_MAX_FRAMES, `${fps} fps: ${secs} s is ${Math.ceil(secs * fps)} frames`);
		for (const chunk of planUpscaleChunks(0, 100, secs)) {
			assert.ok(Math.ceil((chunk.endSec - chunk.startSec) * fps) <= UPSCALE_MAX_FRAMES);
		}
	}
});

test("derived children get a name that says what they are", () => {
	assert.equal(
		derivedMediaName("interview.mp4", 3840, 2160, 12, 74),
		"interview.mp4 (4K 0:12–1:14)",
	);
	assert.equal(
		derivedMediaName("shot.png", 1920, 1080, 0, 0),
		"shot.png (1080p)",
	);
});

test("totalChunks adds up across every need, for progress copy", () => {
	const p = project(
		[media("m1", { duration: 3600 })],
		[
			track("video", [
				clip("c1", "m1", 0, 120),
				clip("c2", "m1", 900, 990),
			]),
		],
	);
	const scan = findSourcesNeedingUpscale(p, ...FOUR_K);
	// 120 s and 90 s of 30 fps footage, 23.2 s a piece.
	assert.equal(scan.totalChunks, 6 + 4);
});

function videoProject() {
	return shotstackToOpenReel({
		output: { size: { width: 1920, height: 1080 }, fps: 30 },
		timeline: {
			tracks: [
				{
					clips: [
						{
							asset: {
								type: "video",
								src: "https://cdn.test/parent.mp4",
							},
							start: 0,
							length: 8,
						},
					],
				},
			],
		},
	} as never);
}

test("an upscaled clip with no URL of its own saves the original source", () => {
	const project = videoProject();
	const parent = project.mediaLibrary.items[0]!;
	const clip = project.timeline.tracks[0]!.clips[0]!;
	project.mediaLibrary.items.push({
		...parent,
		id: "child-upscale",
		name: "parent (4K)",
		originalUrl: undefined,
		sourceLineage: {
			parentMediaId: parent.id,
			windowStartSec: 12,
			windowEndSec: 20,
			parentWidth: 1280,
			parentHeight: 720,
			parentRevision: "1",
			upscaledTo: { width: 2560, height: 1440 },
		},
	});
	clip.mediaId = "child-upscale";
	clip.inPoint = 0;
	clip.outPoint = 8;
	clip.duration = 8;

	const back = openReelToShotstack(project);
	const asset = back.timeline?.tracks?.[0]?.clips?.[0]?.asset as {
		src?: string;
		trim?: number;
	};
	assert.equal(asset.src, "https://cdn.test/parent.mp4");
	assert.equal(asset.trim, 12);
});

test("an upscaled clip keeps its own lasting URL", () => {
	const project = videoProject();
	const parent = project.mediaLibrary.items[0]!;
	const clip = project.timeline.tracks[0]!.clips[0]!;
	project.mediaLibrary.items.push({
		...parent,
		id: "child-upscale",
		name: "parent (4K)",
		originalUrl: "https://cdn.test/sharp.mp4",
		sourceLineage: {
			parentMediaId: parent.id,
			windowStartSec: 12,
			windowEndSec: 20,
			parentWidth: 1280,
			parentHeight: 720,
			parentRevision: "1",
			upscaledTo: { width: 2560, height: 1440 },
		},
	});
	clip.mediaId = "child-upscale";
	clip.inPoint = 0;
	clip.outPoint = 8;

	const back = openReelToShotstack(project);
	const asset = back.timeline?.tracks?.[0]?.clips?.[0]?.asset as {
		src?: string;
		trim?: number;
	};
	assert.equal(asset.src, "https://cdn.test/sharp.mp4");
	assert.equal(asset.trim, undefined);
});

test("reload reattaches an upscaled file to its original by URL", () => {
	const items = applyPersistedMediaFlags(
		[
			{
				id: "new-child",
				name: "sharp.mp4",
				type: "video",
				originalUrl: "https://cdn.test/sharp.mp4",
				metadata: {
					width: 1920,
					height: 1080,
					duration: 8,
					frameRate: 30,
					codec: "",
					sampleRate: 0,
					channels: 0,
					fileSize: 0,
				},
			},
		],
		{
			"old-child": {
				src: "https://cdn.test/sharp.mp4",
				sourceLineage: {
					parentMediaId: "old-parent",
					parentUrl: "https://cdn.test/parent.mp4",
					windowStartSec: 12,
					windowEndSec: 20,
					parentWidth: 1280,
					parentHeight: 720,
					parentRevision: "1",
					upscaledTo: { width: 2560, height: 1440 },
				},
			},
		},
	);

	assert.equal(items.length, 2);
	const child = items.find((item) => item.id === "new-child");
	const parent = items.find(
		(item) => item.originalUrl === "https://cdn.test/parent.mp4",
	);
	assert.ok(parent);
	assert.equal(child?.sourceLineage?.parentMediaId, parent?.id);
	assert.equal(child?.sourceLineage?.windowStartSec, 12);
	assert.equal(child?.metadata?.width, 2560);
	assert.equal(parent?.metadata?.width, 1280);
	assert.equal(child?.sourceLineage?.parentUrl, undefined);
});

test("a worker 'already too large' refusal is a skip, not a failure", () => {
	// A 2400x2400 logo whose library metadata said 1080 reaches the worker,
	// which probes the real pixels and refuses. That source is sharp already.
	assert.equal(
		isAlreadyLargeRefusal(
			"Source 2400×2400 is already too large to upscale (long side would exceed 3840).",
		),
		true,
	);
	assert.equal(isAlreadyLargeRefusal("Upscale failed on the worker"), false);
	assert.equal(isAlreadyLargeRefusal("realesrgan crashed: out of memory"), false);
});

test("an unknown duration cuts the clip's window instead of sending the whole file", () => {
	// Media rehydrated from a saved template carries duration 0. The file behind
	// it can be minutes long — past the worker's 45s cap — so the scan must cut
	// the window the clip uses rather than call it "the whole file".
	const p = project(
		[media("m1", { duration: 0, width: 1920, height: 1080 })],
		[track("video", [clip("c1", "m1", 0, 6.25)])],
	);
	const need = findSourcesNeedingUpscale(p, ...FOUR_K).needs[0];
	assert.equal(need.action, "materialize");
	assert.equal(need.windowStartSec, 0);
	assert.equal(need.windowEndSec, 6.25);
	assert.equal(need.windowDurationSec, 6.25);
	assert.equal(need.chunks, 1);
});
