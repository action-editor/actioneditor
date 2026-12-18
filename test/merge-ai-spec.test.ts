import assert from "node:assert/strict";
import { test } from "node:test";
import { withClipTiming } from "../lib/clip/timing";
import { expandBoundVideoToHops } from "../lib/bulk-generate/merge-ai-place";
import {
	aiStorylineJsonError,
	applyMergeAiLibraryStills,
	hashMergeAiSpec,
	isMergeAiReady,
	mergeAiMissingAvatarStill,
	mergeAiPlaceBlockedReason,
	normalizeMergeRowAiContent,
	parseAiStorylineDraft,
	resolveMergeAiSpec,
	stringifyAiStorylineDraft,
	emptyAiStorylineDraft,
	emptyEditorScene,
	type MergeAiSpec,
	type MergeRowAiContent,
} from "../lib/bulk-generate/merge-ai-spec";
import { createMergeRow, normalizeMergeData } from "../lib/bulk-generate/merge-data";
import type { ShotstackEdit } from "../lib/bulk-generate/combine";

function row(values: Record<string, string>, ai?: MergeRowAiContent) {
	return { ...createMergeRow(values), ...(ai ? { aiContent: ai } : {}) };
}

test("flat i2v + voiceover compiles to one talking scene", () => {
	const spec = resolveMergeAiSpec(
		row({
			AI_PROMPT: "Walk across the kitchen",
			AI_IMAGE: "https://cdn.test/start.jpg",
			AI_VOICEOVER: "This mug keeps coffee hot.",
			AI_VOICE: "af_heart",
			AI_AVATAR: "av-ann",
		}),
	);
	assert.ok(spec);
	assert.equal(spec.kind, "storyline");
	if (spec.kind !== "storyline") return;
	assert.equal(spec.scenes.length, 1);
	assert.equal(spec.scenes[0].motionPrompt, "Walk across the kitchen");
	assert.equal(spec.scenes[0].lines[0].script, "This mug keeps coffee hot.");
	assert.equal(spec.scenes[0].lines[0].voiceId, "af_heart");
	assert.equal(spec.scenes[0].startFrameUrl, "https://cdn.test/start.jpg");
	assert.equal(spec.targetKey, "CLIP_SRC");
});

test("a long voiceover overflow-splits into more scenes", () => {
	const words = Array.from({ length: 20 }, (_, i) => `word${i + 1}`).join(" ");
	const spec = resolveMergeAiSpec(
		row({
			AI_PROMPT: "Keep walking",
			AI_VOICEOVER: words,
		}),
	);
	assert.ok(spec?.kind === "storyline");
	if (spec?.kind !== "storyline") return;
	assert.ok(spec.scenes.length >= 2);
	assert.ok((spec.scenes[0].lines[0].script.split(/\s+/).length) <= 12);
});

test("flat compose (3 images + prompt) is a still spec", () => {
	const spec = resolveMergeAiSpec(
		row({
			AI_MODE: "compose",
			AI_PROMPT: "Combine the product on a marble counter",
			AI_IMAGE_1: "https://cdn.test/a.jpg",
			AI_IMAGE_2: "https://cdn.test/b.jpg",
			AI_IMAGE_3: "https://cdn.test/c.jpg",
			AI_TARGET: "HERO_IMAGE",
		}),
	);
	assert.deepEqual(spec, {
		kind: "still",
		mode: "compose",
		prompt: "Combine the product on a marble counter",
		images: [
			"https://cdn.test/a.jpg",
			"https://cdn.test/b.jpg",
			"https://cdn.test/c.jpg",
		],
		targetKey: "HERO_IMAGE",
	});
});

test("JSON scenes win over flat columns", () => {
	const spec = resolveMergeAiSpec(
		row({
			AI_PROMPT: "ignored flat prompt",
			AI_VOICEOVER: "ignored",
			AI_STORYLINE: JSON.stringify({
				layout: "shared_scene",
				targetKey: "CLIP_SRC",
				scenes: [
					{
						motionPrompt: "Talking hop",
						durationSec: 5,
						script: "Hello there friend.",
						voiceId: "af_heart",
					},
					{
						motionPrompt: "Motion only",
						durationSec: 4,
					},
				],
			}),
		}),
	);
	assert.ok(spec?.kind === "storyline");
	if (spec?.kind !== "storyline") return;
	assert.equal(spec.scenes.length, 2);
	assert.equal(spec.scenes[0].lines[0].script, "Hello there friend.");
	assert.equal(spec.scenes[1].lines[0].script, "");
	assert.equal(spec.scenes[1].durationSec, 4);
});

