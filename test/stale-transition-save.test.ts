/**
 * A dipToWhite into a clip kept `transitionFrom.clipId` naming a clip that was
 * no longer in the row. Removing or replacing a clip leaves its transitions on
 * `track.transitions` (clip/remove does not prune them), and the save wrote
 * whatever it found. A save now keeps only transitions between two clips on the
 * track — what the preview can draw.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { CLIP_STATE_META_KEY, clipStateFor, liveTransitions } from "../lib/clip/state-sideband";
import { openReelToShotstack, shotstackToOpenReel, type ShotstackEdit } from "../lib/template/converter";

const edit = {
	timeline: {
		tracks: [
			{
				clips: [
					{ asset: { type: "video", src: "https://example.com/a.mp4" }, start: 0, length: 5 },
					{ asset: { type: "video", src: "https://example.com/b.mp4" }, start: 5, length: 5 },
				],
			},
		],
	},
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
} as unknown as ShotstackEdit;

const dip = (clipAId: string, clipBId: string) => ({
	id: `t-${clipAId}-${clipBId}`,
	clipAId,
	clipBId,
	type: "dipToWhite",
	duration: 0.5,
	params: {},
});

function savedMarkers(project: ReturnType<typeof shotstackToOpenReel>) {
	const saved = JSON.parse(JSON.stringify(openReelToShotstack(project))) as ShotstackEdit;
	const clips = saved.timeline.tracks.flatMap((t) => t.clips as unknown as Record<string, any>[]);
	return { saved, clips, ids: new Set(clips.map((c) => c.id).filter(Boolean)) };
}

test("liveTransitions keeps only transitions between clips on the track", () => {
	const clips = [{ id: "a" }, { id: "b" }];
	const kept = liveTransitions(clips, [dip("gone", "b"), dip("a", "b"), dip("a", "gone"), dip("b", "b")]);
	assert.deepEqual(kept.map((t) => t.id), ["t-a-b"]);
	assert.deepEqual(liveTransitions(clips, undefined), []);
});

test("a stale transition listed first no longer shadows the live one", () => {
	const clips = [{ id: "a" }, { id: "b" }];
	const state = clipStateFor({ id: "b" }, liveTransitions(clips, [dip("gone", "b"), dip("a", "b")]));
	assert.equal(state?.transitionFrom?.clipId, "a");
});

test("a save drops a transition whose source clip is gone", () => {
	const project = shotstackToOpenReel(edit);
	const track = project.timeline.tracks[0];
	const [, b] = track.clips;
	// The clip B transitioned from was removed (or re-id'd); its transition stayed.
	track.transitions = [dip("old-clip-a-id", b.id)] as never;
	const { clips } = savedMarkers(project);
	for (const clip of clips) {
		assert.equal(clip[CLIP_STATE_META_KEY]?.transitionFrom, undefined, "no dangling transitionFrom");
	}
});

test("every saved transitionFrom names a clip in the row, and a live one survives reload", () => {
	const project = shotstackToOpenReel(edit);
	const track = project.timeline.tracks[0];
	const [a, b] = track.clips;
	track.transitions = [dip("old-clip-a-id", b.id), dip(a.id, b.id)] as never;
	const { saved, clips, ids } = savedMarkers(project);
	const froms = clips.map((c) => c[CLIP_STATE_META_KEY]?.transitionFrom).filter(Boolean);
	assert.equal(froms.length, 1);
	for (const t of froms) assert.ok(ids.has(t.clipId), `transitionFrom ${t.clipId} names a saved clip`);
	assert.equal(froms[0].type, "dipToWhite");

	const reloaded = shotstackToOpenReel(saved);
	const rt = reloaded.timeline.tracks[0];
	assert.equal(rt.transitions.length, 1);
	assert.equal(rt.transitions[0].clipAId, rt.clips[0].id);
	assert.equal(rt.transitions[0].clipBId, rt.clips[1].id);
});
