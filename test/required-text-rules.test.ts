import assert from "node:assert/strict";
import test from "node:test";
import {
	applyRulesToPlatformCopy,
	applyRulesToPost,
	applyRulesToSocialMeta,
	applyRulesToTags,
	applyRulesToTextField,
	countText,
	dropEchoTags,
	ensureTextOnce,
	readdedNote,
	type RequiredTextRule,
	ruleFieldFor,
	stripRuleEchoes,
} from "../lib/posting/required-text-rules";
import { pipelineRulesFromSettings } from "../lib/clip/copy-context";

// The live QA rule from pipeline da73a110 (2026-11-08).
const QA_RULE: RequiredTextRule = {
	id: "rule_1794190614906_0",
	mode: "merge",
	text: "QA retest rule 3 (written while tab open)",
	field: "description",
	platform: "all",
	position: "append",
	scopeMode: "platform",
};

test("a description rule never targets call_to_action", () => {
	assert.equal(ruleFieldFor("call_to_action"), null);
	assert.equal(ruleFieldFor("description"), "description");
	// youtube_description is never posted: it is not a rule field.
	assert.equal(ruleFieldFor("youtube_description"), null);
	assert.equal(ruleFieldFor("tags"), "hashtags");
});

test("QA rule lands once in description, not in CTA (YouTube)", () => {
	const { copy, readded } = applyRulesToPlatformCopy(
		{
			platform: "youtube",
			title: "Agentic coding with Lovable",
			description: "Build an app by describing it.",
			youtube_description: `Lovable builds the app while you describe it.\n${QA_RULE.text}`,
			call_to_action: `Follow for more\n${QA_RULE.text}`,
			tags: ["lovable"],
		},
		[QA_RULE],
	);
	assert.equal(countText(copy.description ?? "", QA_RULE.text), 1);
	// Only the posted description carries the rule; the review-only YouTube copy loses it.
	assert.equal(countText(copy.youtube_description ?? "", QA_RULE.text), 0);
	assert.equal(copy.youtube_description, "Lovable builds the app while you describe it.");
	assert.equal(countText(copy.call_to_action ?? "", QA_RULE.text), 0);
	assert.equal(copy.call_to_action, "Follow for more");
	assert.equal(countText(copy.title ?? "", QA_RULE.text), 0);
	assert.deepEqual(readded, [QA_RULE.text]);
});

test("ensureTextOnce is idempotent and case/whitespace-insensitive", () => {
	const once = ensureTextOnce("Hello", QA_RULE.text, "append");
	assert.equal(once, `Hello\n${QA_RULE.text}`);
	assert.equal(ensureTextOnce(once, QA_RULE.text, "append"), once);
	const shouty = `Hello\nqa   RETEST rule 3 (written while tab open)`;
	assert.equal(ensureTextOnce(shouty, QA_RULE.text, "append"), shouty);
	const twice = `${QA_RULE.text}\nHello\n${QA_RULE.text}`;
	assert.equal(countText(ensureTextOnce(twice, QA_RULE.text, "append"), QA_RULE.text), 1);
	assert.ok(ensureTextOnce(twice, QA_RULE.text, "append").endsWith(QA_RULE.text));
	assert.ok(ensureTextOnce(twice, QA_RULE.text, "prepend").startsWith(QA_RULE.text));
});

test("a required hashtag in Hindi is posted whole, and once", () => {
	const rule: RequiredTextRule = { ...QA_RULE, id: "hi", field: "hashtags", text: "#विज्ञापन" };
	const post = (caption: string, hashtags: string[]) =>
		applyRulesToPost({ caption, hashtags, title: "", platform: "instagram", rules: [rule] });
	// It was posted without its vowels, as "#वजञपन".
	assert.deepEqual(post("रोटी बचाओ", ["रोटी"]).hashtags, ["रोटी", "विज्ञापन"]);
	const inCaption = post("रोटी बचाओ #विज्ञापन", ["रोटी"]);
	assert.deepEqual([inCaption.hashtags, inCaption.readded], [["रोटी"], []]);
	// A vowel sign is part of the word: "रोट" is not said in "रोटी", nor "रोटी" in "रोटीवाला".
	assert.equal(countText("ताज़ी रोटी", "रोट"), 0);
	assert.equal(countText("रोटीवाला", "रोटी"), 0);
	assert.equal(countText("ताज़ी रोटी।", "रोटी"), 1);
});

