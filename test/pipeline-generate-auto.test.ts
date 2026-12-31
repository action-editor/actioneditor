import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	addIdeaTemplateGroups,
	ideaTemplateGroupId,
} from "../lib/bulk-generate/idea-template-groups";
import { plannedSlidesForNarration } from "../lib/bulk-generate/narrate-group-deck";
import {
	deleteGroup,
	mergeBulkGeneratePatch,
	setMasterGroupId,
	slotsForIdeaGroups,
	slotsForNewGroup,
} from "../lib/bulk-generate/template-groups";
import { normalizeBulkGenerate } from "../lib/bulk-generate/types";
import { applyPipelinePlan, nestAutoGroupsBySource } from "../lib/pipeline/agent/apply-plan";
import {
	applyStillUrlToGroup,
	matchStillToSlide,
} from "../lib/pipeline/agent/apply-stills";
import { photoAlbumBlocks } from "../lib/pipeline/agent/photo-albums";
import { silentSlideshowTranscript } from "../lib/pipeline/agent/silent-copy";
import { qcQuestionForCta, shouldAutoApproveItem } from "../lib/pipeline/agent/harvest";
import {
	clipFitsLengthBand,
	clipLengthFromGenerationSettings,
} from "../lib/pipeline/agent/clip-length";
import { ideasFromClipJob } from "../lib/pipeline/agent/apply-clip-ideas";
import { queueItemIdsFromGenerateResult } from "../lib/pipeline/agent/finish-render";
import { slotsForAutoGenerate } from "../lib/pipeline/agent/enqueue-generate-run";
import {
	brandFootageQuota,
	capPlanRows,
	footageIdeasQuota,
	planFootageWake,
	takeNewClipIdeas,
} from "../lib/pipeline/agent/ideas-quota";
import { argsForPlanJob } from "../lib/pipeline/agent/work-graph";
import {
	ensurePipelineSizeSlots,
	missingRatioSlots,
	ratiosForGroup,
	scenesForSlice,
	storylineRowValues,
	templateEditIsBlank,
	clearBlankTemplateSlots,
	bindKeysFromEdit,
	clearWrongEngineSlots,
} from "../lib/pipeline/agent/compose-group";
import { lastNarrationBeat } from "../lib/pipeline/agent/cta";
import {
	karaokeWordsFromNarration,
	inferSceneOverlap,
	narrationWindowDelta,
	stretchTimelineRange,
	visualContentEnd,
	windowResizeDelta,
} from "../lib/pipeline/agent/stretch-timeline";
import {
	karaokeCaptionsEnabled,
	projectHasCaptions,
	projectHasSpokenAudio,
	spokenMediaClips,
	wordsFromEditedClip,
	wordsFromScript,
} from "../lib/pipeline/agent/karaoke";
import { normalizeKaraokeSettings } from "../lib/caption/subtitle-builder";
import { parseMachineDeck } from "../lib/pipeline/agent/parse-machine-deck";
import { heuristicPlan } from "../lib/pipeline/agent/plan";
import {
	generateSlotsForReadyGroups,
	groupBindsNeededKeys,
	isReadyToGenerate,
} from "../lib/pipeline/agent/ready-to-generate";
import { socialCopyHintsFromAgent } from "../lib/pipeline/agent/social-copy-context";
import {
	normalizePipelineAgent,
	postingEnabledFromAfterVideos,
} from "../lib/pipeline/agent/settings";
import {
	applyAgentCtaToField,
	applyAgentCtaToPlatformSettings,
	resolvedCallToAction,
} from "../lib/social/meta-llm";
import { chapterSlices, slicePlannerSources } from "../lib/pipeline/agent/source-slices";
import { pickWatchableIdeas, ideaFingerprint } from "../lib/pipeline/agent/watchable-ideas";
import { critiqueDeck } from "../lib/pipeline/agent/critique-deck";
import { planAutoSlideshow } from "../lib/pipeline/agent/outline-slides";
import { leadGenerateHour, mintLeadGenerateWake } from "../lib/pipeline/agent/wake-queue";

test("clip job result becomes idea_* groups with a row", () => {
	const ideas = ideasFromClipJob(
		{ fileId: "f1", provider: "HighLevel", sourceVideoName: "Talk" },
		{ ideas: [{ title: "Hook", start_sec: 1, end_sec: 8, text: "hi" }] },
	);
	const next = addIdeaTemplateGroups(
		normalizeBulkGenerate({
			groups: [
				{
					id: "wrap",
					name: "Clip wrap",
					templatesByRatio: { "9:16": "tpl_wrap" },
				},
			],
			selectedGroupId: "wrap",
		}),
		ideas,
	);
	const idea = next.groups?.find((g) => g.id.startsWith("idea_"));
	assert.ok(idea);
	assert.equal(idea.mergeData?.rows?.length, 1);
	assert.equal(idea.templatesByRatio["9:16"], "");
	assert.equal(isReadyToGenerate(next), false);

	const withWrap = addIdeaTemplateGroups(
		normalizeBulkGenerate({
			groups: [
				{
					id: "wrap",
					name: "Clip wrap",
					templatesByRatio: { "9:16": "tpl_wrap" },
				},
			],
			selectedGroupId: "wrap",
			masterGroupId: "wrap",
		}),
		ideas,
	);
	assert.ok(isReadyToGenerate(withWrap));
});

test("a simultaneous save does not drop the other video's group", () => {
	const prev = normalizeBulkGenerate({
		groups: [
			{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "t" } },
			{
				id: "grp_just_saved",
				name: "Isolation A",
				templatesByRatio: { "9:16": "canvas-a" },
			},
		],
	});
	const next = mergeBulkGeneratePatch(prev, {
		groups: [
			{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "t" } },
			{
				id: "grp_other",
				name: "Isolation B",
				templatesByRatio: { "16:9": "canvas-b" },
			},
		],
	});
	assert.ok(next.groups?.some((g) => g.id === "grp_just_saved"));
	assert.ok(next.groups?.some((g) => g.id === "grp_other"));
});

test("stale drawer PATCH keeps server-minted idea_* and slice_* groups", () => {
	const prev = normalizeBulkGenerate({
		groups: [
			{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "t" } },
			{
				id: "idea_abc_1_2",
				name: "Hook",
				templatesByRatio: { "9:16": "t" },
				mergeData: {
					columns: ["HEADLINE"],
					rows: [{ id: "r1", values: { HEADLINE: "Hook" } }],
				},
			},
		],
	});
	const next = mergeBulkGeneratePatch(prev, {
		groups: [{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "t" } }],
	});
	assert.ok(next.groups?.some((g) => g.id === "idea_abc_1_2"));
});

test("deleted idea_* groups stay gone after a merge", () => {
	const prev = normalizeBulkGenerate({
		groups: [
			{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "t" } },
			{
				id: "idea_abc_1_2",
				name: "Hook",
				templatesByRatio: { "9:16": "t" },
			},
		],
	});
	const afterDelete = deleteGroup(prev, "idea_abc_1_2");
	assert.ok(afterDelete.deletedGroupIds?.includes("idea_abc_1_2"));
	assert.ok(!afterDelete.groups?.some((g) => g.id === "idea_abc_1_2"));
	const resurrect = mergeBulkGeneratePatch(afterDelete, {
		groups: [{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "t" } }],
		deletedGroupIds: afterDelete.deletedGroupIds,
	});
	assert.ok(!resurrect.groups?.some((g) => g.id === "idea_abc_1_2"));
	const staleWithoutTombstone = mergeBulkGeneratePatch(afterDelete, {
		groups: [{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "t" } }],
	});
	assert.ok(!staleWithoutTombstone.groups?.some((g) => g.id === "idea_abc_1_2"));
});

test("re-running clip ideas clears a tombstone for that idea group", () => {
	const ideas = ideasFromClipJob(
		{ fileId: "f1", provider: "HighLevel", sourceVideoName: "Talk" },
		{ ideas: [{ title: "Hook", start_sec: 1, end_sec: 8, text: "hi" }] },
	);
	const withIdea = addIdeaTemplateGroups(
		normalizeBulkGenerate({
			groups: [{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "t" } }],
		}),
		ideas,
	);
	const ideaId = withIdea.groups?.find((g) => g.id.startsWith("idea_"))?.id;
	assert.ok(ideaId);
	const deleted = deleteGroup(withIdea, ideaId);
	const again = addIdeaTemplateGroups(deleted, ideas);
	assert.ok(again.groups?.some((g) => g.id === ideaId));
	assert.ok(!(again.deletedGroupIds ?? []).includes(ideaId));
});

test("footage-only heuristic plan does not enqueue generate_run", () => {
	const plan = heuristicPlan({
		notes: "",
		blocks: [],
		footage: [{ fileId: "v1", name: "talk.mp4", url: "https://ex/v.mp4" }],
		ocrCandidates: [],
		rssChecked: false,
	});
	assert.equal(plan.rows.length, 0);
	assert.ok(!plan.jobs.some((j) => j.kind === "generate_run"));
});

