import assert from "node:assert/strict";
import test from "node:test";
import { toTagList } from "../lib/posting/copy";
import { hashtagStringToList } from "../lib/posting/required-text-rules";
import { hashtagsIn, splitHashtags, withoutLoops, wordCount } from "../lib/text/words";
import {
	aspectRatioIn,
	chooseCopyGrounding,
	contentTitle,
	fitTitle,
	isTitleSplit,
	keywordTags,
	normalizeTagList,
	sanitizeGeneratedTags,
	scrubRatioMentions,
	stripAspectRatio,
	titleLimitFor,
	toHashtag,
	transcriptSpanText,
	truncateAtSentence,
	truncateAtWord,
} from "../lib/social/copy-text";

test("ratio suffixes come off queue titles", () => {
	assert.equal(stripAspectRatio("disrupt an incredibly, you know, outdated and massive industry. · 9:16"), "disrupt an incredibly, you know, outdated and massive industry.");
	assert.equal(stripAspectRatio("row 1 · 16:9"), "row 1");
	assert.equal(stripAspectRatio("Agentic coding (9:16)"), "Agentic coding");
	assert.equal(stripAspectRatio("Agentic coding | 4:5"), "Agentic coding");
	assert.equal(stripAspectRatio("Agentic coding 9:16"), "Agentic coding");
	assert.equal(stripAspectRatio("1:1 coaching that works"), "1:1 coaching that works");
	assert.equal(aspectRatioIn("row 1 · 9:16"), "9:16");
	assert.equal(aspectRatioIn("no ratio here"), null);
});

test("a name the app gave a video says nothing about it", () => {
	for (const given of ["row 1 · 9:16", "Row 12", "row 3 · 16:9 (copy)", "Clip 2", "Clip 0s - 12s", "Untitled Clip", "Untitled", "9:16", "", null, undefined]) {
		assert.equal(contentTitle(given), "", String(given));
	}
	assert.equal(contentTitle("Downtown street conversation · 9:16"), "Downtown street conversation");
	assert.equal(contentTitle("Downtown street conversation · 9:16 (copy)"), "Downtown street conversation");
	assert.equal(contentTitle("Row 1 seats sold out"), "Row 1 seats sold out");
	assert.equal(contentTitle("Clip 2 of the interview"), "Clip 2 of the interview");
});

test("a row's number is not an idea to write from", () => {
	const summary = "Two strangers argue about the best coffee in town";
	assert.equal(chooseCopyGrounding({ ideaTitle: "row 1 · 9:16", ideaSummary: summary }).text, summary);
	assert.equal(chooseCopyGrounding({ ideaTitle: "Clip 0s - 12s", ideaSummary: "" }).basis, "none");
});

test("copy citing the ratio as a time is scrubbed", () => {
	assert.equal(scrubRatioMentions("Watch till 9:16 to see the build!", ["9:16"]), "Watch to see the build!");
	assert.equal(scrubRatioMentions("In this clip at 9:16, Lovable writes the app.", ["9:16"]), "In this clip, Lovable writes the app.");
	assert.equal(scrubRatioMentions("🚀 Disrupt an Outdated Industry | 9:16", ["9:16"]), "🚀 Disrupt an Outdated Industry");
	assert.equal(scrubRatioMentions("Disrupting Outdated Massive Industries 🚀 9:16"), "Disrupting Outdated Massive Industries 🚀");
	// Real times and other meanings survive.
	assert.equal(scrubRatioMentions("Starts at 4:30 sharp", ["9:16"]), "Starts at 4:30 sharp");
	assert.equal(scrubRatioMentions("Book a 1:1 call", ["9:16"]), "Book a 1:1 call");
	assert.equal(scrubRatioMentions("Line one at 9:16\nLine two", ["9:16"]), "Line one\nLine two");
});