test("#ad does not match inside #adventure", () => {
	assert.equal(countText("#adventure time", "#ad"), 0);
	assert.equal(ensureTextOnce("#adventure time", "#ad"), "#adventure time\n#ad");
});

test("applying the field rules twice changes nothing", () => {
	const once = applyRulesToTextField("Body", "description", "tiktok", [QA_RULE]);
	assert.equal(applyRulesToTextField(once, "description", "tiktok", [QA_RULE]), once);
});

test("platform and account scopes", () => {
	const yt: RequiredTextRule = { ...QA_RULE, id: "yt", platform: "youtube", text: "YT only" };
	const acct: RequiredTextRule = { ...QA_RULE, id: "a", scopeMode: "account", accountId: "acc1", text: "Acct only" };
	assert.equal(applyRulesToTextField("x", "description", "tiktok", [yt]), "x");
	assert.equal(applyRulesToTextField("x", "description", "youtube", [yt]), "x\nYT only");
	assert.equal(applyRulesToTextField("x", "description", "tiktok", [acct]), "x");
	assert.equal(applyRulesToTextField("x", "description", "tiktok", [acct], "acc1"), "x\nAcct only");
});

test("replace rule sets the field and leaves merge rules off it", () => {
	const replace: RequiredTextRule = { ...QA_RULE, id: "r", mode: "replace", text: "Exact caption" };
	const pipelineMerge: RequiredTextRule = { ...QA_RULE, id: "m", text: "Pipeline line" };
	assert.equal(applyRulesToTextField("AI text", "description", "tiktok", [replace, pipelineMerge]), "Exact caption");
});

test("hashtag rules add each tag once", () => {
	const tagRule: RequiredTextRule = { ...QA_RULE, id: "t", field: "hashtags", text: "#ad #Sponsored" };
	assert.deepEqual(applyRulesToTags(["coding", "AD"], "instagram", [tagRule]), ["coding", "ad", "Sponsored"]);
	assert.deepEqual(applyRulesToTags(["coding", "ad", "Sponsored"], "instagram", [tagRule]), ["coding", "ad", "Sponsored"]);
});

test("posted body carries the description rule exactly once", () => {
	const out = applyRulesToPost({
		caption: "TikTok caption without the rule",
		hashtags: ["coding"],
		title: "",
		platform: "tiktok",
		rules: [QA_RULE],
	});
	assert.equal(countText(`${out.caption}\n${out.hashtags.join(" ")}`, QA_RULE.text), 1);
	assert.deepEqual(out.readded, [QA_RULE.text]);
	const again = applyRulesToPost({ ...out, platform: "tiktok", rules: [QA_RULE] });
	assert.equal(again.caption, out.caption);
	assert.deepEqual(again.readded, []);
});

test("a hashtag-only description rule is not repeated in the tag line", () => {
	const rule: RequiredTextRule = { ...QA_RULE, id: "h", text: "#ad" };
	const out = applyRulesToPost({ caption: "Caption", hashtags: ["ad", "coding"], title: "", platform: "tiktok", rules: [rule] });
	const body = `${out.caption}\n\n${out.hashtags.map((t) => `#${t}`).join(" ")}`;
	assert.equal(countText(body, "#ad"), 1);
});

test("a hashtags rule already in the caption is not added to the tag line", () => {
	const rule: RequiredTextRule = { ...QA_RULE, id: "h2", field: "hashtags", text: "#ad" };
	const out = applyRulesToPost({ caption: "Caption #ad", hashtags: ["coding"], title: "", platform: "tiktok", rules: [rule] });
	const body = `${out.caption}\n\n${out.hashtags.map((t) => `#${t}`).join(" ")}`;
	assert.equal(countText(body, "#ad"), 1);
});