test("RSS and PDF chapters become one group per slice, capped by ideasPerRun", () => {
	const book = "Intro. ".repeat(80) + "\n# Chapter two\n" + "More. ".repeat(80);
	const { slices } = slicePlannerSources(
		{
			notes: "",
			blocks: [
				{
					id: "rss1",
					kind: "rss",
					title: "Lesson one",
					text: "How to set a goal.",
					enclosureUrl: "https://ex/a.mp4",
				},
				{ id: "pdf1", kind: "pdf", title: "Book", text: book },
			],
			footage: [],
			ocrCandidates: [],
			rssChecked: true,
		},
		normalizePipelineAgent({ ideasPerRun: 2, plannedItemIds: [] }),
	);
	assert.equal(slices.length, 2);
	assert.equal(slices[0]?.kind, "rss");
	assert.ok(slices[1]?.id.startsWith("idea:") || slices[1]?.id.startsWith("pdf1#"));
	const continued = slicePlannerSources(
		{
			notes: "",
			blocks: [
				{
					id: "rss1",
					kind: "rss",
					title: "Lesson one",
					text: "How to set a goal.",
					enclosureUrl: "https://ex/a.mp4",
				},
				{ id: "pdf1", kind: "pdf", title: "Book", text: book },
			],
			footage: [],
			ocrCandidates: [],
			rssChecked: true,
		},
		normalizePipelineAgent({
			ideasPerRun: 2,
			plannedItemIds: slices.map((s) => s.id),
		}),
	);
	assert.ok(continued.slices.every((s) => !slices.some((p) => p.id === s.id)));
});

test("document and RSS slices cap on brandIdeasPerRun", () => {
	const book = "Intro. ".repeat(80) + "\n# Chapter two\n" + "More. ".repeat(80);
	const gathered = {
		notes: "",
		blocks: [
			{
				id: "rss1",
				kind: "rss" as const,
				title: "Lesson one",
				text: "How to set a goal.",
			},
			{ id: "pdf1", kind: "pdf" as const, title: "Book", text: book },
		],
		footage: [],
		ocrCandidates: [],
		rssChecked: true,
	};
	const { slices } = slicePlannerSources(
		gathered,
		normalizePipelineAgent({ brandIdeasPerRun: 1 }),
	);
	assert.equal(slices.length, 1);
	assert.equal(slices[0]?.kind, "rss");
});

test("documentTreatment slideshow vs storyline writes different shapes", () => {
	const gathered = {
		notes: "",
		blocks: [
			{
				id: "doc1",
				kind: "text" as const,
				title: "Notes",
				text: "A point. Another point. " + "Word ".repeat(80),
			},
		],
		footage: [],
		ocrCandidates: [],
		rssChecked: false,
	};
	const slides = heuristicPlan(
		gathered,
		normalizePipelineAgent({ documentTreatment: "slideshow", ideasPerRun: 3 }),
	);
	assert.equal(slides.rows[0]?.teachingForm, "slideshow");
	assert.ok(slides.rows[0]?.values.SOURCE || slides.rows[0]?.sourceText);
	const story = heuristicPlan(
		gathered,
		normalizePipelineAgent({ documentTreatment: "storyline", ideasPerRun: 3 }),
	);
	assert.equal(story.rows[0]?.teachingForm, "talking_avatar");
	assert.ok(story.rows[0]?.values.AI_STORYLINE);
	const applied = applyPipelinePlan(
		normalizeBulkGenerate({ groups: [] }),
		story,
		{ perModuleGroups: true },
	);
	const g = applied.groups?.find((x) => x.id.startsWith("slice_"));
	assert.ok(g);
	assert.ok(g.mergeData?.rows[0]?.values.AI_STORYLINE);
});

test("compose-when-empty scenes include title, middle, and CTA", () => {
	const scenes = scenesForSlice({
		title: "Hook",
		text: "Body of the chapter with enough words to be long form. ".repeat(8),
		teachingForm: "slideshow",
		ctaLine: "Comment WAITLIST",
	});
	assert.equal(scenes[0]?.kind, "title");
	assert.ok(scenes.some((s) => s.kind === "slideshow" || s.kind === "title_bullets"));
	const cta = scenes[scenes.length - 1];
	assert.equal(cta?.kind, "cta");
	assert.equal(cta?.values.CTA, "Comment WAITLIST");
});

test("narrateSlides defaults off; last beat is the CTA", () => {
	assert.equal(normalizePipelineAgent({}).narrateSlides, false);
	assert.equal(lastNarrationBeat("Visit https://ex.com"), "Visit https://ex.com");
	const story = storylineRowValues({
		title: "Ch",
		text: "Hello there.",
		ctaLine: "Follow for more",
	});
	assert.match(story.AI_STORYLINE, /Follow for more/);
});

test("karaoke captions default off and normalize style", () => {
	const blank = normalizePipelineAgent({});
	assert.equal(blank.karaokeCaptions, false);
	assert.equal(blank.karaoke?.enabled, false);
	assert.equal(blank.karaoke?.animationStyle, "karaoke");
	assert.equal(karaokeCaptionsEnabled(blank), false);
	const on = normalizePipelineAgent({
		karaokeCaptions: true,
		karaoke: {
			enabled: true,
			presetId: "bold-impact",
			animationStyle: "highlight",
			textColor: "#abcdef",
			highlightColor: "nope",
			backgroundOpacity: 2,
			fontScale: 9,
		},
	});
	assert.equal(on.karaokeCaptions, true);
	assert.equal(on.karaoke?.presetId, "bold-impact");
	assert.equal(on.karaoke?.animationStyle, "highlight");
	assert.equal(on.karaoke?.textColor, "#abcdef");
	assert.equal(on.karaoke?.highlightColor, "#efbf04");
	assert.equal(on.karaoke?.backgroundOpacity, 1);
	assert.equal(on.karaoke?.fontScale, 2);
	const viaStyle = normalizePipelineAgent({
		karaoke: { enabled: true, textColor: "#112233" },
	});
	assert.equal(viaStyle.karaokeCaptions, true);
	assert.equal(normalizeKaraokeSettings(null).enabled, false);
});

test("karaoke helpers skip silent projects and use clip words", () => {
	assert.equal(projectHasSpokenAudio({ timeline: { tracks: [] } }), false);
	assert.equal(
		projectHasSpokenAudio({
			timeline: {
				tracks: [{ type: "video", clips: [{ duration: 8 }] }],
			},
		}),
		true,
	);
	assert.equal(projectHasCaptions({ timeline: { subtitles: [] } }), false);
	assert.equal(projectHasCaptions({ timeline: { subtitles: [{}] } }), true);
	assert.deepEqual(
		wordsFromEditedClip([
			{ text: "Hi", start: 1, end: 1.4 },
			{ text: "skip", start: 2, end: 2.2, deleted: true },
		]),
		[{ text: "Hi", start: 1, end: 1.4 }],
	);
	assert.equal(wordsFromScript("Hello there", 10, 2).length, 2);
	assert.equal(wordsFromScript("Hello there", 10, 2)[0]?.start, 10);
	assert.deepEqual(
		spokenMediaClips({
			timeline: {
				tracks: [
					{
						type: "video",
						clips: [{ mediaId: "v1", startTime: 1, duration: 4 }],
					},
				],
			},
			mediaLibrary: { items: [{ id: "v1", url: "https://ex.com/a.mp4" }] },
		}),
		[{ url: "https://ex.com/a.mp4", startTime: 1, duration: 4 }],
	);
});

test("posting Mon 10:00 + lead 60 mints a 9:00 generate wake", () => {
	assert.deepEqual(leadGenerateHour(10, 60), { hour: 9, dayOffset: 0 });
	const now = new Date("2026-09-07T09:10:00Z");
	const agent = mintLeadGenerateWake(
		normalizePipelineAgent({
			enabled: true,
			timezone: "UTC",
			generateLeadMinutes: 60,
			posting: {
				enabled: true,
				timezone: "UTC",
				slots: [{ hour: 10, claimedAt: "2026-01-01T00:00:00Z" }],
				activeDays: [1],
				publish: "next_slot",
				autoApprove: true,
				accountIds: ["acc"],
			},
		}),
		now,
	);
	assert.equal(agent.queuedSlot?.hour, 9);
});

test("lead generate does not fire when Auto is off", () => {
	const now = new Date("2026-09-07T09:10:00Z");
	const agent = mintLeadGenerateWake(
		normalizePipelineAgent({
			enabled: false,
			timezone: "UTC",
			generateLeadMinutes: 60,
			posting: {
				enabled: true,
				timezone: "UTC",
				slots: [{ hour: 10, claimedAt: "2026-01-01T00:00:00Z" }],
				activeDays: [1],
				publish: "next_slot",
				autoApprove: true,
				accountIds: ["acc"],
			},
		}),
		now,
	);
	assert.equal(agent.queuedSlot, null);
});

test("posting Mon 00:00 + lead 60 mints a Sunday 23:00 generate wake", () => {
	assert.deepEqual(leadGenerateHour(0, 60), { hour: 23, dayOffset: -1 });
	const now = new Date("2026-09-06T23:10:00Z");
	const agent = mintLeadGenerateWake(
		normalizePipelineAgent({
			enabled: true,
			timezone: "UTC",
			generateLeadMinutes: 60,
			posting: {
				enabled: true,
				timezone: "UTC",
				slots: [{ hour: 0, claimedAt: "2026-01-01T00:00:00Z" }],
				activeDays: [1],
				publish: "next_slot",
				autoApprove: true,
				accountIds: ["acc"],
			},
		}),
		now,
	);
	assert.equal(agent.queuedSlot?.hour, 23);
});

