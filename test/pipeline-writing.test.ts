/**
 * One reading of how a pipeline's post texts are written (lib/social/pipeline-writing.ts), and the review card's
 * Regenerate buttons asking with it: they wrote in the stock tone, with no brand, claim strength or required text.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { runWithLlmComplete } from "../lib/llm/complete-slot";
import { regenerateField, regeneratePlatformMeta } from "../lib/social/meta-llm";
import { pipelineTools } from "../lib/mcp/tools/pipelines";
import { cardsWithSavedWriting, pipelineWriting, type WritingCard, writingShared } from "../lib/social/pipeline-writing";
import { fakeTables } from "./helpers/fake-tables";

const SETTINGS = {
	aiSettings: { tone: "casual", length: "short", hashtagCount: 5, includeEmojis: false, includeCTA: true, accountOverrides: [{ accountId: "acc-tt", tone: "bold" }] },
	publishingProfiles: [
		{ id: "all", scope: "all", aiCopy: { tone: "casual" } },
		{ id: "tt", scope: "platform", platform: "tiktok", aiCopy: { tone: "witty", hashtagCount: 2, length: undefined } },
		{ id: "a", scope: "account", platform: "tiktok", accountId: "acc-tt", aiCopy: { tone: "bold" } },
		{ id: "b", scope: "account", platform: "facebook", accountId: "acc-off", generate: false, aiCopy: { tone: "educational" } },
		{ id: "c", scope: "account", platform: "facebook", accountId: "acc-plain" },
	],
	requiredText: {
		rules: [
			{ id: "r1", scopeMode: "platform", platform: "all", field: "description", position: "append", text: "Paid partnership" },
			{ id: "r2", scopeMode: "account", platform: "all", accountId: "acc-tt", field: "description", position: "append", text: "Prices in euros" },
		],
	},
	brandGuide: { brandName: "Northwind", voiceNotes: "Dry humour" },
	agent: { claimStrength: 1, cta: { kind: "visit_website", url: "https://example.com/shop" } },
};

test("everything a pipeline says about its texts is read in one place", () => {
	const w = pipelineWriting(SETTINGS);
	assert.equal(w.aiSettings?.tone, "casual");
	assert.deepEqual(w.aiSettings?.platformOverrides, { tiktok: { tone: "witty", hashtagCount: 2 } }, "only what the card sets");
	assert.deepEqual(w.aiSettings?.accountOverrides, [{ accountId: "acc-tt", platform: "tiktok", tone: "bold" }], "with its platform, and none for a Copy switch that is off");
	assert.equal(w.requiredTextRules?.length, 2);
	assert.match(w.brandCopy ?? "", /Northwind[\s\S]*Dry humour/);
	assert.match(w.claimTone ?? "", /claim strength 1 of 5/);
	assert.equal(w.agentCta?.url, "https://example.com/shop");
});

test("a platform's tone set by an AI app comes after the card's; an empty pipeline leaves the writer its defaults", () => {
	const w = pipelineWriting({ ...SETTINGS, aiSettings: { ...SETTINGS.aiSettings, platformOverrides: { tiktok: { tone: "friendly" }, youtube: { length: "long" } } } });
	assert.deepEqual(w.aiSettings?.platformOverrides, { tiktok: { tone: "friendly", hashtagCount: 2 }, youtube: { length: "long" } });
	for (const empty of [undefined, null, {}, { publishingProfiles: [], requiredText: {} }]) {
		const none = pipelineWriting(empty);
		assert.deepEqual([none.aiSettings, none.requiredTextRules, none.agentCta, none.brandCopy], [undefined, undefined, undefined, undefined]);
		assert.match(none.claimTone ?? "", /Say only what the text given here says/);
	}
});

test("a tone an AI app sets is what texts are written in, and the pipeline's window shows it and keeps it", async () => {
	type Settings = { publishingProfiles?: WritingCard[]; aiSettings?: Record<string, unknown> };
	const db = fakeTables({ pipeline_configs: [{ id: "p1", user_id: "u1", generation_settings: SETTINGS }] });
	const saved = () => db.tables.pipeline_configs[0].generation_settings as Settings;
	const call = (name: string, args: Record<string, unknown>) =>
		pipelineTools.find((t) => t.name === name)?.handler?.({ pipelineId: "p1", ...args }, { supabase: db.client, userId: "u1" } as never);
	const written = () => pipelineWriting(saved()).aiSettings;
	// The window: what it shows, and what a save of it leaves (its cards, and aiSettings from the one for every platform).
	const stock = { tone: "professional", length: "medium", hashtagCount: 5, includeEmojis: true, includeCTA: true };
	const shown = () => cardsWithSavedWriting(saved().publishingProfiles ?? [], saved().aiSettings, stock, (platform) => (platform ? { scope: "platform", platform } : { scope: "all" }));
	const saveWindow = () => {
		const cards = shown();
		db.tables.pipeline_configs[0].generation_settings = { ...saved(), publishingProfiles: cards, aiSettings: { ...stock, ...cards.find((c) => c.scope === "all")?.aiCopy } };
	};
	const toneOf = (platform: string | null) => shown().find((c) => (platform ? c.scope === "platform" && c.platform === platform : c.scope === "all"))?.aiCopy?.tone;

	await call("pipeline_set_publishing_profiles", {
		profiles: [
			{ scope: "all", aiCopy: { tone: "friendly", language: "es" } },
			{ scope: "account", platform: "tiktok", accountId: "acc-tt", aiCopy: { tone: "witty" } },
		],
	});
	assert.deepEqual(written(), { tone: "friendly", language: "es", accountOverrides: [{ accountId: "acc-tt", platform: "tiktok", tone: "witty" }] }, "nothing of the cards it replaced");
	await call("pipeline_set_publishing_profiles", { profiles: [{ scope: "platform", platform: "youtube", aiCopy: { length: "long" } }] });
	assert.deepEqual(written(), { tone: "friendly", language: "es", platformOverrides: { youtube: { length: "long" } } }, "no card for every platform: that stays as it was");
	assert.equal(toneOf(null), "friendly");

	await call("pipeline_set_ai_platform_override", { platform: "youtube", tone: "bold" });
	await call("pipeline_set_ai_platform_override", { platform: "facebook", tone: "witty" });
	await call("pipeline_update_setting", { path: "aiSettings.tone", value: "casual" });
	const asked = written();
	assert.deepEqual([asked?.tone, asked?.platformOverrides], ["casual", { youtube: { length: "long", tone: "bold" }, facebook: { tone: "witty" } }]);
	assert.deepEqual([toneOf(null), toneOf("youtube"), toneOf("facebook")], ["casual", "bold", "witty"]);
	saveWindow();
	const kept = written();
	assert.deepEqual([kept?.tone, kept?.language, kept?.platformOverrides], ["casual", "es", asked?.platformOverrides]);

	await call("pipeline_set_ai_platform_override", { platform: "youtube", clear: true });
	assert.deepEqual([written()?.platformOverrides, toneOf("youtube")], [{ facebook: { tone: "witty" } }, undefined]);
	const cards = [{ scope: "all" as const, aiCopy: { tone: "professional" } }];
	assert.deepEqual(cardsWithSavedWriting(cards, stock, stock, () => ({ scope: "all" })), cards, "a window that saved the stock settings has nothing to take over");
});

/** What the model is asked, and what comes back, for one press of a Regenerate button. */
async function press<T>(run: () => Promise<T>): Promise<{ asked: string; result: T }> {
	const prompts: string[] = [];
	const result = await runWithLlmComplete(
		async (prompt) => {
			prompts.push(prompt);
			if (/hashtags/.test(prompt)) return "coffee, morning, beans, grinder, roast";
			return "Your coffee is bitter because it was ground too early.";
		},
		8192,
		run,
	);
	return { asked: prompts.join("\n"), result };
}