test("a reviewer save without the rule text gets it back, with a note", () => {
	const meta = {
		platforms: [{ platform: "tiktok", title: "t", description: "Reviewer caption", tags: [], call_to_action: "Follow" }],
		per_account: { acc1: { content: "Edited caption", hashtags: "#coding", settings: {} } },
	};
	const { meta: next, readded } = applyRulesToSocialMeta(meta, [QA_RULE], { acc1: "tiktok" });
	const platforms = next.platforms as Array<{ description: string }>;
	assert.equal(countText(platforms[0].description, QA_RULE.text), 1);
	const per = (next.per_account as Record<string, { content: string }>).acc1;
	assert.equal(countText(per.content, QA_RULE.text), 1);
	assert.equal(readded.length, 2);
	assert.match(readdedNote(readded), /added back/);
	const second = applyRulesToSocialMeta(next, [QA_RULE], { acc1: "tiktok" });
	assert.equal(second.readded.length, 0);
});

test("echo hashtags and phrases from the rule text are dropped", () => {
	const ground = "Lovable is an agentic coding tool that builds the app while you talk.";
	const value = "Agentic coding with Lovable. This QA retest shows it off. #QAretest #QAProcess #Lovable #Coding";
	const out = stripRuleEchoes(value, [QA_RULE.text], ground);
	assert.ok(!/QAretest|QAProcess/.test(out), out);
	assert.ok(!/QA retest/.test(out), out);
	assert.ok(/#Lovable/.test(out) && /#Coding/.test(out), out);
	assert.ok(out.startsWith("Agentic coding with Lovable."), out);
	assert.deepEqual(dropEchoTags(["QAretest", "Lovable", "QAProcess", "coding"], [QA_RULE.text], ground), ["Lovable", "coding"]);
});

test("a rule word the clip itself says is not an echo", () => {
	const rule = "Try Lovable free";
	assert.ok(/#Lovable/.test(stripRuleEchoes("Great tool #Lovable", [rule], "I use Lovable every day")));
});

test("stored rules saved for old campaign clips are dropped; the rest lose their sources key", () => {
	const rules = pipelineRulesFromSettings({
		requiredText: {
			rules: [
				{ ...QA_RULE, id: "own", sources: "own" },
				{ ...QA_RULE, id: "all", sources: "all" },
				{ ...QA_RULE, id: "plain" },
				{ ...QA_RULE, id: "camp", sources: { campaignIds: ["c1"] } },
				{ ...QA_RULE, id: "guideline", origin: "campaign" },
			],
		},
	});
	assert.deepEqual(rules.map((r) => r.id), ["own", "all", "plain"]);
	for (const rule of rules) assert.equal("sources" in rule, false);
});

test("a rule's own hashtag word does not knock out unrelated camel-case tags", () => {
	assert.deepEqual(dropEchoTags(["AdTech", "ad", "Coding"], ["#ad"], "a clip about marketing"), ["AdTech", "ad", "Coding"]);
});

test("title rules join with a space and survive the 100-char title cap", () => {
	const rule: RequiredTextRule = { ...QA_RULE, id: "t1", field: "title", text: "| Acme" };
	assert.equal(applyRulesToTextField("Agentic coding", "title", "youtube", [rule]), "Agentic coding | Acme");
	const long = "Agentic coding with Lovable explained step by step for people who have never written a single line of code";
	const out = applyRulesToTextField(long, "youtube_title", "youtube", [rule]);
	assert.ok(out.length <= 100, `${out.length}`);
	assert.ok(out.endsWith("| Acme"), out);
	assert.equal(applyRulesToTextField(out, "youtube_title", "youtube", [rule]), out);
});

test("a title shortened for a title rule ends at a clause, within the platform limit", () => {
	const rule: RequiredTextRule = { ...QA_RULE, id: "t2", field: "title", text: "| Acme" };
	const long = "🚀 From Skimming to Ship: Build Full AI Tools in One Click & Align Your Engineering Team Instantly!";
	const out = applyRulesToTextField(long, "title", "tiktok", [rule]);
	assert.equal(out, "🚀 From Skimming to Ship: Build Full AI Tools in One Click | Acme");
	assert.ok(out.length <= 90);
});