test("generate_run args include slots for ready idea groups only", () => {
	const cfg = normalizeBulkGenerate({
		groups: [
			{
				id: "wrap",
				name: "Wrap",
				templatesByRatio: { "9:16": "old" },
				mergeData: {
					columns: ["HEADLINE"],
					rows: [{ id: "w1", values: { HEADLINE: "Old" } }],
				},
			},
			{
				id: "slice_ch1",
				name: "Chapter 1",
				templatesByRatio: { "9:16": "tpl" },
				mergeData: {
					columns: ["HEADLINE"],
					rows: [{ id: "r1", values: { HEADLINE: "Hi" } }],
				},
			},
		],
		selectedGroupId: "wrap",
	});
	const auto = slotsForAutoGenerate(cfg, ["slice_ch1"]);
	assert.deepEqual(auto, [{ groupId: "slice_ch1", ratioId: "9:16" }]);
	assert.deepEqual(generateSlotsForReadyGroups(cfg, ["slice_ch1"]), auto);
	const args = argsForPlanJob(
		{ kind: "generate_run", slots: auto, narrateSlides: true, voiceId: "af_heart" },
		"pipe1",
	);
	assert.equal(args?.mode, "all");
	assert.deepEqual(args?.slots, auto);
	assert.equal(args?.narrateSlides, true);
	assert.equal(args?.voiceId, "af_heart");
	const olderReady = slotsForAutoGenerate(cfg, ["slice_ch1"], ["idea_old"]);
	assert.deepEqual(olderReady, [{ groupId: "slice_ch1", ratioId: "9:16" }]);
});

test("ideasPerRun is one budget: documents first, new footage only", () => {
	assert.equal(footageIdeasQuota(5, 3), 2);
	assert.equal(footageIdeasQuota(5, 5), 0);
	assert.equal(footageIdeasQuota(5, 0), 5);
	assert.equal(brandFootageQuota(5, 3), 2);
	assert.equal(brandFootageQuota(0, 2), 0);
	const capped = capPlanRows(
		{
			groups: [],
			rows: [
				{ values: { HEADLINE: "a" } },
				{ values: { HEADLINE: "b" } },
				{ values: { HEADLINE: "c" } },
			],
			jobs: [],
		},
		2,
	);
	assert.equal(capped.rows.length, 2);
	const existing = takeNewClipIdeas(
		["idea_already"],
		[
			{ fileId: "f", startSec: 0, endSec: 1 },
			{ fileId: "f", startSec: 2, endSec: 4 },
			{ fileId: "f", startSec: 5, endSec: 8 },
		],
		2,
	);
	assert.equal(existing.length, 2);
	assert.equal(existing[0]?.startSec, 0);
	const noneNew = takeNewClipIdeas(
		[
			ideaTemplateGroupId("f", 0, 1),
			ideaTemplateGroupId("f", 2, 4),
		],
		[
			{ fileId: "f", startSec: 0, endSec: 1 },
			{ fileId: "f", startSec: 2, endSec: 4 },
		],
		5,
	);
	assert.equal(noneNew.length, 0);
});

test("plannedSlidesForNarration reads slideshow SOURCE and CTA", () => {
	const slides = plannedSlidesForNarration(
		{
			componentScenes: [
				{ kind: "title", values: { TITLE: "Hello" } },
				{
					kind: "slideshow",
					values: { SOURCE: "This is a long enough sentence to become a slide body." },
					expand: { narrationEnabled: true },
				},
				{ kind: "cta", values: { CTA: "Follow for more", AI_VOICEOVER: "Follow for more" } },
			],
		},
		{},
	);
	assert.ok(slides.some((s) => s.kind === "title" && s.narration === "Hello"));
	assert.ok(slides.some((s) => s.narration.includes("long enough sentence")));
	assert.ok(slides.some((s) => s.kind === "outro" && s.narration === "Follow for more"));
});

test("social copy hints carry the pipeline's Auto CTA", () => {
	const withCta = socialCopyHintsFromAgent({ cta: { kind: "visit_website", url: "https://ex.com" } });
	assert.equal(withCta.cta.source, "auto");
	assert.match(withCta.cta.line, /https:\/\/ex.com/);
	const none = socialCopyHintsFromAgent({});
	assert.equal(none.cta.source, "default");
});
test("resolved Auto CTA wins over invented social copy and appends URL", () => {
	assert.equal(
		resolvedCallToAction({ line: "Visit https://ex.com", url: "https://ex.com", source: "auto" }),
		"Visit https://ex.com",
	);
	assert.equal(
		resolvedCallToAction({ line: "Follow for more", source: "default" }),
		undefined,
	);
	assert.equal(
		applyAgentCtaToField("call_to_action", "Double tap if you agree", {
			line: "Comment WAITLIST",
			source: "auto",
		}),
		"Comment WAITLIST",
	);
	assert.equal(
		applyAgentCtaToField("description", "Great clip", {
			line: "Visit the website",
			url: "https://ex.com",
			source: "auto",
		}),
		"Great clip\nhttps://ex.com",
	);
	assert.equal(
		applyAgentCtaToField("description", "", { line: "Visit the website", url: "https://ex.com", source: "auto" }),
		"",
		"a description the AI did not write is not made of the call to action",
	);
	const settings = applyAgentCtaToPlatformSettings(
		{ pinterest: { title: "Pin" }, google_business: { topicType: "STANDARD" } },
		{ line: "Visit the website", url: "https://ex.com", source: "auto" },
	);
	assert.equal(settings.pinterest?.link, "https://ex.com");
	assert.equal(settings.google_business?.ctaUrl, "https://ex.com");
	assert.equal(
		applyAgentCtaToField(
			"call_to_action",
			"Double tap",
			{ line: "Visit https://ex.com", source: "auto" },
			{ includeCTA: false },
		),
		"",
	);
});

test("posting.enabled follows After videos, not Auto-post account count", () => {
	assert.equal(postingEnabledFromAfterVideos("review"), false);
	assert.equal(postingEnabledFromAfterVideos("next_slot"), true);
	assert.equal(postingEnabledFromAfterVideos("post_now"), true);
	const drawer = readFileSync(
		new URL("../packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx", import.meta.url),
		"utf8",
	);
	assert.match(drawer, /postingEnabledFromAfterVideos/);
	assert.doesNotMatch(drawer, /enabled: accountIds\.length > 0/);
	const harvest = readFileSync(
		new URL("../lib/pipeline/agent/dispatch.ts", import.meta.url),
		"utf8",
	);
	assert.match(harvest, /publish === "review"/);
	assert.match(harvest, /llmInstanceId: opts.instanceId/);
	assert.match(harvest, /hasAutoPostDestination: accountIds.length > 0/);
	assert.match(harvest, /minDurationSec: clipLen.minDurationSec/);
	assert.match(
		harvest,
		/filter\(\(j\) => j.kind !== "social_meta" && j.kind !== "qc"\)/,
	);
	assert.equal(
		shouldAutoApproveItem({
			status: "reviewing",
			hasCopy: true,
			qcPass: true,
			autoApprove: true,
			publish: "post_now",
			hasAutoPostDestination: false,
		}),
		false,
	);
	assert.match(qcQuestionForCta("Comment WORD"), /Comment WORD/);
});

test("clip length reads Generate settings and skips txt2img when images exist", () => {
	assert.deepEqual(clipLengthFromGenerationSettings({ minClipLength: 12, maxClipLength: 40 }), {
		minDurationSec: 12,
		maxDurationSec: 40,
	});
	assert.equal(clipLengthFromGenerationSettings({}).minDurationSec, 8);
	const band = clipLengthFromGenerationSettings({ minClipLength: 20, maxClipLength: 45 });
	assert.equal(clipFitsLengthBand(0, 10, band), false);
	assert.equal(clipFitsLengthBand(0, 30, band), true);
	const withImages = heuristicPlan(
		{
			notes: "",
			blocks: [
				{
					id: "doc1",
					kind: "text",
					title: "Notes",
					text: "A point. Another point. " + "Word ".repeat(80),
					imageUrls: ["https://cdn.example/kit.png"],
				},
			],
			footage: [],
			ocrCandidates: [],
			rssChecked: false,
		},
		normalizePipelineAgent({ documentTreatment: "slideshow", ideasPerRun: 3 }),
	);
	assert.equal(withImages.jobs.filter((j) => j.kind === "txt2img").length, 0);
	const noImages = heuristicPlan(
		{
			notes: "",
			blocks: [
				{
					id: "doc1",
					kind: "text",
					title: "Notes",
					text: "A point. Another point. " + "Word ".repeat(80),
				},
			],
			footage: [],
			ocrCandidates: [],
			rssChecked: false,
		},
		normalizePipelineAgent({ documentTreatment: "slideshow", ideasPerRun: 3 }),
	);
	assert.ok(noImages.jobs.some((j) => j.kind === "txt2img"));
});

test("stretchTimelineRange lengthens the slide window and skips audio", () => {
	const tracks = stretchTimelineRange(
		[
			{
				type: "video",
				clips: [
					{ startTime: 0, duration: 5 },
					{ startTime: 5, duration: 5 },
				],
			},
			{
				type: "audio",
				clips: [{ startTime: 0, duration: 8 }],
			},
		],
		0,
		5,
		3,
	);
	assert.equal(tracks[0]?.clips?.[0]?.duration, 8);
	assert.equal(tracks[0]?.clips?.[1]?.startTime, 8);
	assert.equal(tracks[1]?.clips?.[0]?.duration, 8);
	assert.equal(karaokeWordsFromNarration("Hello there", 10, 2).length, 2);
	assert.equal(karaokeWordsFromNarration("Hello there", 10, 2)[0]?.startTime, 10);
});

