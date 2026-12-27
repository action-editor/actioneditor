import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { absorbDeprecatedPreset } from "../lib/bulk-generate/absorb-preset";
import { rowsFromLikedClips } from "../lib/bulk-generate/merge-data";
import { addIdeaTemplateGroups } from "../lib/bulk-generate/idea-template-groups";
import { normalizeBulkGenerate } from "../lib/bulk-generate/types";
import { pipelineAgentTools } from "../lib/pipeline/agent/allowlist";
import {
	accountIdsForSocialCopy,
	accountIdsFromPublishingProfiles,
	publishingAccountsHeader,
} from "../lib/pipeline/agent/posting-accounts";
import { applyPipelinePlan } from "../lib/pipeline/agent/apply-plan";
import { isDocumentSource, isFootageSource } from "../lib/pipeline/agent/classify-source";
import {
	copyWasTried,
	lacksCopy,
	qcResultPassed,
	shouldAutoApproveItem,
	socialMetaHasCopy,
} from "../lib/pipeline/agent/harvest";
import { writeCopy } from "../lib/posting/copy";
import {
	extractJsonObject,
	heuristicPlan,
	parsePipelinePlan,
} from "../lib/pipeline/agent/plan";
import {
	isAgentSlotDue,
	mergeSlotClaims,
	nextScheduleSlotIso,
	normalizePipelineAgent,
	scheduleAtFromDelay,
} from "../lib/pipeline/agent/settings";
import {
	dueWakeTokens,
	mintAgentWakes,
	mintQueuedSlot,
	sortWakeTokens,
} from "../lib/pipeline/agent/wake-queue";
import { toolForJobKind } from "../lib/pipeline/agent/work-graph";
import { ALL_TOOLS } from "../lib/mcp/registry";

test("document vs footage classification", () => {
	assert.equal(isDocumentSource({ fileId: "1", name: "book.pdf" }), true);
	assert.equal(isDocumentSource({ fileId: "2", name: "notes.md" }), true);
	assert.equal(isFootageSource({ fileId: "3", name: "talk.mp4" }), true);
	assert.equal(isDocumentSource({ fileId: "3", name: "talk.mp4" }), false);
});

test("slots keep claimedAt when the HH:MM is unchanged", () => {
	const first = mergeSlotClaims([], ["13:00"], new Date("2026-01-01T00:00:00Z"));
	const next = mergeSlotClaims(
		first,
		["13:00", "21:30"],
		new Date("2026-06-01T00:00:00Z"),
	);
	assert.equal(next.find((s) => s.hour === 13)?.claimedAt, first[0]?.claimedAt);
	assert.equal(next.find((s) => s.hour === 21)?.minute, 0);
	assert.ok(next.find((s) => s.hour === 21)?.claimedAt !== first[0]?.claimedAt);
});

test("inactive weekdays do not wake; an hour slot is due any minute in that hour", () => {
	const saturday = new Date("2026-09-05T17:10:00Z");
	const weekdayOnly = normalizePipelineAgent({
		enabled: true,
		timezone: "UTC",
		slots: [{ hour: 17, minute: 0, claimedAt: "2026-01-01T00:00:00Z" }],
		activeDays: [1, 2, 3, 4, 5],
	});
	assert.equal(isAgentSlotDue(weekdayOnly, saturday), false);
	const weekendHour = normalizePipelineAgent({
		enabled: true,
		timezone: "UTC",
		slots: [{ hour: 17, minute: 30, claimedAt: "2026-01-01T00:00:00Z" }],
		activeDays: [6],
	});
	assert.equal(weekendHour.slots[0]?.minute, 0);
	assert.equal(isAgentSlotDue(weekendHour, saturday), true);
});

