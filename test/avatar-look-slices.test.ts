/**
 * Avatar look slices stay off the clip/document budget.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createFolder, upsertGroup } from "../lib/bulk-generate/template-groups";
import { emptyTemplateGroup, normalizeBulkGenerate } from "../lib/bulk-generate/types";
import { createMergeRow } from "../lib/bulk-generate/merge-data";
import { lookCanvasEdit, templateBindsClipSrc, withLookClipSrc } from "../lib/pipeline/agent/look-compose-sync";
import { AI_STORYLINE_KEY } from "../lib/bulk-generate/merge-ai-spec";
import {
	lookAnchorFromConfig,
	lookVisionGate,
	mintAvatarLookConfig,
	parseOutfitLines,
	pickLookStill,
	plannedLookActions,
} from "../lib/pipeline/agent/avatar-look-slices";
import {
	emptyPlatePrompt,
	pickEmptyBackground,
	scrubPoseWords,
} from "../lib/pipeline/agent/look-ideas";
import { mergeBulkGenerate } from "../lib/pipeline/agent/look-compose-sync";
import { normalizePipelineAgent } from "../lib/pipeline/agent/settings";
import { photoTimeOfDayFromHour, resolvePhotoTimeOfDay } from "../lib/pipeline/agent/photo-time-of-day";

const still = { url: "https://cdn/a.jpg", pinned: true, action: "standing" };
const savedIdea = { activity: "hiking", location: "park", keepClothes: true };

function agent(partial: Record<string, unknown> = {}) {
	return normalizePipelineAgent({
		timezone: "UTC",
		avatarLooks: {
			enabled: true,
			imagesPerRun: 2,
			videosPerRun: 3,
			videoMode: "i2v",
			talkingPoints: "",
		},
		...partial,
	});
}

test("looks off and empty library mint nothing", () => {
	const base = normalizeBulkGenerate(null);
	const off = mintAvatarLookConfig({
		config: base,
		agent: normalizePipelineAgent({}),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "",
		now: new Date("2026-09-22T15:00:00Z"),
	});
	assert.equal(off.jobs.length, 0);
	assert.equal(normalizePipelineAgent({}).brandIdeasPerRun, agent().brandIdeasPerRun);
	const empty = mintAvatarLookConfig({
		config: base,
		agent: agent(),
		avatarId: "avatar-1",
		refs: [],
		interests: "hiking",
		bio: "",
		voiceId: "",
		now: new Date("2026-09-22T15:00:00Z"),
	});
	assert.equal(empty.jobs.length, 0);
});

test("two images and three videos land in the day folder", () => {
	const minted = mintAvatarLookConfig({
		config: normalizeBulkGenerate(null),
		agent: agent(),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking, café",
		bio: "",
		voiceId: "",
		lookIdeas: [savedIdea],
		now: new Date("2026-09-22T15:00:00Z"),
	});
	assert.equal(minted.jobs.length, 5);
	const folder = (minted.config.groups ?? []).find((g) => g.kind === "folder");
	assert.equal(folder?.name, "September - 22 - 2026");
	const looks = (minted.config.groups ?? []).filter((g) => g.id.startsWith("slice_look_"));
	assert.equal(looks.length, 5);
	assert.ok(looks.every((g) => g.parentId === folder?.id));
	assert.ok(looks.every((g) => g.templatesByRatio?.["9:16"] === ""));
});

test("a later run the same day mints new groups", () => {
	const first = mintAvatarLookConfig({
		config: normalizeBulkGenerate({
			reframe: { enabled: true, targetRatios: ["9:16", "16:9"] },
		} as never),
		agent: agent({
			avatarLooks: {
				enabled: true,
				imagesPerRun: 1,
				videosPerRun: 0,
				videoMode: "i2v",
				talkingPoints: "",
			},
		}),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "",
		appearance: "a very heavy woman with a large protruding belly",
		lookIdeas: [savedIdea],
		now: new Date("2026-09-22T15:00:00Z"),
	});
	const second = mintAvatarLookConfig({
		config: first.config,
		agent: agent({
			avatarLooks: {
				enabled: true,
				imagesPerRun: 1,
				videosPerRun: 0,
				videoMode: "i2v",
				talkingPoints: "",
			},
		}),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "",
		appearance: "a very heavy woman with a large protruding belly",
		lookIdeas: [savedIdea],
		now: new Date("2026-09-22T18:00:00Z"),
	});
	const ids = (second.config.groups ?? [])
		.filter((g) => g.id.includes("_still_"))
		.map((g) => g.id);
	assert.equal(ids.length, 2);
	assert.equal(new Set(ids).size, 2);
	const latest = (second.config.groups ?? []).find((g) => g.id.endsWith("_still_1"));
	assert.equal(latest?.templatesByRatio?.["9:16"], "");
	assert.equal(latest?.templatesByRatio?.["16:9"], "");
});

test("a look starts from a random avatar photo even when the action is untagged", () => {
	assert.equal(pickLookStill([still])?.url, still.url);
	assert.equal(pickLookStill([{ ...still, duplicateOf: "https://cdn/b.jpg" }]), null);
	const second = { ...still, url: "https://cdn/second.jpg", action: "standing" };
	assert.equal(pickLookStill([still, second], () => 0.99)?.url, second.url);
	const minted = mintAvatarLookConfig({
		config: normalizeBulkGenerate(null),
		agent: agent(),
		avatarId: "avatar-1",
		refs: [still],
		interests: "coffee at a café",
		bio: "",
		voiceId: "",
		lookIdeas: [savedIdea],
		now: new Date("2026-09-22T15:00:00Z"),
	});
	assert.ok(minted.jobs.length > 0);
	assert.equal(minted.jobs[0]?.imageUrl, still.url);
	assert.match(minted.jobs[0]?.platePrompt ?? "", /Leave the foreground empty/);
	assert.doesNotMatch(minted.jobs[0]?.platePrompt ?? "", /people/i);
	assert.equal(minted.jobs[0]?.backgroundUrl, undefined);
});

test("talking writes a storyline hop and physique is not the interests line", () => {
	const talking = mintAvatarLookConfig({
		config: normalizeBulkGenerate(null),
		agent: agent({
			avatarLooks: {
				enabled: true,
				imagesPerRun: 0,
				videosPerRun: 1,
				videoMode: "talking",
				talkingPoints: "Say hello from the court",
			},
		}),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "voice-1",
		appearance: "a very heavy woman with a large protruding belly",
		lookIdeas: [savedIdea],
		now: new Date("2026-09-22T15:00:00Z"),
	});
	assert.equal(talking.jobs.length, 1);
	const row = talking.config.groups?.find((g) => g.id.startsWith("slice_look_"))?.mergeData?.rows?.[0];
	const story = row?.values[AI_STORYLINE_KEY] ?? "";
	assert.match(story, /Say hello from the court/);
	assert.match(story, /voice-1/);
	assert.match(talking.jobs[0]?.prompt ?? "", /much fatter body/);
	assert.doesNotMatch(talking.jobs[0]?.prompt ?? "", /^hiking\. New clothes/);
	const silent = mintAvatarLookConfig({
		config: normalizeBulkGenerate(null),
		agent: agent(),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "voice-1",
		lookIdeas: [savedIdea],
		now: new Date("2026-09-22T15:00:00Z"),
	});
	const silentRow = silent.config.groups?.find((g) => g.id.includes("_reel_"))?.mergeData?.rows?.[0];
	assert.equal(silentRow?.values[AI_STORYLINE_KEY], undefined);
});

test("vision runs before Qwen when pose or physique is missing", () => {
	const photo = { url: "https://cdn/a.jpg" };
	assert.equal(lookVisionGate([photo], ""), "tags-then-appearance");
	assert.equal(lookVisionGate([{ ...photo, action: "standing" }], ""), "appearance-then-compose");
	assert.equal(
		lookVisionGate([{ ...photo, action: "standing" }], "a very heavy woman"),
		"mint",
	);
	assert.equal(lookVisionGate([], ""), "mint");
	assert.deepEqual(parseOutfitLines('Here: ["red coat at the cafe", "gym kit"]', 2), [
		"red coat at the cafe",
		"gym kit",
	]);
});

test("compose prompt keeps the pose and the clothes and drops sit words", () => {
	const minted = mintAvatarLookConfig({
		config: normalizeBulkGenerate(null),
		agent: agent({
			avatarLooks: {
				enabled: true,
				imagesPerRun: 1,
				videosPerRun: 0,
				videoMode: "i2v",
				talkingPoints: "",
			},
		}),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "",
		now: new Date("2026-09-22T15:00:00Z"),
		lookIdeas: [{ activity: "sitting breakfast", location: "park bench", keepClothes: false }],
	});
	assert.equal(minted.jobs.length, 1);
	const prompt = minted.jobs[0]?.prompt ?? "";
	assert.match(prompt, /Keep the pose from Picture 1/);
	assert.match(prompt, /Keep the clothes from Picture 1/);
	assert.equal(scrubPoseWords("sitting breakfast"), "breakfast");
	assert.doesNotMatch(prompt, /\bsitting\b/i);
	assert.match(minted.jobs[0]?.platePrompt ?? "", /Leave the foreground empty/);
	assert.doesNotMatch(minted.jobs[0]?.platePrompt ?? "", /people/i);
	const withPlate = mintAvatarLookConfig({
		config: normalizeBulkGenerate(null),
		agent: agent({
			avatarLooks: {
				enabled: true,
				imagesPerRun: 1,
				videosPerRun: 0,
				videoMode: "i2v",
				talkingPoints: "",
			},
		}),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "",
		now: new Date("2026-09-22T15:00:00Z"),
		lookIdeas: [
			{
				activity: "breakfast",
				location: "park",
				keepClothes: true,
				backgroundUrl: "https://cdn/park.jpg",
			},
		],
	});
	assert.equal(withPlate.jobs[0]?.backgroundUrl, undefined);
	assert.match(withPlate.jobs[0]?.platePrompt ?? "", /Leave the foreground empty/);
	assert.doesNotMatch(withPlate.jobs[0]?.platePrompt ?? "", /people/i);
	assert.equal(withPlate.jobs[0]?.imageUrl, still.url);
	assert.match(minted.jobs[0]?.platePrompt ?? "", /Leave the foreground empty/);
	assert.equal(minted.jobs[0]?.reel, false);
});

test("a set photo time of day is the light in the plate and the compose", () => {
	const minted = mintAvatarLookConfig({
		config: normalizeBulkGenerate(null),
		agent: agent({
			photoTimeOfDay: { enabled: true, source: "set", value: "night" },
			avatarLooks: {
				enabled: true,
				imagesPerRun: 1,
				videosPerRun: 0,
				videoMode: "i2v",
				talkingPoints: "",
			},
		}),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "",
		now: new Date("2026-09-22T15:00:00Z"),
		lookIdeas: [{ activity: "breakfast", location: "park bench", keepClothes: true }],
	});
	assert.match(minted.jobs[0]?.prompt ?? "", /The light is night/);
	assert.match(minted.jobs[0]?.platePrompt ?? "", /the night/);
	assert.doesNotMatch(minted.jobs[0]?.platePrompt ?? "", /daylight/);
	const eating = emptyPlatePrompt({
		activity: "eating breakfast",
		location: "",
		keepClothes: true,
	});
	assert.match(eating, /empty table set for breakfast/);
	assert.match(eating, /Empty chairs/);
	assert.doesNotMatch(eating, /people/i);
	assert.doesNotMatch(eating, /\beating\b/i);
	assert.equal(photoTimeOfDayFromHour(8), "morning");
	assert.equal(photoTimeOfDayFromHour(12), "midday");
	assert.equal(photoTimeOfDayFromHour(22), "night");
	assert.equal(
		resolvePhotoTimeOfDay(
			{ enabled: true, source: "generated", value: "night" },
			new Date("2026-09-22T15:00:00Z"),
			"UTC",
		),
		"afternoon",
	);
	assert.equal(
		resolvePhotoTimeOfDay(
			{ enabled: false, source: "set", value: "night" },
			new Date("2026-09-22T15:00:00Z"),
			"UTC",
		),
		null,
	);
});

test("video-only mints a reel start frame, not a still group", () => {
	const minted = mintAvatarLookConfig({
		config: normalizeBulkGenerate({
			reframe: { enabled: true, targetRatios: ["9:16", "16:9"] },
		} as never),
		agent: agent({
			avatarLooks: {
				enabled: true,
				imagesPerRun: 0,
				videosPerRun: 1,
				videoMode: "i2v",
				talkingPoints: "",
			},
		}),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "",
		lookIdeas: [savedIdea],
		now: new Date("2026-09-22T15:00:00Z"),
	});
	assert.equal(minted.jobs.length, 2);
	assert.ok(minted.jobs.every((job) => job.reel && job.ratioId));
	const groups = (minted.config.groups ?? []).filter((group) => group.id.startsWith("slice_look_"));
	assert.equal(groups.length, 1);
	assert.match(groups[0]?.id ?? "", /_reel_/);
});

test("a running anchor compose defers the next mint", () => {
	const first = mintAvatarLookConfig({
		config: normalizeBulkGenerate(null),
		agent: agent({
			avatarLooks: {
				enabled: true,
				imagesPerRun: 1,
				videosPerRun: 0,
				videoMode: "i2v",
				talkingPoints: "",
			},
		}),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "",
		lookIdeas: [savedIdea],
		now: new Date("2026-09-22T15:00:00Z"),
	});
	const held = mintAvatarLookConfig({
		config: first.config,
		agent: agent(),
		avatarId: "avatar-1",
		refs: [still],
		interests: "hiking",
		bio: "",
		voiceId: "",
		now: new Date("2026-09-22T18:00:00Z"),
		deferForAnchor: true,
	});
	assert.equal(held.jobs.length, 0);
	const anchor = lookAnchorFromConfig(first.config, "avatar-1", "2026-09-22");
	assert.equal(anchor.url, still.url);
	assert.equal(anchor.inFlight, false);
});

test("an empty plate still comes from a saved place photo", () => {
	assert.equal(
		pickEmptyBackground({
			wardrobeUrls: ["https://cdn/her.jpg"],
			activity: "breakfast",
			location: "park bench",
			photos: [
				{ url: "https://cdn/her.jpg", name: "park portrait", indexed: true, hasPerson: false },
				{ url: "https://cdn/room.jpg", name: "kitchen", indexed: true, labels: ["person"], hasPerson: true },
				{ url: "https://cdn/park.jpg", name: "empty park bench", indexed: true, labels: ["bench"], hasPerson: false },
				{ url: "https://cdn/unknown.jpg", name: "park path", indexed: false, hasPerson: false },
			],
		}),
		"https://cdn/park.jpg",
	);
	const merged = mergeBulkGenerate(
		normalizeBulkGenerate({
			groups: [
				{
					id: "slice_look_keep",
					name: "Look",
					templatesByRatio: { "9:16": "tmpl" },
					mergeData: {
						rows: [{ id: "r", values: { CLIP_SRC: "https://cdn/keeper.jpg" } }],
					},
				},
			],
		} as never),
		normalizeBulkGenerate({
			groups: [
				{
					id: "slice_look_keep",
					name: "Look",
					templatesByRatio: { "9:16": "" },
					mergeData: { rows: [{ id: "r", values: { CLIP_SRC: "" } }] },
				},
				{
					id: "slice_doc",
					name: "Doc",
					templatesByRatio: { "9:16": "doc" },
					mergeData: { rows: [{ id: "d", values: { CLIP_SRC: "" } }] },
				},
			],
		} as never),
	);
	const kept = merged.groups?.find((group) => group.id === "slice_look_keep");
	assert.equal(kept?.mergeData?.rows?.[0]?.values.CLIP_SRC, "https://cdn/keeper.jpg");
	assert.equal(kept?.templatesByRatio?.["9:16"], "tmpl");
	assert.ok(merged.groups?.some((group) => group.id === "slice_doc"));
});

test("a look group is kept when its day folder is saved first", () => {
	const child = emptyTemplateGroup({
		id: "slice_look_x_2026-09-30_still_0",
		name: "Look · still 1",
		parentId: "folder_september_30_2026",
		templatesByRatio: { "9:16": "" },
		mergeData: { columns: ["CLIP_SRC"], rows: [createMergeRow({ CLIP_SRC: "" })] },
	});
	const dropped = upsertGroup(normalizeBulkGenerate(null), child, false);
	assert.equal(
		dropped.groups?.some((group) => group.id === child.id),
		false,
	);
	const withFolder = upsertGroup(
		createFolder(normalizeBulkGenerate(null), {
			name: "September - 30 - 2026",
			id: "folder_september_30_2026",
			parentId: null,
		}),
		child,
		false,
	);
	assert.equal(withFolder.groups?.some((group) => group.id === child.id), true);
	const edit = lookCanvasEdit(768, 1344, false) as {
		merge: Array<{ find: string }>;
		output: { size: { width: number; height: number } };
	};
	assert.equal(templateBindsClipSrc(edit), true);
	assert.equal(templateBindsClipSrc({ timeline: { tracks: [] } }), false);
	assert.equal(edit.merge[0]?.find, "CLIP_SRC");
	assert.equal(edit.output.size.height, 1344);
	const filled = withLookClipSrc(edit, "https://cdn.example/look.jpg") as {
		merge: Array<{ find: string; replace: string }>;
	};
	assert.equal(filled.merge[0]?.replace, "https://cdn.example/look.jpg");
	assert.equal(withLookClipSrc(filled, "https://cdn.example/other.jpg"), filled);
});
