/**
 * Post text in layers, General → platform → account.
 * A layer with its own text replaces the block above (owner, D1, 2026-12-01).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { adoptAiCopy, copyIsCurrent, readCopy, resolveCopy, setLayer, staleAgainstGeneral, toTagList, writeCopy, type PostCopy } from "../lib/posting/copy";
import { platformInfo, platformLimits } from "../lib/posting/platforms";
import { resolvePost } from "../lib/posting/resolve-post";

const base: PostCopy = {
	general: { title: "General title", caption: "General caption", hashtags: ["one", "two"] },
};

test("an account with no text of its own shows its platform's, else General's", () => {
	const copy: PostCopy = { ...base, platforms: { x: { caption: "Short for X", hashtags: ["x"] } } };
	assert.deepEqual(
		[resolveCopy(copy, "x", "a1").source, resolveCopy(copy, "x", "a1").caption],
		["platform", "Short for X"],
	);
	assert.deepEqual([resolveCopy(copy, "youtube", "a2").source, resolveCopy(copy, "youtube", "a2").caption], ["general", "General caption"]);
	assert.equal(resolveCopy(copy, "twitter", null).caption, "Short for X", "one spelling per platform");
});

test("a layer with its own text replaces the whole block above, hashtags included", () => {
	const copy: PostCopy = { ...base, accounts: { a1: { caption: "Only mine" } } };
	const r = resolveCopy(copy, "youtube", "a1");
	assert.equal(r.source, "account");
	assert.equal(r.caption, "Only mine");
	assert.deepEqual(r.hashtags, [], "General's hashtags do not leak into a customized account");
	assert.equal(r.title, "General title", "an empty title still falls through: only some platforms show one");
});

test("saving a hashtag keeps its letters in every script", () => {
	// Typed in the review card, or handed over as a list.
	assert.deepEqual(toTagList("#रोटी #बचत"), ["रोटी", "बचत"]);
	assert.deepEqual(toTagList(["शेष रोटी", "#रोटी", "रोटी"]), ["शेषरोटी", "रोटी"]);
	assert.deepEqual(toTagList("#パン、#学生"), ["パン", "学生"]);
	assert.deepEqual(toTagList(["#面包，#学生", "massive industry"]), ["面包", "学生", "massiveindustry"]);
	assert.deepEqual(toTagList(null), []);
});

test("settings merge platform then account; text stays a block", () => {
	const copy: PostCopy = {
		...base,
		platforms: { youtube: { settings: { privacy: "unlisted", madeForKids: false } } },
		accounts: { a1: { settings: { privacy: "public" } } },
	};
	const r = resolveCopy(copy, "youtube", "a1");
	assert.equal(r.source, "general", "settings alone are not text of its own");
	assert.deepEqual(r.settings, { privacy: "public", madeForKids: false });
});

test("Customize, edit, Reset", () => {
	let copy = setLayer(base, { layer: "platform", platform: "x" }, { caption: "For X", hashtags: ["#x", "x"] }, "2026-12-01T00:00:00Z");
	assert.deepEqual(copy.platforms?.x?.hashtags, ["x"]);
	assert.equal(resolveCopy(copy, "x").caption, "For X");
	copy = setLayer(copy, { layer: "general" }, { caption: "New general" }, "2026-12-02T00:00:00Z");
	assert.equal(resolveCopy(copy, "x").caption, "For X", "General's later edit does not reach a customized layer");
	assert.ok(staleAgainstGeneral(copy, copy.platforms?.x), "and the card can say General changed since");
	copy = setLayer(copy, { layer: "platform", platform: "x" }, null);
	assert.equal(copy.platforms, undefined);
	assert.equal(resolveCopy(copy, "x").caption, "New general");
});

test("old rows read as layers: first platform is General, the reviewer's account text wins over AI's", () => {
	const meta = {
		platforms: [
			{ platform: "youtube", title: "YT", youtube_title: "YT long", description: "Main", tags: ["a"] },
			{ platform: "x", title: "YT", description: "Main", tags: ["a"] },
			{ platform: "tiktok", description: "Tok", tags: ["t"] },
		],
		account_variants: { acc: { description: "AI for acc", tags: ["v"] } },
		per_account: { acc: { content: "Reviewer", hashtags: "#r" }, other: { settings: { privacy: "private" } } },
		platform_settings: { youtube: { privacy: "unlisted" } },
	};
	const copy = readCopy(meta, "Clip");
	assert.deepEqual(copy.general, { title: "YT", caption: "Main", hashtags: ["a"] });
	assert.equal(copy.platforms?.x, undefined, "same text as General: no layer");
	assert.equal(copy.platforms?.youtube?.title, "YT long");
	assert.equal(copy.platforms?.tiktok?.caption, "Tok");
	assert.equal(copy.accounts?.acc?.caption, "Reviewer");
	assert.equal(copy.accounts?.acc?.by, "person");
	assert.deepEqual(copy.accounts?.other, { settings: { privacy: "private" } });
	assert.deepEqual(copy.platforms?.youtube?.settings, { privacy: "unlisted" });
});

test("what is written posts the same as what the card resolves, and old readers still see sensible text", () => {
	const copy = setLayer(
		setLayer(base, { layer: "platform", platform: "x" }, { caption: "For X", hashtags: ["xpost"] }),
		{ layer: "account", accountId: "yt1" },
		{ title: "Mine", caption: "YT account", hashtags: [] },
	);
	const meta = writeCopy({ platforms: [{ platform: "youtube", description: "old", call_to_action: "Subscribe" }], account_variants: { z: {} } }, copy);
	assert.equal(meta.account_variants, undefined);
	const item = { source_video_url: "https://cdn.example.com/v.mp4", clip_title: "Clip", social_meta: meta };

	const x = resolvePost(item, "x", {}, undefined, "x1");
	assert.equal(x.text, "For X");
	assert.equal(x.caption, "For X\n\n#xpost");
	const yt = resolvePost(item, "youtube", {}, undefined, "yt1");
	assert.equal(yt.text, "YT account");
	assert.equal(yt.title, "Mine");
	const tok = resolvePost(item, "tiktok", {}, undefined, "t1");
	assert.equal(tok.caption, "General caption\n\n#one #two");
	assert.equal(tok.title, "General title");

	const platforms = meta.platforms as Array<Record<string, unknown>>;
	assert.equal(platforms[0].description, "General caption");
	assert.equal(platforms[0].call_to_action, "Subscribe", "fields the copy does not model are kept");
	assert.equal(platforms.find((p) => p.platform === "x")?.description, "For X");
	assert.equal((meta.per_account as Record<string, { content?: string }>).yt1.content, "YT account");
});

test("the platform list knows X, and never shows one platform as another", () => {
	assert.equal(platformInfo("x").captionMax, 280);
	assert.equal(platformInfo("twitter").label, "X");
	assert.equal(platformInfo("threads").label, "Threads");
	assert.equal(platformInfo("mastodon").label, "Mastodon");
	assert.equal(platformLimits("youtube", { titleMax: 90 }).titleMax, 90, "a publisher's limit narrows the platform's");
	assert.equal(platformLimits("x", { captionMax: 25000 }).captionMax, 280);
});

test("old-key writers win: a copy the old keys no longer match is rebuilt from them", async () => {
	const { copyIsCurrent } = await import("../lib/posting/copy");
	const copy = setLayer(base, { layer: "platform", platform: "x" }, { caption: "For X" });
	const meta = writeCopy({}, copy);
	assert.ok(copyIsCurrent(meta));
	assert.ok(copyIsCurrent(writeCopy(meta, copy)), "writing twice is stable");
	// AI copy regenerates platforms[] without knowing the layers.
	const regenerated = { ...meta, platforms: [{ platform: "youtube", description: "Fresh AI text", tags: ["fresh"] }] };
	assert.equal(copyIsCurrent(regenerated), false);
	assert.equal(readCopy(regenerated).general.caption, "Fresh AI text");
	const post = resolvePost({ source_video_url: "https://cdn.example.com/v.mp4", social_meta: regenerated }, "x", {}, undefined, "x1");
	assert.equal(post.text, "Fresh AI text");
	// Variants written after the layers also win.
	assert.equal(copyIsCurrent({ ...meta, account_variants: { a: { description: "v" } } }), false);
});

test("AI copy writes General plus the platforms that differ, and keeps a person's own text", async () => {
	let meta = writeCopy({}, setLayer(setLayer(base, { layer: "account", accountId: "mine" }, { caption: "Written by me" }), { layer: "account", accountId: "quiet" }, null));
	meta = writeCopy(meta, { ...readCopy(meta), accounts: { ...readCopy(meta).accounts, quiet: { settings: { privacy: "private" } } } });
	const generated = {
		platforms: [
			{ platform: "youtube", title: "AI title", description: "AI caption", tags: ["ai"], call_to_action: "Subscribe" },
			{ platform: "x", title: "AI title", description: "Short AI", tags: ["ai"] },
			{ platform: "tiktok", title: "AI title", description: "AI caption", tags: ["ai"] },
		],
		account_variants: { v1: { platform: "youtube", description: "AI for v1", tags: [] } },
		platform_settings: { youtube: { privacyStatus: "public", title: "AI title" } },
		generated_by: "ai",
	};
	const out = adoptAiCopy(meta, generated, { now: "2026-12-02T00:00:00Z" });
	const copy = readCopy(out);
	assert.ok(copyIsCurrent(out));
	assert.equal(copy.general.caption, "AI caption");
	assert.equal(copy.general.by, "ai");
	assert.equal(copy.platforms?.x?.caption, "Short AI");
	assert.equal(copy.platforms?.tiktok, undefined, "same text as General: no layer");
	assert.equal(copy.accounts?.mine?.caption, "Written by me", "a person's account text stays");
	assert.deepEqual(copy.accounts?.quiet?.settings, { privacy: "private" }, "settings stay");
	assert.equal(copy.accounts?.v1?.caption, "AI for v1");
	assert.equal(out.account_variants, undefined);
	assert.equal((out.platforms as Array<Record<string, unknown>>)[0].call_to_action, "Subscribe");
});

test("a platform whose caption failed shows General, and General is the first caption that was written", async () => {
	const generated = {
		platforms: [
			{ platform: "facebook", title: "", description: "", tags: [], call_to_action: "" },
			{ platform: "youtube", title: "T", youtube_title: "YouTube's own title", description: "", tags: ["left"], call_to_action: "" },
			{ platform: "tiktok", title: "AI title", description: "AI caption", tags: ["ai"], call_to_action: "Follow" },
			{ platform: "linkedin", title: "", description: "", tags: ["over"], call_to_action: "" },
		],
		account_variants: { v1: { platform: "tiktok", description: "", tags: ["alone"] } },
		platform_settings: { facebook: { type: "reel" }, linkedin: { visibility: "PUBLIC" } },
	};
	for (const before of [null, writeCopy({}, { general: { caption: "Written last week", by: "ai" } })]) {
		const out = adoptAiCopy(before, generated);
		assert.ok(copyIsCurrent(out));
		assert.equal(readCopy(out).general.caption, "AI caption");
		const text = (platform: string, id = "a1") => {
			const { title, caption, hashtags } = resolveCopy(readCopy(out), platform, id);
			return [title, caption, hashtags.join(" ")];
		};
		assert.deepEqual(text("facebook"), ["AI title", "AI caption", "ai"]);
		assert.deepEqual(text("linkedin"), ["AI title", "AI caption", "ai"], "tags alone do not stand in for a caption");
		assert.deepEqual(text("youtube"), ["YouTube's own title", "AI caption", "ai"]);
		assert.deepEqual(text("tiktok", "v1"), ["AI title", "AI caption", "ai"]);
		assert.equal(readCopy(out).platforms?.facebook?.settings?.type, "reel", "what the AI said about the platform stays");
		assert.equal((out.platforms as Array<Record<string, unknown>>)[0].call_to_action, "Follow");
	}
	// Nothing written at all: the text that was there stays, whichever platforms were asked for.
	const had = writeCopy({}, { general: { caption: "Written last week" }, platforms: { x: { caption: "Short" } } });
	const nothing = { platforms: [{ platform: "x", title: "T", description: "", tags: ["left"] }] };
	assert.equal(adoptAiCopy(had, nothing), had);
	assert.equal(resolveCopy(readCopy(adoptAiCopy(had, nothing, { onlyPlatforms: true })), "x").caption, "Short");
});

test("AI asked for some platforms only writes those layers and keeps General", async () => {
	const meta = writeCopy({ platforms: [{ platform: "youtube" }, { platform: "tiktok" }] }, base);
	const out = adoptAiCopy(meta, { platforms: [{ platform: "x", description: "Only X", tags: ["x"] }] }, { onlyPlatforms: true });
	const copy = readCopy(out);
	assert.equal(copy.general.caption, "General caption");
	assert.equal(copy.platforms?.x?.caption, "Only X");
	assert.equal(resolvePost({ source_video_url: "https://cdn.example.com/v.mp4", social_meta: out }, "tiktok", {}, undefined, "t").text, "General caption");
});

test("which platforms a run gave a caption to, under the names the app uses", async () => {
	const { captionedPlatforms, withAiCopy } = await import("../lib/posting/copy");
	const written = [
		{ platform: "tiktok", description: "Said", tags: [] },
		{ platform: "google", description: "Local" },
		{ platform: "youtube", title: "A title alone", description: "  ", tags: ["left"] },
	];
	assert.deepEqual(captionedPlatforms({ platforms: written }), ["tiktok", "google_business"]);
	assert.deepEqual(captionedPlatforms({}), []);
	// Asked for by another of its names, it is still the one platform that was written: General stays.
	const local = { platforms: [{ platform: "google_business", description: "Local", tags: [] }] };
	const meta = writeCopy({}, { ...base, platforms: { tiktok: { caption: "For TikTok" }, google_business: { caption: "Before" } } });
	const out = readCopy(withAiCopy(meta, local, { platforms: ["google"] }));
	assert.deepEqual([out.general.caption, out.platforms?.tiktok?.caption, out.platforms?.google_business?.caption], ["General caption", "For TikTok", "Local"]);
	const alone = readCopy(withAiCopy({ platforms: [{ platform: "google_business", description: "Before" }] }, local, { platforms: ["google"] }));
	assert.equal(alone.general.caption, "Local", "nothing but the asked platform is there: it is General");
});

test("old-key writers are settled into the layers, and a stale settings title never beats the layer's", async () => {
	const { settleCopy } = await import("../lib/posting/copy");
	const legacy = { platforms: [{ platform: "youtube", title: "Old", description: "Legacy", tags: ["l"] }], platform_settings: { youtube: { title: "Old" } } };
	const settled = settleCopy(legacy);
	assert.ok(copyIsCurrent(settled));
	assert.equal(settleCopy(settled), settled, "a current copy is left alone");
	const edited = writeCopy(settled, setLayer(readCopy(settled), { layer: "general" }, { title: "Reviewer title", caption: "Legacy", hashtags: ["l"] }));
	const post = resolvePost({ source_video_url: "https://cdn.example.com/v.mp4", social_meta: edited }, "youtube", (edited.platform_settings ?? {}) as Record<string, Record<string, unknown>>, undefined, "y");
	assert.equal(post.title, "Reviewer title");
	// A settings-only writer (old platform_settings key) is seen too.
	const touched = { ...edited, platform_settings: { ...(edited.platform_settings as object), tiktok: { privacyLevel: "SELF_ONLY" } } };
	assert.deepEqual(readCopy(touched).platforms?.tiktok?.settings, { privacyLevel: "SELF_ONLY" });
});

test("a save that changed the layers but sent the old keys back unchanged keeps the layers", async () => {
	const { preferChangedCopy, settleCopy } = await import("../lib/posting/copy");
	const stored = writeCopy({ post_kind: "text" }, base);
	// The writer edits copy only and passes the stored old keys through (live test, 2026-12-08).
	const layered: PostCopy = { ...base, general: { ...base.general, caption: "Edited" }, platforms: { x: { caption: "X only" } } };
	const sent = { ...stored, copy: layered };
	assert.equal(readCopy(settleCopy(sent)).general.caption, "General caption", "without the check the old keys win");
	const kept = settleCopy(preferChangedCopy(sent, stored));
	assert.ok(copyIsCurrent(kept));
	assert.equal(resolveCopy(readCopy(kept), "x", "a1").caption, "X only");
	assert.equal(resolveCopy(readCopy(kept), "youtube", "a2").caption, "Edited");
	// An old-key writer that sent copy back unchanged still has its old keys win.
	const oldKeyEdit = { ...stored, platforms: [{ platform: "all", title: "General title", description: "Old-key edit", tags: [] }] };
	assert.equal(readCopy(settleCopy(preferChangedCopy(oldKeyEdit, stored))).general.caption, "Old-key edit");
	// A row with no copy yet: a writer adding layers keeps them.
	const legacyRow = { platforms: [{ platform: "all", title: "T", description: "Legacy", tags: [] }] };
	assert.equal(readCopy(settleCopy(preferChangedCopy({ ...legacyRow, copy: layered }, legacyRow))).general.caption, "Edited");
});

test("a video nobody wrote copy for never posts as the row it was made from", async () => {
	const item = (clip_title: string, social_meta: Record<string, unknown> = {}) => ({ source_video_url: "https://cdn.example.com/v.mp4", clip_title, social_meta });
	const posted = (it: ReturnType<typeof item>, platform = "youtube") => {
		const { caption, title } = resolvePost(it, platform, {}, undefined, "a1");
		return { caption, title };
	};
	assert.deepEqual(posted(item("row 1 · 9:16")), { caption: "", title: "New post" });
	assert.deepEqual(posted(item("row 1 · 9:16", { platforms: [{ platform: "youtube", description: "Corner coffee wins." }] })), { caption: "Corner coffee wins.", title: "Corner coffee wins." });
	assert.deepEqual(posted(item("Street talk · 9:16")), { caption: "Street talk", title: "Street talk" });
	assert.equal(readCopy({}, "row 1 · 9:16").general.title, undefined, "the title box is empty, not filled in with the row");
	assert.equal(readCopy({}, "Street talk · 9:16").general.title, "Street talk");

	// Copy written for one platform goes to General too when the video had no text but its row's name.
	const written = adoptAiCopy({}, { platforms: [{ platform: "tiktok", title: "Coffee argument", description: "Corner coffee wins." }] }, { onlyPlatforms: true, clipTitle: "row 1 · 9:16" });
	assert.equal((written.copy as PostCopy).general.caption, "Corner coffee wins.");
});

test("a person's platform text stays over new AI copy after the row was read back from the database", () => {
	// Postgres keeps a jsonb object's keys by length, then by letter.
	const stored = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(stored);
		if (!value || typeof value !== "object") return value;
		const keys = Object.keys(value).sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
		return Object.fromEntries(keys.map((k) => [k, stored((value as Record<string, unknown>)[k])]));
	};
	const ids = ["youtube", "instagram", "x", "tiktok"];
	const answer = (word: string) => ({ platforms: ["all", ...ids].map((platform) => ({ platform, title: `${word} ${platform}`, description: `${word} for ${platform}`, tags: [] })) });
	const first = adoptAiCopy({}, answer("First"));
	const row = stored(writeCopy(first, setLayer(readCopy(first), { layer: "platform", platform: "youtube" }, { caption: "Written by me", by: "person" }))) as Record<string, unknown>;
	assert.ok(copyIsCurrent(row));
	const again = readCopy(adoptAiCopy(row, answer("Second")));
	assert.equal(again.platforms?.youtube?.caption, "Written by me");
	assert.equal(again.platforms?.x?.caption, "Second for x");
	// An older tool that changes a text through the old keys is still noticed.
	const entries = (row.platforms as Array<Record<string, unknown>>).map((e) => (e.platform === "x" ? { ...e, description: "Other" } : e));
	assert.equal(copyIsCurrent({ ...row, platforms: entries }), false);
});