test("CTA message and comment word keep trailing spaces while typing", () => {
	const midWord = normalizePipelineAgent({
		cta: { kind: "like", message: "hello ", commentWord: "go " },
	});
	assert.ok(midWord.cta, "a cta that was passed in must survive normalizing");
	assert.equal(midWord.cta.message, "hello ");
	assert.equal(midWord.cta.commentWord, "go ");
	const linked = normalizePipelineAgent({
		cta: { kind: "buy", url: "https://example.com/offer", affiliateLinkId: "link-1" },
	});
	assert.equal(linked.cta?.affiliateLinkId, "link-1");
	assert.equal(linked.cta?.url, "https://example.com/offer");
	const signup = normalizePipelineAgent({
		cta: {
			kind: "visit_website",
			url: "https://example.com/join",
			affiliateLinkId: "link-1",
			affiliateTargetId: "signup",
		},
	});
	assert.equal(signup.cta?.affiliateTargetId, "signup");
	const blank = normalizePipelineAgent({
		cta: { kind: "like", message: "   ", commentWord: "  " },
	});
	// Whitespace-only fields drop out, but the cta itself stays — asserting
	// these through `?.` would also pass if the whole cta were discarded.
	assert.ok(blank.cta, "a blank message empties the field, not the cta");
	assert.equal(blank.cta.message, undefined);
	assert.equal(blank.cta.commentWord, undefined);
});

test("ideasPerRun defaults to 5 and clamps 1–20", () => {
	assert.equal(normalizePipelineAgent({}).ideasPerRun, 5);
	assert.equal(normalizePipelineAgent({}).brandIdeasPerRun, 5);
	assert.deepEqual(normalizePipelineAgent({}).avatarLooks, {
		enabled: false,
		imagesPerRun: 0,
		videosPerRun: 0,
		videoMode: "i2v",
		talkingPoints: "",
		varyClothes: false,
	});
	assert.deepEqual(normalizePipelineAgent({}).photoTimeOfDay, {
		enabled: false,
		source: "generated",
		value: "morning",
	});
	assert.equal(normalizePipelineAgent({ ideasPerRun: 3 }).ideasPerRun, 3);
	assert.equal(normalizePipelineAgent({ ideasPerRun: 3 }).brandIdeasPerRun, 3);
	assert.equal(normalizePipelineAgent({ ideasPerRun: 0 }).ideasPerRun, 1);
	assert.equal(normalizePipelineAgent({ ideasPerRun: 99 }).ideasPerRun, 20);
	assert.equal(normalizePipelineAgent({ ideasPerRun: "nope" }).ideasPerRun, 5);
	const splitWins = normalizePipelineAgent({
		ideasPerRun: 20,
		brandIdeasPerRun: 10,
	});
	assert.equal(splitWins.brandIdeasPerRun, 10);
	// One number now: ideasPerRun follows the saved brand count.
	assert.equal(splitWins.ideasPerRun, 10);
	const dispatch = readFileSync(
		new URL("../lib/pipeline/agent/dispatch.ts", import.meta.url),
		"utf8",
	);
	assert.match(dispatch, /planFootageWake/);
	assert.match(dispatch, /maxClips: clipQuota/);
	assert.match(dispatch, /maxClipsBrand: brandJobQuota/);
	assert.match(dispatch, /ideasQuota: clipQuota/);
	assert.match(dispatch, /brandIdeasQuota: brandJobQuota/);
	assert.match(dispatch, /const phase = "plan"/);
});

test("legacy publish fields migrate onto posting; generate stays independent", () => {
	const migrated = normalizePipelineAgent({
		enabled: true,
		timezone: "America/New_York",
		slots: [{ hour: 9, claimedAt: "2026-01-01T00:00:00Z" }],
		activeDays: [1, 2, 3, 4, 5],
		publish: "next_slot",
		autoApprove: true,
		accountIds: ["acc_1"],
		delayDays: 1,
		delayHours: 2,
	});
	assert.equal(migrated.enabled, true);
	assert.equal(migrated.posting.enabled, true);
	assert.equal(migrated.posting.publish, "next_slot");
	assert.equal(migrated.posting.timezone, "America/New_York");
	assert.equal(migrated.posting.slots[0]?.hour, 9);
	assert.deepEqual(migrated.posting.activeDays, [1, 2, 3, 4, 5]);
	assert.deepEqual(migrated.posting.accountIds, ["acc_1"]);
	assert.equal(migrated.publish, "next_slot");

	const split = normalizePipelineAgent({
		enabled: true,
		timezone: "UTC",
		slots: [{ hour: 9, claimedAt: "2026-01-01T00:00:00Z" }],
		activeDays: [1, 2, 3, 4, 5],
		posting: {
			enabled: true,
			timezone: "America/Los_Angeles",
			slots: [{ hour: 18, claimedAt: "2026-02-01T00:00:00Z" }],
			activeDays: [0, 6],
			publish: "post_now",
			autoApprove: true,
		},
	});
	assert.equal(split.timezone, "UTC");
	assert.equal(split.slots[0]?.hour, 9);
	assert.equal(split.posting.timezone, "America/Los_Angeles");
	assert.equal(split.posting.slots[0]?.hour, 18);
	assert.deepEqual(split.posting.activeDays, [0, 6]);
	assert.equal(split.posting.publish, "post_now");
	assert.equal(isAgentSlotDue(split, new Date("2026-09-05T09:10:00Z")), false);
	assert.equal(
		isAgentSlotDue(split.posting, new Date("2026-09-07T01:10:00Z")),
		true,
	);
});

