/**
 * Required text lives in one place and is posted once (QA 2026-11-09):
 *   - YouTube: the rule line is only in description (the posted body), not in
 *     youtube_description or platform_settings.youtube.description.
 *   - Sparkl: rules stored in requiredText.rules AND publishing-profile
 *     textRules are folded to one copy; the drawer reads requiredText.rules.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { pipelineRulesFromSettings } from "../lib/clip/copy-context";
import { buildGhlPayloadForAccount } from "../lib/pipeline/ghl-sync";
import type { PipelineQueueItem } from "../lib/pipeline/ghl-sync";
import {
	attachRulesToProfiles,
	foldProfileTextRules,
	type ProfileLike,
	profileTextRulesToRequired,
	stripProfileTextRules,
} from "../lib/posting/publishing-profile-rules";
import {
	applyRulesToPost,
	applyRulesToSocialMeta,
	countText,
	type RequiredTextRule,
} from "../lib/posting/required-text-rules";
import { buildPlatformSettingsFromMeta } from "../lib/social/meta-llm";

// Pipeline 4a1a81fc (Sparkl), generation_settings as stored 2026-11-09.
const SPARKL_GS = {
	requiredText: {
		rules: [
			{ id: "sparkl-tags", mode: "merge", text: "\n\n@TrySparkl #SparklPartner #ad", field: "description", sources: "all", platform: "all", position: "append", scopeMode: "platform" },
			{ id: "sparkl-compliance", mode: "merge", text: "\n\nCosmetic results only. Individual results may vary.", field: "description", sources: "all", platform: "all", position: "append", scopeMode: "platform" },
		],
	},
	publishingProfiles: [
		{
			id: "pp_1784760343682_mufr",
			scope: "all",
			settings: {},
			textRules: [
				{ id: "sparkl-tags", mode: "merge", text: "\n\n@TrySparkl #SparklPartner #ad", field: "description", position: "append" },
				{ id: "sparkl-compliance", mode: "merge", text: "\n\nCosmetic results only. Individual results may vary.", field: "description", position: "append" },
			],
			clipLength: { max: 15, min: 9 },
		},
	],
};
type Card = ProfileLike & { settings?: unknown; clipLength?: unknown };
const SPARKL_PROFILES = SPARKL_GS.publishingProfiles as Card[];
const TAGS_LINE = "@TrySparkl #SparklPartner #ad";
const COMPLIANCE = "Cosmetic results only. Individual results may vary.";

function rules(): RequiredTextRule[] {
	return pipelineRulesFromSettings(SPARKL_GS);
}

function youtubeItem(socialMeta: Record<string, unknown>): PipelineQueueItem {
	return {
		id: "q1",
		clip_title: "Glow in 10 seconds",
		trimmed_video_url: "https://example.com/v.mp4",
		source_video_url: "https://example.com/v.mp4",
		social_meta: socialMeta,
		scheduled_for: null,
	} as unknown as PipelineQueueItem;
}

test("YouTube: rule text is stored once (description), not in youtube_description or platform settings", () => {
	const meta = {
		platforms: [
			{
				platform: "youtube",
				title: "Glow in 10 seconds",
				description: `Ten seconds to glow.\n${TAGS_LINE}\n${COMPLIANCE}`,
				youtube_title: "Glow in 10 seconds",
				youtube_description: `Ten seconds to glow, step by step.\n${TAGS_LINE}\n${COMPLIANCE}`,
				tags: ["glow"],
				call_to_action: "Follow for more",
			},
		],
		platform_settings: {
			youtube: { title: "Glow in 10 seconds", description: `Ten seconds to glow.\n${TAGS_LINE}\n${COMPLIANCE}`, privacyStatus: "public" },
			pinterest: { title: "x" },
		},
		per_account: {
			acct1: { content: `Ten seconds to glow.\n${TAGS_LINE}\n${COMPLIANCE}`, hashtags: "#glow", settings: { title: "Glow", description: `x ${TAGS_LINE}`, type: "short" } },
		},
	};
	const { meta: out } = applyRulesToSocialMeta(meta, rules(), { acct1: "youtube" });
	const yt = (out.platforms as Array<Record<string, string>>)[0];
	assert.equal(countText(yt.description, TAGS_LINE), 1);
	assert.equal(countText(yt.description, COMPLIANCE), 1);
	assert.equal(countText(yt.youtube_description, TAGS_LINE), 0);
	assert.equal(countText(yt.youtube_description, COMPLIANCE), 0);
	assert.equal(yt.youtube_description, "Ten seconds to glow, step by step.");
	const settings = out.platform_settings as Record<string, Record<string, unknown>>;
	assert.equal("description" in settings.youtube, false);
	assert.equal(settings.youtube.title, "Glow in 10 seconds");
	assert.deepEqual(settings.pinterest, { title: "x" });
	const acct = (out.per_account as Record<string, { settings: Record<string, unknown>; content: string }>).acct1;
	assert.equal("description" in acct.settings, false);
	assert.equal(acct.settings.type, "short");
	assert.equal(countText(acct.content, TAGS_LINE), 1);
});

test("YouTube: generated platform settings carry no description copy", () => {
	const settings = buildPlatformSettingsFromMeta([
		{ platform: "youtube", title: "T", description: `D\n${COMPLIANCE}`, tags: [], call_to_action: "", youtube_title: "YT", youtube_description: "YD" },
	] as Parameters<typeof buildPlatformSettingsFromMeta>[0]);
	assert.equal(settings.youtube?.title, "YT");
	assert.equal("description" in (settings.youtube ?? {}), false);
});

test("YouTube post: each rule line is sent exactly once, even from a legacy row", () => {
	// A row saved before the fix: the line in description, youtube_description and settings.
	const legacy = {
		platforms: [
			{
				platform: "youtube",
				title: "Glow",
				youtube_title: "Glow in 10 seconds",
				description: `Ten seconds to glow.\n${TAGS_LINE}\n${COMPLIANCE}\n${COMPLIANCE}`,
				youtube_description: `Longer copy.\n${TAGS_LINE}\n${COMPLIANCE}`,
				tags: ["glow", "SparklPartner"],
			},
		],
		platform_settings: { youtube: { title: "", description: `Ten seconds.\n${COMPLIANCE}` } },
	};
	const payload = buildGhlPayloadForAccount(
		youtubeItem(legacy),
		"ghl_acct",
		"youtube",
		legacy.platform_settings as Record<string, Record<string, unknown>>,
		undefined,
		"local1",
		{ requiredTextRules: rules() },
	);
	assert.equal(countText(payload.summary, TAGS_LINE), 1);
	assert.equal(countText(payload.summary, COMPLIANCE), 1);
	assert.equal(countText(payload.summary, "#SparklPartner"), 1);
	// youtube_description is not posted: its copy text never reaches GHL.
	assert.equal(countText(payload.summary, "Longer copy."), 0);
	const details = payload.youtubePostDetails as Record<string, unknown>;
	assert.equal("description" in details, false);
	assert.equal(details.title, "Glow in 10 seconds");
});

test("the same line from requiredText and profile textRules is posted once", () => {
	// Even if both copies reached the post-time pass as separate rules.
	const doubled = [...rules(), ...profileTextRulesToRequired(SPARKL_PROFILES)];
	assert.equal(doubled.length, 4);
	const applied = applyRulesToPost({ caption: "Ten seconds to glow.", hashtags: ["glow"], title: "", platform: "youtube", rules: doubled });
	const body = `${applied.caption}\n${applied.hashtags.map((t) => `#${t}`).join(" ")}`;
	assert.equal(countText(body, TAGS_LINE), 1);
	assert.equal(countText(body, COMPLIANCE), 1);
});

test("Sparkl: folding profile textRules keeps one copy", () => {
	const folded = foldProfileTextRules(rules(), SPARKL_PROFILES);
	assert.equal(folded.rules.length, 2);
	assert.equal(folded.moved.length, 0);
	assert.equal(folded.duplicates.length, 2);
	assert.deepEqual(folded.profiles[0].textRules, []);
	assert.deepEqual(folded.profiles[0].clipLength, { max: 15, min: 9 });
});

test("profile textRules with no requiredText twin move into requiredText", () => {
	const folded = foldProfileTextRules(rules(), [
		{ id: "a", scope: "platform", platform: "tiktok", textRules: [{ id: "sparkl-tags", field: "description", mode: "merge", position: "append", text: "TikTok only line" }] },
	]);
	assert.equal(folded.moved.length, 1);
	assert.equal(folded.rules.length, 3);
	const moved = folded.rules[2];
	assert.equal(moved.platform, "tiktok");
	assert.notEqual(moved.id, "sparkl-tags", "a clashing id is renamed");
});

test("drawer: cards are filled from requiredText.rules, never from both", () => {
	let n = 0;
	const make = (scope: { scope: "account" | "platform" | "all"; accountId?: string; platform?: string }): Card => ({ id: `new${n++}`, ...scope, settings: {}, textRules: [] });
	const cards = attachRulesToProfiles(SPARKL_PROFILES, rules(), make);
	assert.equal(cards.length, 1);
	const tr = cards[0].textRules as Array<{ text: string }>;
	assert.equal(tr.length, 2);
	// A platform rule with no card gets one.
	const withTikTok = attachRulesToProfiles(SPARKL_PROFILES, [
		...rules(),
		{ id: "t", scopeMode: "platform", platform: "tiktok", field: "description", position: "append", text: "TT" },
	], make);
	assert.equal(withTikTok.length, 2);
	assert.equal(withTikTok[1].platform, "tiktok");
	// An old pipeline with rules only in its profiles keeps them until the next save moves them.
	const legacy = attachRulesToProfiles(SPARKL_PROFILES, [], make);
	assert.equal((legacy[0].textRules as unknown[]).length, 2);
	// Saving stores profiles without textRules.
	assert.deepEqual(stripProfileTextRules(cards)[0].textRules, []);
});