test("truncation stops at a word and never inside a hashtag", () => {
	const title = "Legal docs explained in plain English for everyone who signs things #LegalTips #Contracts";
	const cut = truncateAtWord(title, 75);
	assert.ok(cut.length <= 75);
	assert.ok(!/#LegalTi$|#L$|#$/.test(cut), cut);
	assert.ok(!cut.includes("#LegalTi") || cut.includes("#LegalTips"), cut);
	assert.equal(truncateAtWord("short", 100), "short");
	assert.equal(truncateAtWord("abcdefghij klm", 12), "abcdefghij");
	assert.equal(truncateAtWord("hello world", 9, { ellipsis: true }), "hello…");
	assert.equal(truncateAtWord("Supercalifragilistic", 5), "");
});

test("a text in a script without spaces is cut between words, and never comes out empty", () => {
	assert.equal(truncateAtWord("今天我来介绍如何剪辑视频，首先导入素材，然后放到时间线上", 11), "今天我来介绍如何剪辑");
	assert.equal(truncateAtWord("今日は動画編集の方法を紹介します", 4), "今日は");
	assert.equal(truncateAtWord("วันนี้เราจะตัดต่อวิดีโอ", 8), "วันนี้");
	// A hashtag stays whole or goes, a web address is one word, and no bracket is left open.
	assert.equal(truncateAtWord("免费面包#食物银行#环保生活", 11), "免费面包#食物银行");
	assert.equal(truncateAtWord("詳しくはhttps://example.com/abc/defをご覧ください", 20), "詳しくは");
	assert.equal(truncateAtWord("彼は「今日は市場に行く」と言った", 3), "彼は");
	for (const text of [
		"今日は動画編集の方法を紹介します。まず素材を読み込んで、タイムラインに並べます。",
		"今天我来介绍如何剪辑视频，首先导入素材，然后放到时间线上。",
		"วันนี้ฉันจะแสดงวิธีตัดต่อวิดีโอบนไทม์ไลน์",
		"आज हम वीडियो एडिट करना सीखेंगे और उसे साझा करेंगे",
		"AI動画を3分で作る方法 👨‍👩‍👧 を紹介します",
	]) {
		for (let max = 8; max < text.length; max++) {
			const cut = truncateAtWord(text, max);
			assert.ok(cut && cut.length <= max && text.startsWith(cut), `${max}: ${cut}`);
			assert.ok(!/^[\p{M}\u200d]/u.test(text.slice(cut.length)), `${max}: ${cut} ends inside a letter`);
		}
	}
});

test("a post that is too long ends with a whole sentence or line", () => {
	const post = "Edit in your browser. ✂️\nCut clips on a timeline.\nVersion 3.5 adds captions! Try it today.";
	assert.equal(truncateAtSentence(post, 200), post);
	assert.equal(truncateAtSentence(post, 80), "Edit in your browser. ✂️\nCut clips on a timeline.\nVersion 3.5 adds captions!");
	// Neither the dot in "3.5" nor half a sentence ends a post.
	assert.equal(truncateAtSentence(post, 60), "Edit in your browser. ✂️\nCut clips on a timeline.");
	assert.equal(truncateAtSentence(post, 26), "Edit in your browser. ✂️");
	assert.equal(truncateAtSentence(post, 21), "Edit in your browser.");
	assert.equal(truncateAtSentence("今日はコーヒーを挽く。すぐに淹れる。香りがとてもよい朝だった", 20), "今日はコーヒーを挽く。すぐに淹れる。");
	assert.equal(truncateAtSentence("यह वीडियो छोटा है। इसे अभी देखें और बताएं", 24), "यह वीडियो छोटा है।");
	// One long sentence, or a short opener before it: a word is the better end.
	assert.equal(truncateAtSentence("Oh! Bitter coffee is coffee that was ground too early", 40), "Oh! Bitter coffee is coffee that was");
});

test("tags are real single-token hashtags", () => {
	assert.equal(toHashtag("massive industry"), "MassiveIndustry");
	assert.equal(toHashtag("#tech innovation"), "TechInnovation");
	assert.equal(toHashtag("#"), null);
	assert.deepEqual(normalizeTagList(["AI", "#ai", "future trends", ""]), ["AI", "FutureTrends"]);
});

test("a hashtag keeps the vowel signs of its script, and none of an emoji's marks", () => {
	assert.equal(toHashtag("हिन्दी"), "हिन्दी");
	assert.equal(toHashtag("वीडियो एडिटर"), "वीडियोएडिटर");
	assert.equal(toHashtag("動画編集"), "動画編集");
	assert.equal(toHashtag("❤️ video tips 1️⃣"), "VideoTips1");
	assert.deepEqual(toTagList("#हिन्दी, #co-op #हिन्दी"), ["हिन्दी", "coop"]);
	assert.deepEqual(hashtagStringToList("#हिन्दी #ไทยวันนี้"), ["हिन्दी", "ไทยวันนี้"]);
	assert.deepEqual(hashtagsIn("देखिए #हिन्दी, #वीडियो_1 और #VideoEditor!"), ["हिन्दी", "वीडियो_1", "VideoEditor"]);
	assert.equal(fitTitle("आज का वीडियो देखिए #हिन्दी #वीडियो", 20).text, "आज का वीडियो देखिए");
	assert.deepEqual(keywordTags("वीडियो एडिट करना सीखिए, वीडियो बनाइए", 1), ["वीडियो"]);
});

test("hashtags keep every letter, and stay apart, in any script", () => {
	// Hindi writes its vowels as marks on the letters: these came out as "शषरट".
	assert.equal(toHashtag("शेष रोटी"), "शेषरोटी");
	assert.equal(toHashtag("#पैसे_बचाओ"), "पैसे_बचाओ");
	assert.equal(toHashtag("cafe\u0301 culture"), "Cafe\u0301Culture", "an accent that is a character of its own");
	assert.equal(toHashtag("save money ❤️ 1️⃣"), "SaveMoney1", "an emoji leaves nothing behind");
	assert.deepEqual(splitHashtags("#रोटी #बचत"), ["रोटी", "बचत"]);
	// Japanese and Chinese lists, with their own commas or with none.
	assert.deepEqual(splitHashtags("#パンロスト、#学生支援 ＃節約"), ["パンロスト", "学生支援", "節約"]);
	assert.deepEqual(splitHashtags("免费面包，爱心食堂；#节约#公益"), ["免费面包", "爱心食堂", "节约", "公益"]);
	assert.deepEqual(splitHashtags("#ad, #co-op!  sponsored"), ["ad", "coop", "sponsored"]);
	assert.deepEqual(hashtagsIn("आज की बचत #रोटी, ＃パン！#a_1."), ["रोटी", "パン", "a_1"]);
	assert.deepEqual(keywordTags("रोटी बचाओ, रोटी बाँटो"), ["रोटी", "बचाओ", "बाँटो"]);
	// A title that is too long loses its hashtags first.
	const title = `${"रोटी ".repeat(18)}#बचत #रोटी`;
	assert.equal(fitTitle(title, 92).text, "रोटी ".repeat(18).trim());
	assert.equal(fitTitle(`${"面包".repeat(40)}！#食物银行 #环保生活`, 85).text, `${"面包".repeat(40)}！`);
});

test("the title split into words is not a tag list", () => {
	const title = "And people maybe don't know this about legal documents · 9:16";
	assert.ok(isTitleSplit(["And", "people", "maybe"], title));
	assert.ok(!isTitleSplit(["legal", "contracts", "law"], title));
	const ground = "Lovable is an agentic coding tool. Agentic coding means the tool writes code while you describe the app.";
	const cleaned = sanitizeGeneratedTags(["And", "people", "maybe", "know"], { title, ground });
	assert.ok(!cleaned.some((t) => ["and", "people", "maybe"].includes(t.toLowerCase())), cleaned.join(","));
	assert.ok(cleaned.includes("agentic") && cleaned.includes("coding"), cleaned.join(","));
	assert.deepEqual(sanitizeGeneratedTags(["And", "people", "maybe"], { title, ground: "you" }), []);
	assert.deepEqual(sanitizeGeneratedTags(["the", "Lovable", "AI coding"], {}), ["Lovable", "AICoding"]);
});

test("keyword fallback skips stopwords and the ratio", () => {
	assert.deepEqual(keywordTags("And people maybe · 9:16"), []);
	assert.deepEqual(keywordTags("Disrupt an outdated, massive industry. Disrupt it now."), ["disrupt", "outdated", "massive", "industry"]);
});

test("grounding prefers real clip speech, then the source span, then the idea", () => {
	const speech = "Lovable writes the whole app while you describe what you want it to do";
	assert.equal(chooseCopyGrounding({ clipTranscript: speech }).basis, "clip");
	const fromSource = chooseCopyGrounding({ clipTranscript: "you", sourceSpanTranscript: speech });
	assert.equal(fromSource.basis, "source");
	assert.equal(fromSource.text, speech);
	assert.equal(fromSource.lowConfidence, false);
	assert.equal(chooseCopyGrounding({ clipTranscript: speech, clipNoSpeech: true, sourceSpanTranscript: speech }).basis, "source");
	const fromIdea = chooseCopyGrounding({ clipTranscript: "Thank you.", ideaTitle: "Agentic coding with Lovable · 9:16", ideaSummary: "The host builds an app by talking" });
	assert.equal(fromIdea.basis, "idea");
	assert.equal(fromIdea.lowConfidence, true);
	assert.ok(!fromIdea.text.includes("9:16"));
	const none = chooseCopyGrounding({ clipTranscript: "you" });
	assert.equal(none.basis, "none");
	assert.equal(none.text, "");
	assert.ok(none.lowConfidence && none.note);
});

test("speech in a script without spaces is speech, a stock phrase in it is not", () => {
	for (const said of [
		"今日は動画編集の方法を紹介します。まず素材を読み込んで、タイムラインに並べます。",
		"今天我来介绍如何剪辑视频。首先导入素材，然后放到时间线上。",
		"วันนี้ฉันจะแสดงวิธีตัดต่อวิดีโอบนไทม์ไลน์",
	]) {
		assert.deepEqual([chooseCopyGrounding({ clipTranscript: said }).basis, chooseCopyGrounding({ clipTranscript: said }).lowConfidence], ["clip", false], said);
	}
	for (const stock of ["ご視聴ありがとうございました", "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目", "Thank you. Thank you. Thank you. Thank you. Thank you."]) {
		assert.equal(chooseCopyGrounding({ clipTranscript: stock }).basis, "none", stock);
	}
	// Whisper going round over a silent sound track, and what is left when it does so after real speech.
	for (const loop of ["अपने अपने अपने अपने अपने पने अपने पने", "我看你不太好".repeat(5) + "我会把你带来的".repeat(5), "No es una forma de hacer un video, ".repeat(5)]) {
		assert.equal(chooseCopyGrounding({ clipTranscript: loop }).basis, "none", loop);
	}
	assert.equal(withoutLoops("Grind the beans, then brew. You you you you you").trim(), "grind the beans then brew");
	assert.equal(withoutLoops("It's a very, very, very good 1000 co-op."), "its a very very very good 1000 coop");
	// What a person counts: "don't" and "co-op" are one word each.
	assert.deepEqual(["Don't stop, it's a co-op!", "動画編集を簡単に", "हिन्दी में वीडियो", "OK ❤️ — 動画"].map(wordCount), [5, 4, 3, 2]);
});

test("source span text comes from word timings", () => {
	const words = [
		{ text: "before", start: 1, end: 1.5 },
		{ text: "Lovable", start: 10, end: 10.4 },
		{ text: "builds", start: 10.5, end: 10.9 },
		{ text: "after", start: 30, end: 30.2 },
	];
	assert.equal(transcriptSpanText(words, 9, 20), "Lovable builds");
	assert.equal(transcriptSpanText(words, 20, 9), "");
});

test("a short clip with real words is still grounded in the clip", () => {
	assert.equal(chooseCopyGrounding({ clipTranscript: "Lovable builds it for you" }).basis, "clip");
	assert.equal(chooseCopyGrounding({ clipTranscript: "you you" }).basis, "none");
});

// Titles from QA queue item 2e8e5af5 (2026-11-09) and the TikTok complaint.
test("a long title ends at a complete sentence or clause, never mid-sentence", () => {
	const cases: Array<[string, number, string]> = [
		[
			"From Skimming to Strategic Alignment 🚀. Transform docs into AI-powered websites for instant team alignment and faster shipping",
			100,
			"From Skimming to Strategic Alignment 🚀.",
		],
		[
			"Turn Skimming into Strategic Alignment 🚀 Build Full AI Docs & Launch Websites in One Click. Perfect for teams that ship",
			100,
			"Turn Skimming into Strategic Alignment 🚀 Build Full AI Docs & Launch Websites in One Click.",
		],
		// Trailing hashtags go first; the emoji after the sentence stays.
		[
			"🚀 From skimming docs to full AI builds: Align your engineering team in 1 click! 💻✨ #Lovable #AI",
			90,
			"🚀 From skimming docs to full AI builds: Align your engineering team in 1 click! 💻✨",
		],
		// No sentence end inside the limit: the last clause break that fits.
		[
			"🚀 From Skimming to Ship: Build Full AI Tools in One Click & Align Your Engineering Team Instantly!",
			90,
			"🚀 From Skimming to Ship: Build Full AI Tools in One Click",
		],
	];
	for (const [title, max, want] of cases) {
		const fit = fitTitle(title, max);
		assert.equal(fit.text, want);
		assert.ok(fit.complete);
		assert.ok(fit.text.length <= max);
		assert.ok(!fit.text.endsWith("…"));
	}
	assert.deepEqual(fitTitle("Short title", 90), { text: "Short title", complete: true });
	// Japanese, Chinese and Hindi end a sentence with marks of their own, and no space.
	assert.deepEqual(fitTitle("朝の市場をゆっくり歩きました。焼きたてのパンの香りがして、つい三つも買ってしまいました", 30), { text: "朝の市場をゆっくり歩きました。", complete: true });
	assert.deepEqual(fitTitle("我们今天一早就去了海边的早市！刚出炉的面包香气扑鼻，一不小心就买了三个回家", 30), { text: "我们今天一早就去了海边的早市！", complete: true });
	assert.deepEqual(fitTitle("यह दुकान बहुत पुरानी है। यहाँ की चाय पीने लोग दूर से आते हैं", 40), { text: "यह दुकान बहुत पुरानी है।", complete: true });
	assert.deepEqual(fitTitle("朝の市場で見つけた小さな宝物：焼きたてのパンと淹れたてのコーヒー", 25), { text: "朝の市場で見つけた小さな宝物", complete: true });
});

test("with no sentence or clause break, the cut drops dangling connectors and says it is not complete", () => {
	const fit = fitTitle("Why every engineering team that skims documents ends up building the wrong features for the next quarter", 90);
	assert.ok(fit.text.length <= 90);
	assert.ok(!/\b(?:for|the|and|to|of)$/i.test(fit.text), fit.text);
	assert.equal(fit.complete, false);
});

test("title limits per platform: TikTok 90 (video posts carry no title), Google Business 58, YouTube/Pinterest 100", () => {
	assert.equal(titleLimitFor("tiktok"), 90);
	assert.equal(titleLimitFor("google_business"), 58);
	assert.equal(titleLimitFor("youtube"), 100);
	assert.equal(titleLimitFor("pinterest"), 100);
	assert.equal(titleLimitFor("instagram"), 100);
	assert.equal(titleLimitFor(undefined), 100);
});