test("nextScheduleSlotIso skips the current hour and lands on the next active day", () => {
	const now = new Date("2026-09-05T17:10:00Z");
	const next = nextScheduleSlotIso(
		{
			timezone: "UTC",
			slots: [
				{ hour: 17, minute: 0, claimedAt: "2026-01-01T00:00:00Z" },
				{ hour: 21, minute: 0, claimedAt: "2026-01-01T00:00:00Z" },
			],
			activeDays: [0, 6],
		},
		now,
	);
	assert.equal(next, "2026-09-05T21:00:00.000Z");
	const monday = nextScheduleSlotIso(
		{
			timezone: "UTC",
			slots: [{ hour: 9, minute: 0, claimedAt: "2026-01-01T00:00:00Z" }],
			activeDays: [1],
		},
		now,
	);
	assert.equal(monday, "2026-09-07T09:00:00.000Z");
});

test("posting wakes mint independently of generation", () => {
	const now = new Date("2026-09-05T18:10:00Z");
	const agent = mintAgentWakes(
		normalizePipelineAgent({
			enabled: false,
			timezone: "UTC",
			slots: [{ hour: 9, claimedAt: "2026-01-01T00:00:00Z" }],
			posting: {
				enabled: true,
				timezone: "UTC",
				slots: [{ hour: 18, claimedAt: "2026-01-01T00:00:00Z" }],
				activeDays: [0, 6],
				publish: "post_now",
				autoApprove: true,
			},
		}),
		now,
	);
	assert.equal(agent.queuedSlot, null);
	assert.equal(agent.posting.queuedSlot?.hour, 18);
	assert.equal(
		dueWakeTokens([{ pipelineId: "p1", userId: "u", agent }], now, "generate").length,
		0,
	);
	assert.equal(
		dueWakeTokens([{ pipelineId: "p1", userId: "u", agent }], now, "post").length,
		1,
	);
});

test("publishing profile toggles resolve post destinations", () => {
	const accounts = [
		{ id: "ig1", platform: "instagram" },
		{ id: "yt1", platform: "youtube" },
		{ id: "ig2", platform: "instagram" },
	];
	assert.deepEqual(
		accountIdsFromPublishingProfiles(
			[{ scope: "account", accountId: "ig1", post: true }],
			accounts,
		),
		["ig1"],
	);
	assert.deepEqual(
		accountIdsFromPublishingProfiles(
			[{ scope: "platform", platform: "instagram", post: true }],
			accounts,
		),
		[],
	);
	assert.deepEqual(
		accountIdsFromPublishingProfiles(
			[
				{ scope: "all", post: true },
				{ scope: "account", accountId: "yt1", post: false },
				{ scope: "account", accountId: "ig2", post: true },
			],
			accounts,
		),
		["ig2"],
	);
	assert.deepEqual(
		accountIdsFromPublishingProfiles([{ scope: "all", post: true }], accounts),
		[],
	);
});

test("copy and auto-post are independent account switches", () => {
	const entries = [
		{ scope: "account" as const, accountId: "a1", generate: true, post: false },
		{ scope: "account" as const, accountId: "a2", generate: false, post: true },
		{ scope: "account" as const, accountId: "a3" },
	];
	assert.deepEqual(accountIdsForSocialCopy(entries), ["a1", "a3"]);
	assert.deepEqual(accountIdsFromPublishingProfiles(entries), ["a2"]);
	assert.equal(
		publishingAccountsHeader({ entries, leaveInReview: true }),
		"2 accounts copy · leave in review",
	);
	assert.equal(
		publishingAccountsHeader({ entries, leaveInReview: false }),
		"2 accounts copy · 1 auto-post",
	);
});