test("empty prompt is ordinary merge", () => {
	assert.equal(resolveMergeAiSpec(row({ FIRST_NAME: "Jane" })), null);
	assert.equal(resolveMergeAiSpec(row({ AI_PROMPT: "   " })), null);
});

test("invalid AI_STORYLINE JSON does not fall through to flat columns", () => {
	assert.equal(aiStorylineJsonError("{"), "AI_STORYLINE is not valid JSON");
	assert.equal(aiStorylineJsonError(""), null);
	const spec = resolveMergeAiSpec(
		row({
			AI_STORYLINE: "{ not json",
			AI_PROMPT: "Walk across the kitchen",
			AI_IMAGE: "https://cdn.test/start.jpg",
		}),
	);
	assert.deepEqual(spec, {
		kind: "invalid",
		error: "AI_STORYLINE is not valid JSON",
	});
});

test("applyMergeAiLibraryStills fills a bare avatar id for I2V", () => {
	const spec = resolveMergeAiSpec(
		row({
			AI_PROMPT: "Walk across the kitchen",
			AI_AVATAR: "av-ann",
			AI_VOICEOVER: "This mug keeps coffee hot.",
		}),
	);
	assert.equal(spec?.kind, "storyline");
	if (spec?.kind !== "storyline") return;
	assert.equal(spec.avatars["av-ann"], "");
	assert.equal(spec.scenes[0].startFrameUrl, null);
	const resolved = applyMergeAiLibraryStills(spec, [
		{
			id: "av-ann",
			sourceImages: [{ url: "https://cdn.test/ann.jpg" }],
		},
	]);
	assert.equal(resolved.kind, "storyline");
	if (resolved.kind !== "storyline") return;
	assert.equal(resolved.avatars["av-ann"], "https://cdn.test/ann.jpg");
	assert.equal(resolved.scenes[0].startFrameUrl, "https://cdn.test/ann.jpg");
	assert.equal(mergeAiMissingAvatarStill(resolved), null);
	assert.match(mergeAiMissingAvatarStill(spec) ?? "", /av-ann/);
});

test("specHash match plus ready hops skips regenerate", () => {
	const spec = resolveMergeAiSpec(
		row({ AI_PROMPT: "Walk", AI_IMAGE: "https://cdn.test/s.jpg" }),
	);
	assert.ok(spec);
	const hash = hashMergeAiSpec(spec);
	const ai: MergeRowAiContent = {
		specHash: hash,
		status: "ready",
		hops: [{ url: "https://cdn.test/hop0.mp4", durationSec: 5, status: "done" }],
	};
	assert.equal(isMergeAiReady(ai, spec), true);
	assert.equal(
		isMergeAiReady({ ...ai, specHash: "different" }, spec),
		false,
	);
});

test("gate: missing or running hops block place + render", () => {
	assert.match(
		mergeAiPlaceBlockedReason(
			[{ url: "https://cdn.test/a.mp4", durationSec: 5, status: "running" }],
			1,
		) ?? "",
		/Wait for every hop/,
	);
	assert.match(
		mergeAiPlaceBlockedReason(
			[{ url: "https://cdn.test/a.mp4", durationSec: 5, status: "done" }],
			3,
		) ?? "",
		/Wait for every hop/,
	);
	assert.match(
		mergeAiPlaceBlockedReason(
			[{ url: "https://cdn.test/a.mp4", durationSec: 5, status: "failed" }],
			1,
		) ?? "",
		/failed/,
	);
	assert.equal(
		mergeAiPlaceBlockedReason(
			[
				{ url: "https://cdn.test/a.mp4", durationSec: 4, status: "done" },
				{ url: "https://cdn.test/b.mp4", durationSec: 5, status: "done" },
				{ url: "https://cdn.test/c.mp4", durationSec: 2.4, status: "done" },
			],
			3,
		),
		null,
	);
});

test("sequential expansion: 3 hops become 3 clips with source length", () => {
	const edit: ShotstackEdit = {
		merge: [{ find: "CLIP_SRC", replace: "https://cdn.test/fallback.mp4" }],
		timeline: {
			tracks: [
				{
					clips: [
						withClipTiming(
							{
								id: "src",
								asset: { type: "video", src: "{{ CLIP_SRC }}" },
								start: 5,
								length: 4,
							},
							{ length: "source", anchor: "start" },
							"src",
						),
					],
				},
			],
		},
	};
	const hops = [
		{ url: "https://cdn.test/h0.mp4", durationSec: 4, status: "done" },
		{ url: "https://cdn.test/h1.mp4", durationSec: 5, status: "done" },
		{ url: "https://cdn.test/h2.mp4", durationSec: 2.4, status: "done" },
	];
	assert.equal(expandBoundVideoToHops(edit, "CLIP_SRC", hops, 3), null);
	const clips = edit.timeline!.tracks[0].clips as Array<Record<string, unknown>>;
	assert.equal(clips.length, 3);
	assert.deepEqual(
		clips.map((c) => [c.start, c.length]),
		[
			[5, 4],
			[9, 5],
			[14, 2.4],
		],
	);
	assert.equal((clips[0].asset as { src: string }).src, hops[0].url);
	assert.equal((clips[1].asset as { src: string }).src, hops[1].url);
	const t0 = clips[0].openreelTiming as { length: string };
	const t1 = clips[1].openreelTiming as { length: string; anchor: string; afterClipId: string };
	assert.equal(t0.length, "source");
	assert.equal(t1.length, "source");
	assert.equal(t1.anchor, "after");
	assert.equal(t1.afterClipId, "src");
});