test("a stretched clip keeps its exit fade at the new end", () => {
	const fadeOut = [
		{ id: "st-tr-in-op-0", time: 0, property: "opacity", value: 0 },
		{ id: "st-tr-in-op-1", time: 0.5, property: "opacity", value: 1 },
		{ id: "st-tr-out-op-0", time: 10.7, property: "opacity", value: 1 },
		{ id: "st-tr-out-op-1", time: 11.2, property: "opacity", value: 0 },
	];
	const grown = stretchTimelineRange(
		[{ type: "image", clips: [{ startTime: 0, duration: 11.2, keyframes: fadeOut }] }],
		0,
		11.2,
		1.3,
		0.5,
	);
	const clip = grown[0]?.clips?.[0];
	assert.equal(clip?.duration, 12.5);
	assert.deepEqual(
		clip?.keyframes?.map((kf) => Number(kf.time.toFixed(2))),
		[0, 0.5, 12, 12.5],
	);
	const cut = stretchTimelineRange(
		[{ type: "image", clips: [{ startTime: 0, duration: 11.2, keyframes: fadeOut }] }],
		0,
		11.2,
		-3,
		0.5,
	);
	assert.equal(cut[0]?.clips?.[0]?.duration, 8.2);
	assert.deepEqual(
		cut[0]?.clips?.[0]?.keyframes?.map((kf) => Number(kf.time.toFixed(2))),
		[0, 0.5, 7.7, 8.2],
	);
	// Not every clip animates; a bare clip only changes length.
	const plain = stretchTimelineRange([{ type: "image", clips: [{ startTime: 0, duration: 5 }] }], 0, 5, 2);
	assert.equal(plain[0]?.clips?.[0]?.duration, 7);
	assert.ok(!("keyframes" in (plain[0]?.clips?.[0] ?? {})));
});

test("parseMachineDeck reads box-LLM slideshow JSON", () => {
	const slides = parseMachineDeck(
		'```json\n{"slides":[{"heading":"Why it matters","body":"Because the source said so.","narration":"Because the source said so."}]}\n```',
	);
	assert.equal(slides.length, 1);
	assert.equal(slides[0]?.heading, "Why it matters");
	assert.equal(parseMachineDeck("not json").length, 0);
});

test("chapterSlices splits headings and chunkText fallback", () => {
	const headed = chapterSlices(
		"# One\n" +
			"Hello world here with enough body to keep. ".repeat(4) +
			"\n# Two\n" +
			"More words in this second part of the book. ".repeat(4),
		"Book",
	);
	assert.ok(headed.length >= 2);
	const short = chapterSlices("Just a short note.", "Note");
	assert.equal(short.length, 1);
});

test("new idea groups copy the default wrap slots when masterGroupId is set", () => {
	const config = normalizeBulkGenerate({
		groups: [
			{
				id: "wrap",
				name: "Wrap",
				templatesByRatio: { "9:16": "tpl_selected" },
			},
			{
				id: "default",
				name: "ForgeGUI Short",
				templatesByRatio: { "9:16": "tpl_master", "16:9": "tpl_wide" },
			},
		],
		selectedGroupId: "wrap",
		masterGroupId: "default",
	});
	assert.equal(slotsForNewGroup(config)["9:16"], "tpl_selected");
	assert.equal(slotsForIdeaGroups(config)["9:16"], "tpl_master");
	assert.equal(slotsForIdeaGroups(config)["16:9"], "tpl_wide");
	const ideas = addIdeaTemplateGroups(config, [
		{
			fileId: "f1",
			provider: "HighLevel",
			sourceName: "Talk",
			startSec: 0,
			endSec: 8,
			title: "Hook",
		},
	]);
	const idea = ideas.groups?.find((g) => g.id.startsWith("idea_"));
	assert.ok(idea);
	assert.equal(idea.templatesByRatio["9:16"], "tpl_master");
	assert.equal(idea.templatesByRatio["16:9"], "tpl_wide");
	assert.equal(ideas.masterGroupId, "default");
});

test("without a default wrap, new idea groups stay unassigned so compose can author", () => {
	const config = normalizeBulkGenerate({
		groups: [
			{
				id: "wrap",
				name: "Wrap",
				templatesByRatio: { "9:16": "tpl_selected" },
			},
		],
		selectedGroupId: "wrap",
	});
	assert.equal(slotsForNewGroup(config)["9:16"], "tpl_selected");
	assert.equal(slotsForIdeaGroups(config)["9:16"], "");
	const ideas = addIdeaTemplateGroups(config, [
		{
			fileId: "f1",
			provider: "HighLevel",
			sourceName: "Talk",
			startSec: 0,
			endSec: 8,
			title: "Hook",
		},
	]);
	const idea = ideas.groups?.find((g) => g.id.startsWith("idea_"));
	assert.ok(idea);
	assert.equal(idea.templatesByRatio["9:16"], "");
});

test("deleting the default wrap group clears masterGroupId", () => {
	const config = setMasterGroupId(
		normalizeBulkGenerate({
			groups: [
				{ id: "wrap", name: "Wrap", templatesByRatio: { "9:16": "a" } },
				{ id: "default", name: "Default", templatesByRatio: { "9:16": "b" } },
			],
		}),
		"default",
	);
	assert.equal(config.masterGroupId, "default");
	const next = deleteGroup(config, "default");
	assert.equal(next.masterGroupId, undefined);
	assert.equal(
		normalizeBulkGenerate({ ...next, masterGroupId: "missing" }).masterGroupId,
		undefined,
	);
});

test("new idea groups inherit every pipeline size, then compose missing", () => {
	const config = normalizeBulkGenerate({
		groups: [
			{
				id: "wrap",
				name: "Wrap",
				templatesByRatio: { "9:16": "tpl_9", "16:9": "" },
			},
		],
	});
	const slots = slotsForNewGroup(config);
	assert.equal(slots["9:16"], "tpl_9");
	assert.equal(slots["16:9"], "");
	const ideas = addIdeaTemplateGroups(config, [
		{
			fileId: "f1",
			provider: "HighLevel",
			sourceName: "Talk",
			startSec: 0,
			endSec: 8,
			title: "Hook",
		},
	]);
	const idea = ideas.groups?.find((g) => g.id.startsWith("idea_"));
	assert.ok(idea);
	assert.equal(idea.templatesByRatio["9:16"], "");
	assert.equal(idea.templatesByRatio["16:9"], "");
	const withSlots = ensurePipelineSizeSlots(config, {
		id: "g",
		name: "G",
		templatesByRatio: { "9:16": "tpl_9" },
	});
	assert.equal(withSlots.templatesByRatio["16:9"], "");
	assert.deepEqual(missingRatioSlots(withSlots), ["16:9"]);
	assert.deepEqual(ratiosForGroup(withSlots), ["16:9"]);
});

test("clearBlankTemplateSlots drops 0-clip canvases but keeps unknown ids", () => {
	assert.equal(templateEditIsBlank({ timeline: { tracks: [] } }), true);
	assert.equal(
		templateEditIsBlank({
			timeline: { tracks: [{ clips: [{ start: 0, length: 4 }] }] },
		}),
		false,
	);
	const slots = clearBlankTemplateSlots(
		{ "9:16": "tpl_empty", "16:9": "tpl_real", "1:1": "tpl_unknown" },
		{
			tpl_empty: { timeline: { tracks: [] } },
			tpl_real: {
				timeline: { tracks: [{ clips: [{ start: 0, length: 4 }] }] },
			},
		},
	);
	assert.equal(slots["9:16"], "");
	assert.equal(slots["16:9"], "tpl_real");
	assert.equal(slots["1:1"], "tpl_unknown");
});

test("slideshow slotsForNewGroup does not inherit a CLIP_SRC wrap", () => {
	const config = normalizeBulkGenerate({
		groups: [
			{
				id: "wrap",
				name: "Footage wrap",
				templatesByRatio: { "9:16": "tpl_clip" },
			},
		],
		selectedGroupId: "wrap",
	});
	assert.equal(slotsForNewGroup(config)["9:16"], "tpl_clip");
	assert.equal(slotsForNewGroup(config, "slideshow")["9:16"], "");
	assert.equal(slotsForNewGroup(config, "talking_avatar")["9:16"], "tpl_clip");
	assert.equal(slotsForNewGroup(config, "clip_wrap")["9:16"], "tpl_clip");
});

test("clearWrongEngineSlots drops CLIP_SRC inherit on a slideshow", () => {
	assert.deepEqual(bindKeysFromEdit({ src: "{{ CLIP_SRC }}" }), ["CLIP_SRC"]);
	const cleared = clearWrongEngineSlots(
		{ "9:16": "tpl_clip", "16:9": "tpl_slides" },
		"slideshow",
		{ tpl_clip: ["CLIP_SRC"], tpl_slides: ["SOURCE"] },
	);
	assert.equal(cleared["9:16"], "");
	assert.equal(cleared["16:9"], "tpl_slides");
	const story = clearWrongEngineSlots(
		{ "9:16": "tpl_slides" },
		"talking_avatar",
		{ tpl_slides: ["SOURCE"] },
	);
	assert.equal(story["9:16"], "");
});

test("compose skip requires a CLIP_SRC or SOURCE bind, not any template", () => {
	const titleOnly = {
		id: "g1",
		name: "Title",
		templatesByRatio: { "9:16": "tpl_title" },
	};
	assert.equal(
		groupBindsNeededKeys(titleOnly, "clip_wrap", { tpl_title: ["TITLE"] }),
		false,
	);
	assert.equal(
		groupBindsNeededKeys(titleOnly, "clip_wrap", { tpl_title: ["CLIP_SRC"] }),
		true,
	);
	assert.equal(
		groupBindsNeededKeys(
			{
				id: "g2",
				name: "Slides",
				templatesByRatio: { "9:16": "tpl_slides" },
			},
			"slideshow",
			{ tpl_slides: ["SOURCE"] },
		),
		true,
	);
	assert.equal(
		groupBindsNeededKeys(
			{ id: "empty", name: "Empty", templatesByRatio: {} },
			"clip_wrap",
			{},
		),
		false,
	);
});