test("scheduleAtFromDelay is always in the future", () => {
	const now = new Date("2026-09-05T12:00:00Z");
	const inTwoDays = scheduleAtFromDelay({ delayDays: 2, delayHours: 3 }, now);
	assert.equal(inTwoDays, "2026-09-07T15:00:00.000Z");
	const bumped = scheduleAtFromDelay({ delayDays: 0, delayHours: 0 }, now);
	assert.equal(bumped, "2026-09-05T13:00:00.000Z");
});

test("same-hour wakes serialize FCFS by claimedAt (1:00 then 1:05)", () => {
	const tokens = sortWakeTokens([
		{
			pipelineId: "bob",
			userId: "u2",
			slotHour: 13,
			claimedAt: "2026-06-01T00:00:00Z",
			agent: normalizePipelineAgent({
				enabled: true,
				slots: [{ hour: 13, claimedAt: "2026-06-01T00:00:00Z" }],
			}),
		},
		{
			pipelineId: "alice",
			userId: "u1",
			slotHour: 13,
			claimedAt: "2026-01-01T00:00:00Z",
			agent: normalizePipelineAgent({
				enabled: true,
				slots: [{ hour: 13, claimedAt: "2026-01-01T00:00:00Z" }],
			}),
		},
	]);
	assert.equal(tokens[0]?.pipelineId, "alice");
	assert.equal(tokens[1]?.pipelineId, "bob");
});

test("leftover 1pm tokens still drain before a 2pm wake", () => {
	const tokens = sortWakeTokens([
		{
			pipelineId: "carol",
			userId: "u3",
			slotHour: 14,
			claimedAt: "2026-01-01T00:00:00Z",
			agent: normalizePipelineAgent({ enabled: true }),
		},
		{
			pipelineId: "bob",
			userId: "u2",
			slotHour: 13,
			claimedAt: "2026-06-01T00:00:00Z",
			agent: normalizePipelineAgent({ enabled: true }),
		},
	]);
	assert.equal(tokens[0]?.pipelineId, "bob");
	assert.equal(tokens[1]?.pipelineId, "carol");
});

test("a pipeline is due on its hour and not within 60 minutes of lastWakeAt", () => {
	const now = new Date("2026-09-05T17:10:00Z");
	const agent = mintQueuedSlot(
		normalizePipelineAgent({
			enabled: true,
			timezone: "UTC",
			slots: [{ hour: 17, claimedAt: "2026-01-01T00:00:00Z" }],
		}),
		now,
	);
	assert.ok(agent.queuedSlot);
	assert.equal(isAgentSlotDue(agent, now), true);
	assert.equal(
		isAgentSlotDue({ ...agent, lastWakeAt: "2026-09-05T17:05:00Z" }, now),
		false,
	);
	const tokens = dueWakeTokens([{ pipelineId: "p1", userId: "u", agent }], now);
	assert.equal(tokens.length, 1);
	const cooled = mintQueuedSlot(
		{ ...agent, queuedSlot: null, lastWakeAt: "2026-09-05T17:05:00Z" },
		now,
	);
	assert.equal(cooled.queuedSlot, null);
	assert.equal(dueWakeTokens([{ pipelineId: "p1", userId: "u", agent: cooled }], now).length, 0);
});

test("mintQueuedSlot does not overwrite a leftover earlier-hour claim", () => {
	const leftover = normalizePipelineAgent({
		enabled: true,
		timezone: "UTC",
		slots: [
			{ hour: 13, claimedAt: "2026-01-01T00:00:00Z" },
			{ hour: 17, claimedAt: "2026-01-01T00:00:00Z" },
		],
		queuedSlot: {
			hour: 13,
			dayKey: "2026-09-05",
			claimedAt: "2026-01-01T00:00:00Z",
		},
	});
	const next = mintQueuedSlot(leftover, new Date("2026-09-05T17:10:00Z"));
	assert.equal(next.queuedSlot?.hour, 13);
});