test("normalizeMergeData keeps aiContent on a row", () => {
	const data = normalizeMergeData({
		rows: [
			{
				id: "a",
				values: { AI_PROMPT: "Walk" },
				aiContent: {
					specHash: "abc",
					status: "ready",
					hops: [{ url: "https://cdn.test/h.mp4", durationSec: 5 }],
				},
			},
		],
	});
	assert.equal(data.rows[0].aiContent?.specHash, "abc");
	assert.equal(data.rows[0].aiContent?.hops?.[0].url, "https://cdn.test/h.mp4");
});

test("scenes-only JSON array is accepted", () => {
	const spec = resolveMergeAiSpec(
		row({
			AI_STORYLINE: JSON.stringify([
				{ motionPrompt: "One", durationSec: 5 },
				{ motionPrompt: "Two", script: "Hi" },
			]),
		}),
	);
	assert.ok(spec?.kind === "storyline");
	if (spec?.kind !== "storyline") return;
	assert.equal(spec.scenes.length, 2);
	assert.equal(spec.scenes[1].lines[0].script, "Hi");
});

test("parseAiStorylineDraft keeps empty scenes and does not overflow-split", () => {
	const words = Array.from({ length: 20 }, (_, i) => `word${i + 1}`).join(" ");
	const draft = parseAiStorylineDraft(
		JSON.stringify({
			layout: "alternate",
			targetKey: "CLIP_SRC",
			scenes: [
				{ motionPrompt: "", durationSec: 5 },
				{ motionPrompt: "Keep walking", script: words, durationSec: 5 },
			],
		}),
	);
	assert.ok(draft);
	assert.equal(draft.layout, "alternate");
	assert.equal(draft.scenes.length, 2);
	assert.equal(draft.scenes[0].motionPrompt, "");
	assert.equal(draft.scenes[0].lines[0].script, "");
	assert.equal(draft.scenes[1].lines[0].script, words);
	const roundTrip = parseAiStorylineDraft(stringifyAiStorylineDraft(draft));
	assert.equal(roundTrip?.scenes.length, 2);
	assert.equal(roundTrip?.scenes[0].motionPrompt, "");
	const spec = resolveMergeAiSpec(
		row({ AI_STORYLINE: stringifyAiStorylineDraft(draft) }),
	);
	assert.equal(spec?.kind, "storyline");
	if (spec?.kind !== "storyline") return;
	assert.ok(spec.scenes.length >= 2);
	assert.notEqual(spec.scenes[0].lines[0].script, words);
});

test("clearing a storyline voiceover keeps the typed length", () => {
	const draft = emptyAiStorylineDraft();
	draft.scenes[0] = {
		...emptyEditorScene(0),
		motionPrompt: "walk",
		durationSec: 3,
		lines: [{ script: "hello there everyone", startSec: 0 }],
	};
	const cleared = {
		...draft,
		scenes: [
			{
				...draft.scenes[0],
				lines: [{ script: "", startSec: 0 }],
				durationSec: 3,
			},
		],
	};
	const round = parseAiStorylineDraft(stringifyAiStorylineDraft(cleared));
	assert.equal(round?.scenes[0]?.lines[0]?.script, "");
	assert.equal(round?.scenes[0]?.durationSec, 3);
});

test("unused still spec type export stays aligned", () => {
	const spec: MergeAiSpec = {
		kind: "still",
		mode: "t2i",
		prompt: "A red mug",
		images: [],
		targetKey: "HERO_IMAGE",
	};
	assert.ok(hashMergeAiSpec(spec));
	assert.equal(
		isMergeAiReady(
			normalizeMergeRowAiContent({
				specHash: hashMergeAiSpec(spec),
				stillUrl: "https://cdn.test/still.jpg",
				status: "ready",
			}),
			spec,
		),
		true,
	);
});