test("talking_avatar compose scenes include a CLIP_SRC wrap", () => {
	const scenes = scenesForSlice({
		title: "Chapter",
		text: "A short lesson.",
		teachingForm: "talking_avatar",
		ctaLine: "Follow for more",
	});
	assert.ok(
		scenes.some(
			(s) =>
				s.kind === "footage" ||
				s.kind === "fitted_media_title_captions" ||
				"CLIP_SRC" in (s.values ?? {}),
		),
	);
});

test("clip_wrap is footage then CTA with no leftover BODY", () => {
	const scenes = scenesForSlice({
		title: "But you're to pay for that, though.",
		text: "Long clip transcript that used to mint a title card.",
		teachingForm: "clip_wrap",
		ctaLine: "Visit the website — realworldprofits.com",
		hasFootage: true,
	});
	assert.deepEqual(
		scenes.map((s) => s.kind),
		["footage", "cta"],
	);
	assert.equal(scenes[1]?.values.BODY, undefined);
	assert.equal(scenes[1]?.values.TITLE, undefined);
	assert.equal(scenes[0]?.values.CLIP_SRC, "");
});

test("in-video lines are burned on the footage scene", () => {
	const scenes = scenesForSlice({
		title: "Home",
		text: "A foldable house",
		teachingForm: "clip_wrap",
		ctaLine: "See it",
		hasFootage: true,
		overlayLines: ["FOLDHOME", "#Ad"],
	});
	assert.equal(scenes[0]?.kind, "footage_lower_third");
	assert.equal(scenes[0]?.values.TITLE, "FOLDHOME");
	assert.equal(scenes[0]?.values.BODY, "#Ad");
	assert.equal(scenes[1]?.kind, "cta");
});

test("stale posting.enabled:false is repaired from After videos", () => {
	const next = normalizePipelineAgent({
		posting: { enabled: false, publish: "next_slot" },
	});
	assert.equal(next.posting.enabled, true);
	const review = normalizePipelineAgent({
		posting: { enabled: true, publish: "review" },
	});
	assert.equal(review.posting.enabled, false);
});