test("heuristic plan turns RSS items into training rows", () => {
	const plan = heuristicPlan({
		notes: "",
		blocks: [
			{
				id: "rss1",
				kind: "rss",
				title: "Lesson one",
				text: "How to set a goal. Start with why.",
				enclosureUrl: "https://ex/a.mp4",
			},
		],
		footage: [],
		ocrCandidates: [],
		rssChecked: true,
	});
	assert.ok(plan.rows.length >= 1);
	assert.equal(plan.rows[0]?.values.MODULE_TITLE, "Lesson one");
	assert.equal(plan.rows[0]?.values.CLIP_SRC, "https://ex/a.mp4");
	assert.ok(plan.jobs.some((j) => j.kind === "generate_run"));
	assert.ok(plan.jobs.some((j) => j.kind === "ocr") === false);
});

test("empty PDF extract becomes an OCR work-graph job", () => {
	const plan = heuristicPlan({
		notes: "",
		blocks: [],
		footage: [],
		ocrCandidates: [{ fileId: "pdf1", name: "scan.pdf", url: "https://ex/p.png" }],
		rssChecked: false,
	});
	assert.ok(plan.jobs.some((j) => j.kind === "ocr" && j.imageUrl === "https://ex/p.png"));
	assert.equal(toolForJobKind("ocr"), "media_understand");
});

test("applyPipelinePlan writes merge rows and clones wrap templates", () => {
	const seeded = normalizeBulkGenerate({
		groups: [
			{
				id: "mod",
				name: "Module",
				templatesByRatio: { "16:9": "tpl_mod" },
			},
		],
		selectedGroupId: "mod",
	});
	const withTpl = seeded;
	const next = applyPipelinePlan(withTpl, {
		groups: [{ name: "Module", cloneFromSelected: true }],
		rows: [
			{
				values: { MODULE_TITLE: "A", HEADLINE: "A", AI_VOICEOVER: "Speak" },
				teachingForm: "slideshow",
			},
		],
		jobs: [{ kind: "generate_run" }],
	});
	const group = next.groups?.find((g) => g.name === "Module") ?? next.groups?.[0];
	assert.equal(group?.templatesByRatio["16:9"], "tpl_mod");
	assert.equal(group?.mergeData?.rows[0]?.values.MODULE_TITLE, "A");
	assert.equal(group?.mergeData?.rows[0]?.values.AI_MODE, "t2v");
	assert.equal(group?.mergeData?.rows[0]?.values.AI_VOICEOVER, "Speak");
});

test("parsePipelinePlan reads 27B JSON and extractJsonObject strips fences", () => {
	const raw = parsePipelinePlan(
		extractJsonObject(
			'Sure.\n{"groups":[{"name":"Post"}],"rows":[{"values":{"HEADLINE":"Hi"}}],"jobs":[{"kind":"qc"}]}',
		),
	);
	assert.equal(raw?.groups[0]?.name, "Post");
	assert.equal(raw?.rows[0]?.values.HEADLINE, "Hi");
});

test("clip ideas seed HEADLINE plus CLIP_SRC", () => {
	const table = rowsFromLikedClips([
		{ id: "c1", title: "Hook", startSec: 1, endSec: 8, providerFileId: "f" },
	]);
	assert.ok(table.columns?.includes("HEADLINE"));
	assert.equal(table.rows[0]?.values.HEADLINE, "Hook");
	const groups = addIdeaTemplateGroups(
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
		[
		{
			fileId: "f",
			startSec: 1,
			endSec: 8,
			title: "Hook",
			provider: "Rss",
		},
	]);
	const idea = groups.groups?.find((g) => g.id.startsWith("idea_"));
	assert.equal(idea?.mergeData?.rows[0]?.values.HEADLINE, "Hook");
});

test("work-graph maps kinds; publish tools only when autoApprove", () => {
	assert.equal(toolForJobKind("ocr"), "media_understand");
	assert.equal(toolForJobKind("t2v"), "editor_animate_scene");
	assert.ok(pipelineAgentTools(false).includes("pipeline_plan_from_sources"));
	assert.ok(!pipelineAgentTools(false).includes("queue_approve"));
	assert.ok(pipelineAgentTools(true).includes("queue_post_now"));
});