const clip = { transcript: "Your coffee tastes bitter because it is ground too early.", durationSec: 12, clipTitle: "Bitter coffee" };

test("Regenerate writes in the pipeline's tone, brand and claim strength, with its required text", async () => {
	const from = { ...pipelineWriting(SETTINGS), ...clip };
	const { asked, result } = await press(() => regeneratePlatformMeta(from, "tiktok"));
	assert.match(asked, /Write in a witty tone/, "the platform's own");
	assert.match(asked, /Brand: Northwind Voice: Dry humour/);
	assert.match(asked, /claim strength 1 of 5/);
	assert.doesNotMatch(asked, /professional tone|casual tone/);
	assert.match(result?.meta.description ?? "", /Paid partnership/);
	assert.doesNotMatch(result?.meta.description ?? "", /Prices in euros/, "one account's text stays with it");
	assert.equal(result?.meta.tags.length, 2, "the platform's hashtag count, not the pipeline's");

	const one = await press(() => regenerateField(from, "facebook", "description"));
	assert.match(one.asked, /Write in a casual tone/);
	assert.match(one.result, /Paid partnership/);
});

test("a text that accounts on several platforms post is written with none of one platform's own settings", async () => {
	const settings = {
		...SETTINGS,
		publishingProfiles: [...SETTINGS.publishingProfiles, { id: "p", scope: "platform", platform: "pinterest", aiCopy: { language: "es" } }],
		requiredText: { rules: [...SETTINGS.requiredText.rules, { id: "r3", scopeMode: "platform", platform: "tiktok", field: "description", position: "append", text: "Shop on TikTok" }] },
	};
	const writing = pipelineWriting(settings);
	const { asked, result } = await press(() => regeneratePlatformMeta({ ...writingShared(writing, ["tiktok", "facebook"]), ...clip }, "tiktok"));
	assert.match(asked, /Write in a casual tone/);
	assert.match(asked, /Brand: Northwind Voice: Dry humour/);
	assert.match(result?.meta.description ?? "", /Paid partnership/);
	assert.doesNotMatch(result?.meta.description ?? "", /Shop on TikTok|Prices in euros/);
	assert.equal(result?.meta.tags.length, 5, "the pipeline's hashtag count");
	assert.doesNotMatch((await press(() => regenerateField({ ...writingShared(writing, ["pinterest", "facebook"]), ...clip }, "pinterest", "description"))).asked, /Spanish/);

	// Two accounts on one platform: it is that platform's text.
	const own = await press(() => regeneratePlatformMeta({ ...writingShared(writing, ["tiktok", "TikTok"]), ...clip }, "tiktok"));
	assert.match(own.asked, /Write in a witty tone/);
	assert.match(own.result?.meta.description ?? "", /Shop on TikTok/);
	assert.match((await press(() => regenerateField({ ...writingShared(writing, ["pinterest"]), ...clip }, "pinterest", "description"))).asked, /Spanish/);
	assert.deepEqual(writingShared({}, ["tiktok", "facebook"]), { aiSettings: {}, requiredTextRules: undefined });
});

test("Regenerate for one account alone takes that account's tone and required text", async () => {
	const from = { ...pipelineWriting(SETTINGS), ...clip };
	const all = await press(() => regeneratePlatformMeta(from, "tiktok", "acc-tt"));
	assert.match(all.asked, /Write in a bold tone/);
	assert.match(all.result?.meta.description ?? "", /Prices in euros/);
	const one = await press(() => regenerateField(from, "tiktok", "description", "acc-tt"));
	assert.match(one.asked, /Write in a bold tone/);
	assert.match(one.result, /Paid partnership[\s\S]*Prices in euros|Prices in euros[\s\S]*Paid partnership/);
});