test("Generate Ideas Now always posts planPipeline, not the local model", () => {
	const drawer = readFileSync(
		new URL("../packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx", import.meta.url),
		"utf8",
	);
	const now = drawer.indexOf("handleGenerateIdeasNow");
	const generateIdeas = drawer.indexOf("/api/pipeline-generate-ideas", now);
	const localGenerate = drawer.indexOf("ctrl()?.generate()", now);
	assert.ok(generateIdeas > now);
	assert.equal(localGenerate, -1);
	assert.equal(drawer.indexOf("source-transcribe/offload", now), -1);
	assert.match(drawer, /pipeline-apply-clip-ideas/);
	const jobs = readFileSync(
		new URL("../app/api/mcp/jobs/route.ts", import.meta.url),
		"utf8",
	);
	assert.match(jobs, /applyClipIdeasFromJob/);
	assert.match(jobs, /enqueueSocialCopyForRendered/);
	const worker = readFileSync(
		new URL("../app/api/worker/jobs/route.ts", import.meta.url),
		"utf8",
	);
	assert.match(worker, /applyClipIdeasFromJob/);
	assert.match(worker, /enqueueSocialCopyForRendered/);
	const dispatch = readFileSync(
		new URL("../lib/pipeline/agent/dispatch.ts", import.meta.url),
		"utf8",
	);
	assert.match(dispatch, /clipLengthFromGenerationSettings\(/);
});

test("a finished render lists the review rows that need social copy", () => {
	assert.deepEqual(
		queueItemIdsFromGenerateResult({
			videos: [{ queueItemId: "q1" }, { title: "no id" }, { queueItemId: " q2 " }],
		}),
		["q1", "q2"],
	);
	assert.deepEqual(queueItemIdsFromGenerateResult({ ok: true }), []);
});

test("footage wake with allowTranscribe generates from ready sources and transcribes one next file", () => {
	const files = [
		{ fileId: "a", provider: "HighLevel", name: "A.mp4", url: "https://ex/a" },
		{ fileId: "b", provider: "HighLevel", name: "B.mp4", url: "https://ex/b" },
		{ fileId: "c", provider: "HighLevel", name: "C.mp4", url: "https://ex/c" },
	];
	const noneReady = planFootageWake({
		footage: files,
		transcribedIds: [],
		remainingQuota: 5,
		allowTranscribe: true,
	});
	assert.deepEqual(noneReady.fullWrapFiles, []);
	assert.deepEqual(
		noneReady.clipIdeaFiles.map((f) => f.fileId),
		["a"],
	);
	assert.equal(noneReady.transcribeFile?.fileId, "a");

	const oneReady = planFootageWake({
		footage: files,
		transcribedIds: ["a"],
		remainingQuota: 5,
		allowTranscribe: true,
	});
	assert.deepEqual(
		oneReady.clipIdeaFiles.map((f) => f.fileId),
		["a"],
	);
	assert.deepEqual(oneReady.fullWrapFiles, []);
	assert.equal(oneReady.transcribeFile?.fileId, "b");
	const skipAnalyzed = planFootageWake({
		footage: files,
		transcribedIds: ["a", "b"],
		analyzedIds: ["a"],
		remainingQuota: 5,
		allowTranscribe: true,
	});
	assert.deepEqual(
		skipAnalyzed.clipIdeaFiles.map((f) => f.fileId),
		["b"],
	);

	const docsTookBudget = planFootageWake({
		footage: files,
		transcribedIds: [],
		remainingQuota: 0,
		allowTranscribe: true,
	});
	assert.deepEqual(docsTookBudget.fullWrapFiles, []);
	assert.deepEqual(docsTookBudget.clipIdeaFiles, []);
	assert.equal(docsTookBudget.transcribeFile?.fileId, "a");

	const allReady = planFootageWake({
		footage: files,
		transcribedIds: ["a", "b", "c"],
		remainingQuota: 5,
		allowTranscribe: true,
	});
	assert.deepEqual(
		allReady.clipIdeaFiles.map((f) => f.fileId),
		["a"],
	);
	assert.equal(allReady.transcribeFile, null);

	const firstChunk = planFootageWake({
		footage: files,
		transcribedIds: [],
		partialIds: ["a"],
		remainingQuota: 5,
		allowTranscribe: true,
	});
	assert.deepEqual(
		firstChunk.clipIdeaFiles.map((f) => f.fileId),
		["a"],
	);
	assert.equal(firstChunk.transcribeFile?.fileId, "a");
});

test("a footage wake starts no transcription unless it is allowed to", () => {
	const files = [
		{ fileId: "a", provider: "HighLevel", name: "A.mp4", url: "https://ex/a" },
		{ fileId: "b", provider: "HighLevel", name: "B.mp4", url: "https://ex/b" },
	];
	const noneReady = planFootageWake({ footage: files, transcribedIds: [], remainingQuota: 5 });
	assert.deepEqual(noneReady.clipIdeaFiles, [], "a file without words waits for the Transcribe button");
	assert.equal(noneReady.transcribeFile, null);

	const oneReady = planFootageWake({ footage: files, transcribedIds: ["b"], remainingQuota: 5 });
	assert.deepEqual(oneReady.clipIdeaFiles.map((f) => f.fileId), ["b"]);
	assert.equal(oneReady.transcribeFile, null, "the next file is not transcribed ahead");

	const partial = planFootageWake({ footage: files, transcribedIds: [], partialIds: ["a"], remainingQuota: 5 });
	assert.deepEqual(partial.clipIdeaFiles.map((f) => f.fileId), ["a"]);
	assert.equal(partial.transcribeFile, null);

	const dispatch = readFileSync(join(process.cwd(), "lib/pipeline/agent/dispatch.ts"), "utf8");
	const next = readFileSync(join(process.cwd(), "lib/pipeline/agent/continue-footage.ts"), "utf8");
	assert.match(dispatch, /allowTranscribe: autoMediaAnalysisOn\(\)/);
	assert.match(next, /allowTranscribe: autoMediaAnalysisOn\(\)/);
});

test("existing json-only transcripts skip Whisper", async () => {
	const {
		transcriptTextIfReady,
		transcriptTextSoFar,
		loadFootageTranscripts,
	} = await import("../lib/pipeline/agent/existing-transcripts");
	const words = [
		{ text: "Welcome", start: 0, end: 0.4 },
		{ text: "everyone", start: 0.4, end: 0.9 },
	];
	assert.equal(
		transcriptTextIfReady({
			transcript_status: "done",
			transcript_json: { words, text: "" },
			transcript_text: "",
		}),
		"Welcome everyone",
	);
	assert.equal(
		transcriptTextIfReady({
			transcript_status: "processing",
			transcript_json: { words },
			transcript_chunks_done: 1,
			transcript_chunks_total: 4,
		}),
		null,
	);
	assert.equal(
		transcriptTextSoFar({
			transcript_status: "processing",
			transcript_json: { words },
			transcript_chunks_done: 1,
			transcript_chunks_total: 4,
		}),
		"Welcome everyone",
	);
	assert.ok(
		transcriptTextIfReady({
			transcript_status: "processing",
			transcript_json: { words, text: "Welcome everyone" },
			transcript_text: "Welcome everyone",
			transcript_chunks_done: 4,
			transcript_chunks_total: 4,
		}),
	);

	const tables: Record<string, Record<string, unknown>[]> = {
		external_media_transcripts: [
			{
				provider: "HighLevel",
				provider_file_id: "webinar-1",
				transcript_status: "done",
				transcript_json: { words, text: "Welcome everyone" },
				transcript_text: "Welcome everyone",
			},
		],
	};
	const supabase = {
		from: (table: string) => {
			const rows = tables[table] ?? [];
			const q: Record<string, unknown> = {};
			const self = () => q;
			q.select = () => self();
			q.in = () => Promise.resolve({ data: rows, error: null });
			q.eq = () => self();
			return q;
		},
	};
	const blocks: Array<{ id: string; kind: string; text: string }> = [];
	await loadFootageTranscripts(
		supabase as never,
		[
			{
				fileId: "webinar-1",
				provider: "HighLevel",
				name: "RWP webinar.mp4",
				url: "https://ex/rwp.mp4",
			},
		],
		blocks as never,
	);
	assert.equal(blocks[0]?.kind, "transcript");
	assert.equal(blocks[0]?.id, "webinar-1");
	assert.match(blocks[0]?.text ?? "", /Welcome everyone/);

	const wake = planFootageWake({
		footage: [
			{
				fileId: "webinar-1",
				provider: "HighLevel",
				name: "RWP webinar.mp4",
				url: "https://ex/rwp.mp4",
			},
		],
		transcribedIds: blocks.map((b) => b.id),
		remainingQuota: 5,
	});
	assert.equal(wake.transcribeFile, null);
	assert.deepEqual(
		wake.clipIdeaFiles.map((f) => f.fileId),
		["webinar-1"],
	);
});

test("GHL re-upload reuses a destemmed sibling transcript", async () => {
	const {
		normalizeTranscriptFilename,
		canReuseTranscriptFilename,
		filenamesMatchForReuse,
		loadFootageTranscripts,
	} = await import("../lib/pipeline/agent/existing-transcripts");
	assert.equal(
		normalizeTranscriptFilename("1785004969945_RWP-Webinar.mp4"),
		"rwp-webinar.mp4",
	);
	assert.equal(canReuseTranscriptFilename("1785004969945_RWP-Webinar.mp4"), true);
	assert.equal(canReuseTranscriptFilename("video.mp4"), false);
	assert.equal(
		filenamesMatchForReuse(
			"1785004969945_RWP-Webinar.mp4",
			"1785034647470_RWP-Webinar.mp4",
		),
		true,
	);

	const words = [
		{ text: "Welcome", start: 0, end: 0.4 },
		{ text: "everyone", start: 0.4, end: 0.9 },
	];
	const upserts: Record<string, unknown>[] = [];
	const supabase = {
		from: (table: string) => {
			const q: Record<string, unknown> = {};
			const self = () => q;
			q.select = () => self();
			q.eq = () => self();
			q.ilike = () => self();
			q.limit = () =>
				Promise.resolve({
					data:
						table === "external_media_transcripts"
							? [
									{
										provider: "HighLevel",
										provider_file_id: "old-copy",
										filename: "1785034647470_RWP-Webinar.mp4",
										transcript_status: "done",
										transcript_json: { words, text: "Welcome everyone" },
										transcript_text: "Welcome everyone",
									},
								]
							: [],
					error: null,
				});
			q.in = () =>
				Promise.resolve({
					data:
						table === "external_media_transcripts"
							? [
									{
										provider: "HighLevel",
										provider_file_id: "new-copy",
										transcript_status: "processing",
										transcript_json: null,
										transcript_text: "",
									},
								]
							: [],
					error: null,
				});
			q.upsert = (row: Record<string, unknown>) => {
				upserts.push(row);
				return Promise.resolve({ error: null });
			};
			return q;
		},
	};
	const blocks: Array<{ id: string; kind: string; text: string }> = [];
	await loadFootageTranscripts(
		supabase as never,
		[
			{
				fileId: "new-copy",
				provider: "HighLevel",
				name: "1785004969945_RWP-Webinar.mp4",
				url: "https://ex/rwp.mp4",
			},
		],
		blocks as never,
		{ userId: "user-1" },
	);
	assert.equal(blocks[0]?.id, "new-copy");
	assert.match(blocks[0]?.text ?? "", /Welcome everyone/);
	assert.equal(upserts[0]?.provider_file_id, "new-copy");
	assert.equal(upserts[0]?.transcript_status, "done");
	assert.equal(
		planFootageWake({
			footage: [
				{
					fileId: "new-copy",
					provider: "HighLevel",
					name: "1785004969945_RWP-Webinar.mp4",
					url: "https://ex/rwp.mp4",
				},
			],
			transcribedIds: blocks.map((b) => b.id),
			remainingQuota: 5,
		}).transcribeFile,
		null,
	);
});

test("composed template names encode the ratio for relink", async () => {
	const { ratioFromComposedTemplateName } = await import(
		"../lib/pipeline/agent/compose-group"
	);
	assert.equal(
		ratioFromComposedTemplateName("But you're to pay… (9:16)"),
		"9:16",
	);
	assert.equal(ratioFromComposedTemplateName("Default"), null);
});

test("Auto Default wrap is optional and lists the group's templates when set", () => {
	const ui = readFileSync(
		new URL(
			"../packages/actioneditor-editor/editor/generate/DefaultWrapControls.tsx",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(ui, /<option value="">\{t\("none"\)\}<\/option>/);
	assert.match(ui, /t\("help"\)/);
	assert.match(ui, /t\("templatesIn", \{ name: master\.name\.trim\(\) \}\)/);
	const wrapEn = readFileSync(
		new URL("../lib/i18n/messages/en/pipelineGenerate.json", import.meta.url),
		"utf8",
	);
	assert.match(wrapEn, /"none": "None"/);
	assert.match(wrapEn, /"help": "Optional\. When set[^"]*hook \+ footage \+ CTA/);
	assert.match(wrapEn, /"templatesIn": "Templates in \{name\}"/);
	assert.match(ui, /templatesByRatio/);
	assert.doesNotMatch(ui, /type="checkbox"/);
	assert.doesNotMatch(ui, /suggestedMasterGroupId/);
});

test("watchable ideas combine chapters and keep old file#i consumed", () => {
	const chapters = [
		{
			chapterId: "pdf1#0",
			sourceId: "pdf1",
			index: 0,
			title: "How to set a goal",
			text: "How to set a goal you can measure this week. The secret is one number.",
			kind: "pdf" as const,
		},
		{
			chapterId: "pdf1#1",
			sourceId: "pdf1",
			index: 1,
			title: "Why teams miss",
			text: "Why teams miss the number: they skip the weekly review instead of measuring.",
			kind: "pdf" as const,
		},
		{
			chapterId: "pdf1#2",
			sourceId: "pdf1",
			index: 2,
			title: "Introduction",
			text: "This chapter introduces the handbook and background material for later.",
			kind: "pdf" as const,
		},
	];
	const first = pickWatchableIdeas({ chapters, cap: 3 });
	assert.ok(first.ideas.length >= 1);
	assert.ok(first.ideas.some((i) => i.angle === "combo") || first.ideas.length >= 1);
	assert.ok(first.ideas.every((i) => i.id.startsWith("idea:")));
	assert.ok(!first.ideas.some((i) => /^introduction$/i.test(i.title)));
	const combo = first.ideas.find((i) => i.angle === "combo");
	if (combo) {
		assert.notEqual(combo.id, ideaFingerprint(["pdf1#0"], "single"));
	}
	const skipped = pickWatchableIdeas({
		chapters,
		cap: 3,
		plannedItemIds: ["pdf1#0", "pdf1#1", "pdf1#2"],
	});
	assert.equal(
		skipped.ideas.filter((i) => i.angle === "single").length,
		0,
		"old file#i must not remint standalone chapters",
	);
	const again = pickWatchableIdeas({
		chapters,
		cap: 3,
		plannedItemIds: first.nextPlannedIds,
	});
	assert.deepEqual(
		again.ideas.map((i) => i.id).sort(),
		[],
	);
});

test("critique deck splits crowded slides and bans Introduction", () => {
	const out = critiqueDeck(
		[
			{
				heading: "Introduction",
				bullets: [
					"One long line that should be shortened because it is far too verbose for a phone",
					"Two",
					"Three",
					"Four",
					"Five",
					"Six",
					"Seven",
					"Eight",
				],
			},
		],
		{ ctaLine: "Follow for more", source: "One two three four five six seven eight follow" },
	);
	assert.ok(out.value.every((s) => s.bullets.length <= 4));
	assert.ok(!out.value.some((s) => /^introduction$/i.test(s.heading)));
});

test("fleet clip_generate_ideas jobs carry no experience id, neither the pipeline's column nor the app's", () => {
	const dispatch = readFileSync(
		new URL("../lib/pipeline/agent/dispatch.ts", import.meta.url),
		"utf8",
	);
	const continueFootage = readFileSync(
		new URL("../lib/pipeline/agent/continue-footage.ts", import.meta.url),
		"utf8",
	);
	for (const src of [dispatch, continueFootage]) {
		assert.doesNotMatch(src, /experience_id/);
		assert.match(src, /tool:\s*"clip_generate_ideas"/);
		// The handler (tab or box page) builds its context from the app's own.
		assert.doesNotMatch(src, /experienceId/);
	}
	const handler = readFileSync(
		new URL(
			"../packages/actioneditor-editor/services/mcp-relay-handlers.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(handler, /maxClipsBrand/);
	assert.match(handler, /Already transcribed/);
	assert.match(handler, /reused: true/);
	assert.match(handler, /existingQs.set\("filename", name\)/);
	assert.match(dispatch, /sourceId: file\.sourceId/);
	assert.match(dispatch, /sourceId: transcribe\.sourceId/);
});

test("txt2img jobs always name Comfy: nothing draws a picture in Chrome, and a job with no provider would sit in the editing lane", () => {
	const args = argsForPlanJob(
		{ kind: "txt2img", prompt: "laptop", groupId: "slice_1", slideIndex: 2 },
		"pipe1",
	);
	assert.equal(args?.provider, "comfy");
	assert.equal(args?.add, false);
	assert.equal(args?.groupId, "slice_1");
	assert.equal(args?.slideIndex, 2);
});

test("stills match heading tokens and skip cute-but-wrong photos", () => {
	const laptop = matchStillToSlide("Set a weekly goal", [
		{ url: "https://cdn.example/cat.png", labels: ["cat", "sofa"], filename: "cute.jpg" },
		{ url: "https://cdn.example/goal.png", labels: ["laptop", "goal"], filename: "weekly-goal.png" },
	]);
	assert.equal(laptop, "https://cdn.example/goal.png");
	const none = matchStillToSlide("Set a weekly goal", [
		{ url: "https://cdn.example/cat.png", labels: ["cat"], filename: "cute.jpg" },
	]);
	assert.equal(none, undefined);
	const group = applyStillUrlToGroup(
		{
			id: "slice_1",
			name: "Goal",
			templatesByRatio: {},
			componentScenes: [
				{
					kind: "slideshow",
					values: {},
					expand: {
						plannedSlides: [
							{ kind: "content", heading: "Goal", body: "One", narration: "One" },
						],
					},
				},
			],
			mergeData: { columns: ["MEDIA"], rows: [{ id: "r1", values: {} }] },
		},
		"https://cdn.example/still.png",
		0,
	);
	assert.equal(
		group.componentScenes?.[0]?.expand?.plannedSlides?.[0]?.imageUrl,
		"https://cdn.example/still.png",
	);
	assert.match(group.mergeData?.rows?.[0]?.values.MEDIA ?? "", /still\.png/);
});

test("photos-only kit mints photo slices", () => {
	const albums = photoAlbumBlocks([
		{ fileId: "a", name: "alex-laptop.jpg", url: "https://cdn.example/a.jpg" },
		{ fileId: "b", name: "desk.jpg", url: "https://cdn.example/b.jpg" },
	]);
	assert.ok(albums.length >= 1);
	assert.equal(albums[0]?.kind, "photos");
	const gathered = {
		notes: "",
		blocks: albums,
		footage: [],
		ocrCandidates: [],
		rssChecked: false,
	};
	const slices = slicePlannerSources(
		gathered,
		normalizePipelineAgent({ brandIdeasPerRun: 5, documentTreatment: "slideshow" }),
	);
	assert.ok(slices.slices.some((s) => s.kind === "photos" && s.groupId.startsWith("slice_")));
});

test("silent slideshow seeds copy from planned slides", () => {
	const text = silentSlideshowTranscript(
		[{ heading: "One number", body: "Measure weekly", narration: "" }],
		"Comment GOAL",
	);
	assert.match(text, /One number/);
	assert.match(text, /Comment GOAL/);
	assert.equal(silentSlideshowTranscript([], "Follow for more"), "", "a call to action alone is not what a video is about");
});

test("Auto folders nest slices and keep selectedGroupId on a video", () => {
	const nested = nestAutoGroupsBySource(
		normalizeBulkGenerate({
			groups: [
				{ id: "slice_a", name: "Ch 1", templatesByRatio: { "9:16": "t" } },
				{ id: "slice_b", name: "Ch 2", templatesByRatio: { "9:16": "t" } },
			],
			selectedGroupId: "slice_a",
		}),
		[
			{ groupId: "slice_a", sourceFolderName: "Handbook.pdf" },
			{ groupId: "slice_b", sourceFolderName: "Handbook.pdf" },
		],
	);
	const folder = nested.groups?.find((g) => g.kind === "folder");
	assert.ok(folder);
	assert.equal(folder?.name, "Handbook.pdf");
	assert.ok(nested.groups?.every((g) => g.kind === "folder" || g.parentId === folder?.id));
	assert.notEqual(
		nested.groups?.find((g) => g.id === nested.selectedGroupId)?.kind,
		"folder",
	);
});

test("tour and clip-pipeline mention photos", () => {
	const tour = readFileSync(
		new URL("../packages/actioneditor-editor/tour/tour-hub-steps/auto-clip-steps.ts", import.meta.url),
		"utf8",
	);
	assert.match(tour, /photos/);
	assert.match(tour, /outline and write bullets/);
	assert.match(tour, /Karaoke captions/);
	const docs = readFileSync(
		new URL("../docs/mcp/clip-pipeline.md", import.meta.url),
		"utf8",
	);
	assert.match(docs, /Photos are not inert/);
});

test("composeError is visible on the group card", () => {
	const ui = readFileSync(
		new URL("../packages/actioneditor-editor/editor/BulkGenerateSection.tsx", import.meta.url),
		"utf8",
	);
	assert.match(ui, /composeError/);
	assert.match(ui, /tb\("group\.composeFailed"\)/);
	const en = readFileSync(
		new URL("../lib/i18n/messages/en/pipelineGenerate.json", import.meta.url),
		"utf8",
	);
	assert.match(en, /"composeFailed": "compose failed"/);
});

test("Generate Ideas Now reads groupCount and polls workGraph", () => {
	const drawer = readFileSync(
		new URL("../packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx", import.meta.url),
		"utf8",
	);
	assert.match(drawer, /groupCount/);
	assert.match(drawer, /workGraphStatusId/);
	assert.match(drawer, /conversionPreviewParts/);
});

test("clip generate_run slots omit look groups", () => {
	const config = normalizeBulkGenerate({
		groups: [
			{
				id: "slice_doc",
				name: "Doc",
				templatesByRatio: { "9:16": "tmpl-doc" },
				mergeData: {
					columns: ["CLIP_SRC"],
					rows: [{ id: "row-doc", values: { CLIP_SRC: "https://cdn/doc.mp4" } }],
				},
			},
			{
				id: "slice_look_abc_2026-09-22_still_0",
				name: "Look",
				templatesByRatio: { "9:16": "tmpl-look" },
				mergeData: {
					columns: ["CLIP_SRC"],
					rows: [{ id: "row-look", values: { CLIP_SRC: "https://cdn/look.jpg" } }],
				},
			},
		],
	});
	const slots = slotsForAutoGenerate(config, ["slice_doc"]);
	assert.ok(slots.some((slot) => slot.groupId === "slice_doc"));
	assert.ok(slots.every((slot) => !slot.groupId.startsWith("slice_look_")));
});

test("look compose enqueues render only after the still URL exists", async () => {
	const inserts: Array<Record<string, unknown>> = [];
	let updated = false;
	const supabase = {
		from(table: string) {
			if (table === "pipeline_configs") {
				return {
					select() {
						return {
							eq() {
								return {
									maybeSingle: async () => ({
										data: {
											generation_settings: {
												bulkGenerate: {
													groups: [
														{
															id: "slice_look_abc_2026-09-22_still_0",
															name: "Look",
															templatesByRatio: { "9:16": "tmpl" },
															mergeData: {
																columns: ["CLIP_SRC"],
																rows: [{ id: "r", values: { CLIP_SRC: "" } }],
															},
														},
													],
												},
											},
										},
										error: null,
									}),
								};
							},
						};
					},
					update() {
						updated = true;
						return { eq: async () => ({ error: null }) };
					},
				};
			}
			if (table === "mcp_jobs") {
				return {
					insert(row: Record<string, unknown>) {
						inserts.push(row);
						return { select: () => ({ maybeSingle: async () => ({ data: { id: "job" }, error: null }) }) };
					},
				};
			}
			throw new Error(table);
		},
	};
	const { syncLookComposeFromJob } = await import("../lib/pipeline/agent/look-compose-sync");
	const args = {
		__lookComposeFor: {
			pipelineId: "pipe",
			groupId: "slice_look_abc_2026-09-22_still_0",
			targetKey: "CLIP_SRC",
		},
	};
	const skipped = await syncLookComposeFromJob({
		supabase: supabase as never,
		userId: "user",
		args,
		status: "done",
		result: { ok: true },
	});
	assert.equal(skipped, false);
	assert.equal(inserts.length, 0);
	assert.equal(updated, false);
	const wrote = await syncLookComposeFromJob({
		supabase: supabase as never,
		userId: "user",
		args,
		status: "done",
		result: { url: "https://cdn/keeper.jpg" },
	});
	assert.equal(wrote, true);
	assert.equal(updated, true);
	assert.equal(inserts.length, 1);
	assert.equal(inserts[0]?.tool, "generate_run");
	const slots = (inserts[0]?.args as { slots?: Array<{ groupId: string }> }).slots ?? [];
	assert.deepEqual(slots.map((slot) => slot.groupId), ["slice_look_abc_2026-09-22_still_0"]);
});

test("a new look stamps one ratio and a plate does not render", async () => {
	const inserts: Array<Record<string, unknown>> = [];
	const supabase = {
		from(table: string) {
			if (table === "pipeline_configs") {
				return {
					select() {
						return {
							eq() {
								return {
									maybeSingle: async () => ({
										data: {
											generation_settings: {
												bulkGenerate: {
													groups: [
														{
															id: "slice_look_abc_2026-09-22_still_0",
															name: "Look",
															templatesByRatio: { "9:16": "tmpl-a", "16:9": "tmpl-b" },
															mergeData: {
																columns: ["CLIP_SRC"],
																rows: [{ id: "r", values: { CLIP_SRC: "" } }],
															},
														},
													],
												},
											},
										},
										error: null,
									}),
								};
							},
						};
					},
					update() {
						return { eq: async () => ({ error: null }) };
					},
				};
			}
			if (table === "mcp_jobs") {
				return {
					insert(row: Record<string, unknown>) {
						inserts.push(row);
						return { select: () => ({ maybeSingle: async () => ({ data: { id: "job" }, error: null }) }) };
					},
				};
			}
			if (table === "shotstack_templates") {
				return {
					select() {
						return {
							eq() {
								return {
									maybeSingle: async () => ({ data: null, error: null }),
								};
							},
						};
					},
					update() {
						return { eq: async () => ({ error: null }) };
					},
				};
			}
			throw new Error(table);
		},
	};
	const { syncLookComposeFromJob, syncLookPlateFromJob } = await import(
		"../lib/pipeline/agent/look-compose-sync"
	);
	const plate = await syncLookPlateFromJob({
		supabase: supabase as never,
		userId: "user",
		args: {
			__lookPlateFor: {
				pipelineId: "pipe",
				groupId: "slice_look_abc_2026-09-22_still_0",
				targetKey: "CLIP_SRC",
				ratioId: "9:16",
				personUrl: "https://cdn/person.jpg",
				composePrompt: "Keep the pose from Picture 1.",
				width: 768,
				height: 1344,
			},
		},
		status: "done",
		result: { url: "https://cdn/park.jpg" },
	});
	assert.equal(plate, true);
	assert.equal(inserts[0]?.tool, "editor_compose_image");
	assert.equal((inserts[0]?.args as { backgroundImage?: string }).backgroundImage, "https://cdn/park.jpg");
	inserts.length = 0;
	const wrote = await syncLookComposeFromJob({
		supabase: supabase as never,
		userId: "user",
		args: {
			__lookComposeFor: {
				pipelineId: "pipe",
				groupId: "slice_look_abc_2026-09-22_still_0",
				targetKey: "CLIP_SRC",
				ratioId: "9:16",
			},
		},
		status: "done",
		result: { url: "https://cdn/keeper.jpg" },
	});
	assert.equal(wrote, true);
	const slots = (inserts[0]?.args as { slots?: Array<{ ratioId: string; clipSrc?: string }> }).slots ?? [];
	assert.deepEqual(slots, [{ groupId: "slice_look_abc_2026-09-22_still_0", ratioId: "9:16", clipSrc: "https://cdn/keeper.jpg" }]);
	inserts.length = 0;
	const legacy = await syncLookComposeFromJob({
		supabase: supabase as never,
		userId: "user",
		args: {
			__lookComposeFor: {
				pipelineId: "pipe",
				groupId: "slice_look_abc_2026-09-22_still_0",
				targetKey: "CLIP_SRC",
			},
		},
		status: "done",
		result: { url: "https://cdn/legacy.jpg" },
	});
	assert.equal(legacy, true);
	const legacySlots = (inserts[0]?.args as { slots?: Array<{ ratioId: string; clipSrc?: string }> }).slots ?? [];
	assert.deepEqual(
		legacySlots.map((slot) => slot.ratioId),
		["9:16", "16:9"],
	);
	assert.ok(legacySlots.every((slot) => slot.clipSrc == null));
});

test("a look ratio with no canvas template is not rendered", async () => {
	const inserts: Array<Record<string, unknown>> = [];
	const supabase = {
		from(table: string) {
			if (table === "pipeline_configs") {
				return {
					select() {
						return {
							eq() {
								return {
									maybeSingle: async () => ({
										data: {
											generation_settings: {
												bulkGenerate: {
													groups: [
														{
															id: "slice_look_abc_2026-09-22_still_0",
															name: "Look",
															templatesByRatio: { "9:16": "" },
															mergeData: {
																columns: ["CLIP_SRC"],
																rows: [{ id: "r", values: { CLIP_SRC: "" } }],
															},
														},
													],
												},
											},
										},
										error: null,
									}),
								};
							},
						};
					},
					update() {
						return { eq: async () => ({ error: null }) };
					},
				};
			}
			if (table === "mcp_jobs") {
				return {
					insert(row: Record<string, unknown>) {
						inserts.push(row);
						return { select: () => ({ maybeSingle: async () => ({ data: { id: "job" }, error: null }) }) };
					},
				};
			}
			throw new Error(table);
		},
	};
	const { syncLookComposeFromJob } = await import("../lib/pipeline/agent/look-compose-sync");
	const wrote = await syncLookComposeFromJob({
		supabase: supabase as never,
		userId: "user",
		args: {
			__lookComposeFor: {
				pipelineId: "pipe",
				groupId: "slice_look_abc_2026-09-22_still_0",
				targetKey: "CLIP_SRC",
				ratioId: "9:16",
			},
		},
		status: "done",
		result: { url: "https://cdn/keeper.jpg" },
	});
	assert.equal(wrote, true);
	assert.equal(inserts.length, 0);
});

test("the agent's QC jobs carry the rendered video the worker downloads", () => {
	// The worker rejects queue_qc_render without videoUrl; it cannot read pipeline_queue.
	for (const path of ["../lib/pipeline/agent/dispatch.ts", "../lib/pipeline/agent/finish-render.ts"]) {
		const src = readFileSync(new URL(path, import.meta.url), "utf8");
		// The args pass through the tab rule (lib/mcp/vision-tab-route.ts) on the way in.
		assert.match(
			src,
			/tool: "queue_qc_render",\s*args: await tabRoutedArgs\([^{]*"queue_qc_render", \{[^}]*videoUrl,\s*trimmed_video_url: videoUrl,/,
			path,
		);
	}
});

test("stretchTimelineRange cuts a slide short when the voice stops early, never below the floor", () => {
	const tracks = [
		{
			type: "image",
			clips: [
				{ startTime: 0, duration: 5 },
				{ startTime: 5, duration: 5 },
			],
		},
		{ type: "audio", clips: [{ startTime: 0, duration: 2 }] },
	];
	const cut = stretchTimelineRange(tracks, 0, 5, -2);
	assert.equal(cut[0]?.clips?.[0]?.duration, 3);
	assert.equal(cut[0]?.clips?.[1]?.startTime, 3);
	assert.equal(cut[1]?.clips?.[0]?.duration, 2);
	// A 5 s slide with a 1 s voice stops at the 2.5 s floor, not at 1.4 s.
	assert.equal(windowResizeDelta(5, -3.6), -2.5);
	assert.equal(windowResizeDelta(5, 2), 2);
	assert.equal(windowResizeDelta(2, -1), 0);
	const floored = stretchTimelineRange(tracks, 0, 5, -3.6);
	assert.equal(floored[0]?.clips?.[0]?.duration, 2.5);
	assert.equal(floored[0]?.clips?.[1]?.startTime, 2.5);
});

test("a crossfaded deck resizes one slide at a time: the next slide moves, the last one stays", () => {
	// Slide A 0–10.4, B from 9.9 (0.5 s crossfade), C from 14.4.
	const tracks = [
		{
			type: "image",
			clips: [
				{ startTime: 0, duration: 10.4 },
				{ startTime: 9.9, duration: 5 },
				{ startTime: 14.4, duration: 8.8 },
			],
		},
	];
	const grown = stretchTimelineRange(tracks, 0, 10.4, 2, 0.5);
	const near = (a: number | undefined, b: number) => Math.abs((a ?? Number.NaN) - b) < 1e-9;
	assert.ok(near(grown[0]?.clips?.[0]?.duration, 12.4));
	assert.ok(near(grown[0]?.clips?.[1]?.startTime, 11.9));
	assert.ok(near(grown[0]?.clips?.[1]?.duration, 5));
	assert.ok(near(grown[0]?.clips?.[2]?.startTime, 16.4));
	// Cutting B leaves A's crossfade tail alone and pulls C up.
	const cutB = stretchTimelineRange(grown, 11.9, 16.9, -1, 0.5);
	assert.ok(near(cutB[0]?.clips?.[0]?.duration, 12.4));
	assert.ok(near(cutB[0]?.clips?.[1]?.duration, 4));
	assert.ok(near(cutB[0]?.clips?.[2]?.startTime, 15.4));
	// Footage that only crosses into the fade belongs to the next slide.
	const footage = [{ type: "video", clips: [{ startTime: 9.9, duration: 5 }] }];
	assert.ok(near(narrationWindowDelta(footage, 0, 10.4, 3, 0.5), -7));
	assert.ok(near(narrationWindowDelta(footage, 0, 10.4, 3), -6.4));
	// The overlap reads back from how far the deck falls short of its sum.
	assert.equal(inferSceneOverlap([10.4, 5, 8.8, 12.4], 35.1), 0.5);
	assert.equal(inferSceneOverlap([5, 5], 10), 0);
	assert.equal(inferSceneOverlap([5], 5), 0);
	assert.equal(
		visualContentEnd([
			{ type: "image", clips: [{ startTime: 0, duration: 10.4 }, { startTime: 9.9, duration: 5 }] },
			{ type: "audio", clips: [{ startTime: 0, duration: 40 }] },
		]),
		14.9,
	);
});

test("narrationWindowDelta ends a slide with its voice and keeps footage on screen", () => {
	const still = [{ type: "image", clips: [{ startTime: 0, duration: 8 }] }];
	// 8 s slide, 3 s of speech: the slide becomes 3.4 s.
	assert.equal(narrationWindowDelta(still, 0, 8, 3), 3.4 - 8);
	// Speech past the slide still grows it, tail included.
	assert.equal(narrationWindowDelta(still, 0, 5, 7), 7.4 - 5);
	// A slide with footage keeps 4 s of it even for a 1 s line.
	const footage = [{ type: "video", clips: [{ startTime: 0, duration: 5 }] }];
	assert.equal(narrationWindowDelta(footage, 0, 5, 1), -1);
	// Footage in another slide does not hold this one.
	const later = [{ type: "video", clips: [{ startTime: 5, duration: 5 }] }];
	assert.equal(narrationWindowDelta(later, 0, 5, 1), -2.5);
});