test("auto-approve requires copy, QC pass, and a non-review publish mode", () => {
	assert.equal(socialMetaHasCopy({ title: "Hi" }), true);
	// What the writer saves when there was nothing to write from: the platforms, without a word for them.
	const empty = { platforms: [{ platform: "youtube", title: "", description: "", tags: [] }], low_confidence: true, grounding_basis: "none" };
	assert.deepEqual([socialMetaHasCopy(empty), copyWasTried(empty)], [false, true], "no text, and a wake does not ask for it again and again");
	assert.deepEqual([socialMetaHasCopy({}), copyWasTried({}), copyWasTried(null)], [false, false, false]);
	assert.equal(socialMetaHasCopy({ platforms: [{ platform: "youtube", title: "", description: "It rains." }] }), true);
	assert.equal(socialMetaHasCopy(writeCopy({}, { general: {}, accounts: { yt: { caption: "Only here" } } })), true);
	assert.equal(socialMetaHasCopy(writeCopy({}, { general: {}, platforms: { youtube: { settings: { privacyLevel: "private" } } } })), false, "a setting is not text");
	const post = (post_kind: string, meta: Record<string, unknown> = {}) => ({ trimmed_video_url: "https://cdn.example.com/a", social_meta: writeCopy({ post_kind, ...meta }, { general: {} }) });
	assert.deepEqual(["video", "image", "text"].map((kind) => lacksCopy(post(kind))), [true, false, false], "a picture may go out without a word");
	assert.equal(lacksCopy({ trimmed_video_url: "https://cdn.example.com/a.mp4", social_meta: writeCopy({}, { general: { caption: "It rains." } }) }), false);
	assert.equal(qcResultPassed({ verdict: { pass: true } }), true);
	assert.equal(
		shouldAutoApproveItem({
			status: "reviewing",
			hasCopy: true,
			qcPass: true,
			autoApprove: true,
			publish: "post_now",
		}),
		true,
	);
	assert.equal(
		shouldAutoApproveItem({
			status: "reviewing",
			hasCopy: true,
			qcPass: false,
			autoApprove: true,
			publish: "post_now",
		}),
		false,
	);
	assert.equal(
		shouldAutoApproveItem({
			status: "reviewing",
			hasCopy: true,
			qcPass: true,
			autoApprove: true,
			publish: "review",
		}),
		false,
	);
});

test("absorbDeprecatedPreset folds craft into Leave in review and strips the recipe", () => {
	const craft = absorbDeprecatedPreset({
		bulkGenerate: {
			preset: { id: "vsl", finish: "craft" },
			groups: [{ id: "g", name: "VSL", templatesByRatio: { "16:9": "tpl" } }],
		},
		agent: { posting: { publish: "next_slot", autoApprove: true } },
	});
	assert.equal(craft.dirty, true);
	assert.equal(
		(craft.gen.bulkGenerate as { preset?: unknown }).preset,
		undefined,
	);
	const agent = craft.gen.agent as {
		publish: string;
		autoApprove: boolean;
		posting: { publish: string; autoApprove: boolean };
	};
	assert.equal(agent.publish, "review");
	assert.equal(agent.autoApprove, false);
	assert.equal(agent.posting.publish, "review");
	assert.equal(agent.posting.autoApprove, false);
	assert.equal(
		((craft.gen.bulkGenerate as { groups: Array<{ templatesByRatio: Record<string, string> }> })
			.groups[0]?.templatesByRatio["16:9"]),
		"tpl",
	);

	const auto = absorbDeprecatedPreset({
		bulkGenerate: { preset: { id: "clips", finish: "auto_post" } },
		agent: { posting: { publish: "next_slot", autoApprove: true } },
	});
	assert.equal(auto.dirty, true);
	assert.equal(
		(auto.gen.bulkGenerate as { preset?: unknown }).preset,
		undefined,
	);
	const autoAgent = auto.gen.agent as { posting?: { publish: string } } | undefined;
	assert.equal(autoAgent?.posting?.publish ?? "next_slot", "next_slot");

	const clean = absorbDeprecatedPreset({
		bulkGenerate: { groups: [] },
		agent: { posting: { publish: "post_now" } },
	});
	assert.equal(clean.dirty, false);
});

test("MCP registry includes pipeline author tools", () => {
	const names = new Set(ALL_TOOLS.map((t) => t.name));
	assert.ok(names.has("pipeline_plan_from_sources"));
	assert.ok(names.has("pipeline_set_agent"));
});
