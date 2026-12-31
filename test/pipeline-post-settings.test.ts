/**
 * Which settings a post goes out with (privacy, post type, who may comment): the order written in
 * lib/posting/copy.ts, from the pipeline's Publish cards to what a person or an AI app chose on the
 * post. That they reach the posting service: test/posting-queue.test.ts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { highLevelPublisher } from "../integrations/highlevel";
import { toHighLevelPayload } from "../integrations/highlevel/map";
import { uploadPostPublisher } from "../integrations/upload-post";
import { toUploadPostFields } from "../integrations/upload-post/map";
import { fetchReviewPipelineSettings } from "../lib/clip/review-actions";
import type { ToolDef } from "../lib/mcp/types";
import { pipelineTools } from "../lib/mcp/tools/pipelines";
import { queueTools } from "../lib/mcp/tools/queue";
import {
	FILLED_IN_SETTINGS,
	type PostCopy,
	readCopy,
	resolveCopy,
	resolveSettings,
	setPlatformSettings,
	settingsToPost,
	settleCopy,
	suggestPlatformSettings,
	withAiCopy,
	writeCopy,
} from "../lib/posting/copy";
import { accountPublishSettings, type PublishSettings } from "../lib/posting/pipeline-settings";
import { allPlatforms, platformInfo, privacyProblem } from "../lib/posting/platforms";
import { type PostSourceItem, resolvePost } from "../lib/posting/resolve-post";
import { publisherTrialReels, withSupportedTrialReel } from "../lib/posting/trial-reels";
import { buildPlatformSettingsFromMeta, type PlatformMeta } from "../lib/social/meta-llm";
import { fakeTables } from "./helpers/fake-tables";

type Settings = Record<string, unknown>;

const accountCard = (accountId: string, settings: Settings, platform = "youtube") => ({ id: accountId, scope: "account", accountId, platform, post: true, settings });
const platformCard = (settings: Settings, platform = "youtube") => ({ id: `all-${platform}`, scope: "platform", platform, post: false, settings });
const pipeline = (...publishingProfiles: unknown[]): PublishSettings => ({ publishingProfiles });

/** What AI copy leaves on a clip: its text, and settings nobody asked for. */
const written = (texts: Array<Omit<PlatformMeta, "call_to_action">> = [{ platform: "youtube", title: "A title", description: "Hello.", tags: ["one"] }]) => {
	const platforms = texts.map((text) => ({ ...text, call_to_action: "" }));
	return { platforms, platform_settings: buildPlatformSettingsFromMeta(platforms) };
};
/** One account's post as it goes out. */
const posted = (social_meta: Settings, publishSettings: PublishSettings | null, accountId = "yt1", platform = "youtube", url = "https://cdn.example.com/a.mp4") =>
	resolvePost(
		{ source_video_url: url, clip_title: "A clip", social_meta } as PostSourceItem,
		platform,
		(social_meta.platform_settings ?? {}) as Record<string, Settings>,
		(social_meta.per_account as Record<string, { settings?: Settings }> | undefined)?.[accountId],
		accountId,
		{ publishSettings },
	);
/** The settings it goes out with. */
const posts = (...args: Parameters<typeof posted>) => posted(...args).options;

test("the pipeline's settings go before what AI copy fills in, the account's before its platform's", () => {
	const both = pipeline(platformCard({ privacyLevel: "unlisted", categoryId: 22 }), accountCard("yt1", { privacyLevel: "private" }));
	assert.deepEqual([posts(written(), both).privacyLevel, posts(written(), both).categoryId], ["private", 22]);
	assert.equal(posts(written(), both, "yt2").privacyLevel, "unlisted", "an account without a card of its own follows the platform's");
	assert.equal(posts(written(), pipeline()).privacyLevel, "public", "with nothing set the post is public, as before");
	assert.equal(posts(written(), null).privacyLevel, "public");
	assert.equal(posts(settleCopy(written()), both).privacyLevel, "private", "the same once the text is stored in layers");
	assert.equal(posts(written([{ platform: "facebook", title: "", description: "Hello.", tags: [] }]), pipeline(platformCard({ type: "story" }, "facebook")), "fb", "facebook").type, "story");
});

test("a field a card leaves empty says nothing, and its title is not a setting", () => {
	const card = accountCard("yt1", { privacyLevel: "", categoryId: null, title: "Same title for every video", defaultLanguage: "en" });
	assert.deepEqual(accountPublishSettings(pipeline(card), "youtube", "yt1"), { defaultLanguage: "en" });
	assert.equal(posts(written(), pipeline(platformCard({ privacyLevel: "unlisted" }), card)).privacyLevel, "unlisted", "an empty field does not hide the platform's");
});

test("a pipeline saved before its cards were kept still has its two lists read", () => {
	const old: PublishSettings = {
		platformPublishingDefaults: { youtube: { privacyLevel: "unlisted" } },
		defaultPublishingProfiles: [{ accountId: "yt1", platform: "youtube", settings: { privacyLevel: "private" } }],
	};
	assert.deepEqual([posts(written(), old).privacyLevel, posts(written(), old, "yt2").privacyLevel], ["private", "unlisted"]);
	assert.equal(posts(written(), { ...old, publishingProfiles: [] }).privacyLevel, "public", "with cards, the lists made from them are not read a second time");
	assert.deepEqual(accountPublishSettings({ publishingProfiles: "broken", defaultPublishingProfiles: [null, 3] }, "youtube", "yt1"), {});
});

test("what someone chose on this post goes before the pipeline, for the platform and for one account", () => {
	const setToPrivate = pipeline(accountCard("yt1", { privacyLevel: "private" }));
	const chosen = setPlatformSettings(readCopy(written()), "youtube", { privacyLevel: "unlisted" }, []);
	const stored = writeCopy(written(), chosen);
	assert.equal(posts(stored, setToPrivate).privacyLevel, "unlisted");
	// Public again, by hand: the same value AI copy fills in, and still a choice.
	const open = writeCopy(written(), setPlatformSettings(readCopy(written()), "youtube", { privacyLevel: "public" }, []));
	assert.equal(posts(open, setToPrivate).privacyLevel, "public");
	assert.equal(posts(written(), setToPrivate).privacyLevel, "private", "where nobody chose, the pipeline holds");

	const forOne: PostCopy = { ...readCopy(written()), accounts: { yt1: { settings: { privacyLevel: "unlisted" } } } };
	const kept = writeCopy(written(), forOne);
	assert.deepEqual([posts(kept, setToPrivate).privacyLevel, posts(kept, setToPrivate, "yt2").privacyLevel], ["unlisted", "public"]);
});

test("the last choice for a platform holds for all its accounts, and leaves their other settings alone", () => {
	const copy: PostCopy = {
		general: { caption: "Hello." },
		platforms: { youtube: { settings: { privacyStatus: "public", categoryId: 22 } } },
		accounts: { yt1: { settings: { privacyLevel: "private", categoryId: 1 } }, yt2: { settings: { privacyStatus: "private" } }, tt: { settings: { privacyLevel: "SELF_ONLY" } } },
	};
	const next = setPlatformSettings(copy, "youtube", { privacyLevel: "unlisted" }, ["yt1", "yt2"]);
	const of = (id: string, platform = "youtube") => resolveCopy(next, platform, id).settings;
	assert.deepEqual(of("yt1"), { privacyLevel: "unlisted", categoryId: 1 });
	assert.deepEqual(of("yt2"), { privacyLevel: "unlisted", categoryId: 22 });
	assert.deepEqual(of("tt", "tiktok"), { privacyLevel: "SELF_ONLY" }, "another platform's account keeps its own");
	assert.equal(copy.accounts?.yt1.settings?.privacyLevel, "private", "the copy handed in is not changed");
});

test("privacy has one name and the platform's own spelling, wherever it was written", () => {
	for (const said of [{ privacyStatus: "private" }, { privacyLevel: "PRIVATE" }, { privacyLevel: " Private ", privacyStatus: "public" }]) {
		assert.deepEqual(resolveSettings("youtube", { settings: said }), { privacyLevel: "private" }, JSON.stringify(said));
		assert.equal(posts(written(), pipeline(accountCard("yt1", said))).privacyLevel, "private");
	}
	assert.equal(posts(written([{ platform: "tiktok", title: "", description: "Hello.", tags: [] }]), pipeline(platformCard({ privacyLevel: "self_only" }, "tiktok")), "tt", "tiktok").privacyLevel, "SELF_ONLY");
});

test("everything written with AI copy unasked counts as filled in, so no pipeline setting is hidden by it", () => {
	const filled = buildPlatformSettingsFromMeta([]) as Record<string, Settings>;
	for (const [platform, settings] of Object.entries(filled)) {
		for (const [key, value] of Object.entries(settings)) {
			if (key === "title") continue;
			assert.equal(FILLED_IN_SETTINGS[platform]?.[key], value, `${platform}.${key} is written unasked and must be listed in FILLED_IN_SETTINGS`);
		}
	}
	// A row stored before the mark was kept: its filled-in values give way, any other is taken for a choice.
	const old = { copy: { general: { caption: "Hello." }, platforms: { youtube: { settings: { privacyStatus: "public", categoryId: 22 } } } } };
	const stored = writeCopy({}, old.copy as PostCopy);
	const options = posts(stored, pipeline(accountCard("yt1", { privacyLevel: "private", categoryId: 1 })));
	assert.deepEqual([options.privacyLevel, options.categoryId], ["private", 22]);
});

test("text written again keeps what someone chose, and takes over nothing the pipeline says", () => {
	const setToPrivate = pipeline(accountCard("yt1", { privacyLevel: "private", categoryId: 1 }));
	const chosen = writeCopy(written(), setPlatformSettings(readCopy(written()), "youtube", { privacyLevel: "unlisted" }, []));
	const fresh = { platforms: [{ platform: "youtube", title: "New", description: "Written again.", tags: [], suggested_category_id: 27 }] };
	const next = withAiCopy(chosen, { ...fresh, platform_settings: buildPlatformSettingsFromMeta(fresh.platforms as never) });
	assert.deepEqual([posts(next, setToPrivate).privacyLevel, posts(next, setToPrivate).categoryId], ["unlisted", 1]);
	assert.equal(resolveCopy(readCopy(next), "youtube", "yt1").caption, "Written again.");
	assert.equal(posts(next, null).categoryId, 27, "without a word from the pipeline, the AI's suggestion holds");

	// A page from before this change writes the old keys over the row, and the choice survives that too.
	const older = settleCopy({ ...next, ...written([{ platform: "youtube", title: "Third", description: "By an older page.", tags: [] }]) });
	assert.equal(posts(older, setToPrivate).privacyLevel, "unlisted");
	assert.equal(resolveCopy(readCopy(older), "youtube", "yt1").caption, "By an older page.");

	const suggested = suggestPlatformSettings(readCopy(next), "youtube", { privacyStatus: "public", privacyLevel: "public", title: "x", categoryId: 28 });
	const settled = resolveSettings("youtube", suggested.platforms?.youtube, null, { categoryId: 1 });
	assert.deepEqual([settled.privacyLevel, settled.categoryId], ["unlisted", 1]);
});

test("a privacy a platform does not have is named, with the ones it has", () => {
	assert.equal(privacyProblem("youtube", { privacyLevel: "Private" }), null);
	assert.equal(privacyProblem("youtube", { privacyStatus: "unlisted", categoryId: 1 }), null);
	assert.equal(privacyProblem("facebook", { type: "reel" }), null);
	assert.match(privacyProblem("youtube", { privacyLevel: "friends" }) ?? "", /public.*unlisted.*private/s);
	for (const key of ["privacy", "visibility", "privacy_level", "privacy_status"]) {
		assert.match(privacyProblem("youtube", { [key]: "private" }) ?? "", /privacyLevel/, key);
	}
	assert.match(privacyProblem("tiktok", { privacyLevel: "private" }) ?? "", /SELF_ONLY/);
	for (const p of allPlatforms()) for (const level of platformInfo(p.id).privacyLevels ?? []) assert.equal(privacyProblem(p.id, { privacyLevel: level }), null);
});

// ─── The AI app's tools ──────────────────────────────────────────────────────

const tool = (tools: ToolDef[], name: string) => {
	const found = tools.find((t) => t.name === name)?.handler;
	assert.ok(found, name);
	return found;
};

function queueRow(social_meta: Settings, publishSettings: PublishSettings = pipeline()) {
	const db = fakeTables({
		pipeline_queue: [{ id: "q1", user_id: "u1", pipeline_id: "p1", status: "reviewing", clip_title: "A clip", source_video_url: "https://cdn.example.com/a.mp4", social_meta }],
		pipeline_configs: [{ id: "p1", user_id: "u1", generation_settings: publishSettings }],
		user_social_connections: [
			{ id: "yt1", user_id: "u1", platform: "youtube" },
			{ id: "tt", user_id: "u1", platform: "tiktok" },
		],
	});
	const ctx = { supabase: db.client, userId: "u1" } as never;
	return { ctx, db, meta: () => db.tables.pipeline_queue[0].social_meta as Settings };
}

test("queue_set_platform_settings: the last change is what is posted, an account's earlier one included", async () => {
	const before = writeCopy(written(), { ...readCopy(written()), accounts: { yt1: { settings: { privacyLevel: "public" } }, tt: { settings: { privacyLevel: "SELF_ONLY" } } } });
	const row = queueRow(before, pipeline(accountCard("yt1", { privacyLevel: "unlisted" })));
	const set = tool(queueTools, "queue_set_platform_settings");
	await set({ id: "q1", platform: "youtube", settings: { privacyLevel: "private" } }, row.ctx);
	const settings = pipeline(accountCard("yt1", { privacyLevel: "unlisted" }));
	assert.equal(posts(row.meta(), settings).privacyLevel, "private");
	assert.equal(posts(row.meta(), settings, "tt", "tiktok").privacyLevel, "SELF_ONLY");
	assert.equal(resolveCopy(readCopy(row.meta()), "youtube", "yt1").caption, "Hello.", "the text stays General's");
});

test("queue_set_platform_settings: a title given there is posted, and a privacy YouTube does not have is refused", async () => {
	const row = queueRow(written([
		{ platform: "youtube", title: "The AI's title", description: "Hello.", tags: ["one"] },
		{ platform: "tiktok", title: "", description: "Hello.", tags: ["one"] },
	]));
	const set = tool(queueTools, "queue_set_platform_settings");
	await set({ id: "q1", platform: "youtube", settings: { title: "My own title" } }, row.ctx);
	const post = resolvePost({ source_video_url: "https://cdn.example.com/a.mp4", social_meta: row.meta() }, "youtube", {}, undefined, "yt1");
	assert.deepEqual([post.title, post.caption], ["My own title", "Hello.\n\n#one"]);

	const before = JSON.stringify(row.meta());
	await assert.rejects(async () => set({ id: "q1", platform: "youtube", settings: { privacyLevel: "friends" } }, row.ctx), /unlisted/);
	await assert.rejects(async () => set({ id: "q1", platform: "youtube", settings: { privacy: "private" } }, row.ctx), /privacyLevel/);
	assert.equal(JSON.stringify(row.meta()), before, "a refused call changes nothing");
});

test("pipeline_set_publishing_profiles refuses a privacy the platform does not have, by the card's place", async () => {
	const { ctx } = queueRow(written());
	const set = tool(pipelineTools, "pipeline_set_publishing_profiles");
	const profiles = [accountCard("yt1", { privacyLevel: "private" }), accountCard("tt", { privacyLevel: "private" }, "tiktok")];
	await assert.rejects(async () => set({ id: "p1", pipelineId: "p1", profiles }, ctx), /profiles\[1\].*SELF_ONLY/s);
});

// ─── The review card ─────────────────────────────────────────────────────────

test("the review card shows the settings of the clip's own pipeline, never another one's", async () => {
	const mine = pipeline(accountCard("yt1", { privacyLevel: "private" }));
	const configs = [
		{ id: "other", generation_settings: pipeline(accountCard("yt1", { privacyLevel: "unlisted" })) },
		{ id: "p1", generation_settings: { ...mine, defaultPublishingProfiles: [{ accountId: "yt1", platform: "youtube" }], requiredText: { rules: [{ id: "r" }] } } },
	];
	const real = globalThis.fetch;
	let answer = () => Response.json({ configs });
	let asked = 0;
	globalThis.fetch = (async () => (asked++, answer())) as typeof fetch;
	try {
		const found = await fetchReviewPipelineSettings("p1");
		assert.equal(accountPublishSettings(found.publishSettings, "youtube", "yt1").privacyLevel, "private");
		assert.deepEqual([found.profiles.length, found.requiredTextRules.length], [1, 1]);
		for (const id of ["gone", null, undefined]) {
			const none = await fetchReviewPipelineSettings(id);
			assert.deepEqual([none.publishSettings, none.profiles, none.requiredTextRules], [null, [], []], String(id));
		}
		assert.equal(asked, 2, "a post without a pipeline asks for none");
		answer = () => new Response("no", { status: 500 });
		assert.equal((await fetchReviewPipelineSettings("p1")).publishSettings, null);
	} finally {
		globalThis.fetch = real;
	}
});

test("where nobody chose, the post says what the review card shows, in so many words", () => {
	for (const { id } of allPlatforms()) assert.deepEqual(posts({}, null, "a1", id), settingsToPost(id, {}), id);
	const sent = (platform: string, publishSettings: PublishSettings | null = null) => toHighLevelPayload(posted({}, publishSettings, "a1", platform), "loc", null);
	assert.deepEqual(sent("facebook").facebookPostDetails, { type: "post" });
	assert.deepEqual(sent("instagram").instagramPostDetails, { type: "post" });
	assert.deepEqual(sent("tiktok").tiktokPostDetails, { privacyLevel: "PUBLIC_TO_EVERYONE", enableComment: true, enableDuet: true, enableStitch: true });
	assert.equal(sent("tiktok", pipeline(accountCard("a1", { enableComment: false }, "tiktok"))).tiktokPostDetails?.enableComment, false, "a no stays a no");
	assert.deepEqual(sent("instagram", pipeline(accountCard("a1", { type: "reel" }, "instagram"))).instagramPostDetails, { type: "reel", showOnFeed: true });
	assert.equal(posts({}, pipeline(accountCard("a1", { type: "" }, "facebook")), "a1", "facebook").type, "post", "an empty answer is no answer");
});

test("a picture or a text goes out as a feed post where the video would be a reel", () => {
	for (const platform of ["facebook", "instagram"]) {
		const reel = pipeline(accountCard("a1", { type: "reel" }, platform));
		const ai = written([{ platform: platform as "facebook", title: "", description: "Hello.", tags: [] }]);
		for (const [meta, settings] of [[{}, reel], [ai, null]] as const) {
			assert.equal(posts(meta, settings, "a1", platform).type, "reel", "a video");
			assert.equal(posts(meta, settings, "a1", platform, "https://cdn.example.com/a.png").type, "post", "a picture");
			assert.equal(posts({ ...meta, post_kind: "text" }, settings, "a1", platform, "").type, "post", "a text");
		}
		assert.equal(posts({}, pipeline(accountCard("a1", { type: "story" }, platform)), "a1", platform, "https://cdn.example.com/a.png").type, "story");
	}
});

test("a TikTok video only its owner sees carries no disclosure, and has it again when it is public", () => {
	const paid = { videoDisclosure: true, promoteYourBrand: true };
	const sent = (privacyLevel: string) =>
		toHighLevelPayload(posted({}, pipeline(accountCard("a1", { ...paid, privacyLevel }, "tiktok")), "a1", "tiktok"), "loc", null).tiktokPostDetails;
	assert.equal(sent("SELF_ONLY")?.videoDisclosure, undefined);
	assert.deepEqual([sent("PUBLIC_TO_EVERYONE")?.videoDisclosure, sent("PUBLIC_TO_EVERYONE")?.promoteYourBrand], [true, true]);
});

// ─── Trial reels ─────────────────────────────────────────────────────────────

const onInstagram = (settings: Settings) => pipeline(accountCard("a1", settings, "instagram"));
const uploadPostSends = (settings: PublishSettings | null, url?: string, meta: Settings = {}) => {
	const out = toUploadPostFields(posted(meta, settings, "a1", "instagram", url), "brand", null);
	assert.ok("fields" in out);
	return Object.fromEntries(out.fields);
};

test("a pipeline's trial reel switch reaches both services in their own words", () => {
	const auto = onInstagram({ type: "reel", showOnFeed: true, trialReel: true });
	const manual = onInstagram({ type: "reel", trialReel: true, trialReelShare: "manual" });
	const highLevel = (settings: PublishSettings) => toHighLevelPayload(posted({}, settings, "a1", "instagram"), "loc", null).instagramPostDetails;
	assert.deepEqual(highLevel(auto), { type: "reel", trialReel: { enabled: true, graduationStrategy: "SS_PERFORMANCE" } });
	assert.deepEqual(highLevel(manual), { type: "reel", trialReel: { enabled: true, graduationStrategy: "MANUAL" } });
	assert.equal(uploadPostSends(auto).share_mode, "TRIAL_REELS_SHARE_TO_FOLLOWERS_IF_LIKED");
	assert.equal(uploadPostSends(manual).share_mode, "TRIAL_REELS_DONT_SHARE_TO_FOLLOWERS");
	assert.equal(uploadPostSends(auto).media_type, "REELS");

	const ai = written([{ platform: "instagram", title: "", description: "Hello.", tags: [] }]);
	assert.equal(posts(ai, auto, "a1", "instagram").trialReel, true, "AI copy does not switch it off");
	const fromPlatform = pipeline(platformCard({ type: "reel", trialReel: true }, "instagram"), accountCard("a1", { type: "reel" }, "instagram"));
	assert.equal(posts({}, fromPlatform, "a1", "instagram").trialReel, true, "the platform's card holds for an account that says nothing");
	const off = pipeline(platformCard({ type: "reel", trialReel: true }, "instagram"), accountCard("a1", { type: "reel", trialReel: false }, "instagram"));
	assert.equal(posts({}, off, "a1", "instagram").trialReel, undefined, "an account's own no wins");
});

test("only a reel is a trial reel: everything else goes out as before", () => {
	for (const settings of [{ type: "reel" }, { type: "reel", trialReel: false }, { type: "post", trialReel: true }, { type: "story", trialReel: true, trialReelShare: "manual" }]) {
		const sent = toHighLevelPayload(posted({}, onInstagram(settings), "a1", "instagram"), "loc", null).instagramPostDetails;
		assert.equal(sent?.trialReel, undefined, JSON.stringify(settings));
		assert.equal(uploadPostSends(onInstagram(settings)).share_mode, undefined, JSON.stringify(settings));
	}
	const picture = posts({}, onInstagram({ type: "reel", trialReel: true }), "a1", "instagram", "https://cdn.example.com/a.png");
	assert.deepEqual([picture.type, picture.trialReel], ["post", undefined]);
	const clip = writeCopy({}, setPlatformSettings(readCopy({}), "instagram", { trialReel: false }, []));
	assert.equal(posts(clip, onInstagram({ type: "reel", trialReel: true }), "a1", "instagram").trialReel, undefined, "a clip can be taken out of it in review");
});

test("a service that cannot post trial reels posts an ordinary reel", () => {
	assert.ok(publisherTrialReels(highLevelPublisher, "instagram") && publisherTrialReels(uploadPostPublisher, "instagram"));
	assert.equal(publisherTrialReels(highLevelPublisher, "facebook"), false);
	assert.equal(publisherTrialReels(null, "instagram"), false);
	const other = { label: "Other", platforms: [{ platform: "instagram", kinds: ["video" as const] }] };
	const trial = posted({}, onInstagram({ type: "reel", trialReel: true }), "a1", "instagram");
	const { trialReel: _trial, trialReelShare: _share, ...ordinary } = trial.options;
	assert.equal(trial.options.trialReel, true);
	assert.deepEqual(withSupportedTrialReel(other, trial), { ...trial, options: ordinary });
	assert.equal(ordinary.type, "reel");
	for (const publisher of [highLevelPublisher, uploadPostPublisher]) assert.equal(withSupportedTrialReel(publisher, trial), trial);
	const plain = posted({}, onInstagram({ type: "reel" }), "a1", "instagram");
	assert.equal(withSupportedTrialReel(other, plain), plain);
});

test("an AI app that asks for a trial reel gets a reel, and one that contradicts itself is refused", async () => {
	const row = queueRow(written([{ platform: "instagram", title: "", description: "Hello.", tags: [] }]));
	const set = tool(queueTools, "queue_set_platform_settings");
	await set({ id: "q1", platform: "instagram", settings: { trialReel: true, trialReelShare: "manual" } }, row.ctx);
	const sent = posts(row.meta(), onInstagram({ type: "post" }), "a1", "instagram");
	assert.deepEqual([sent.type, sent.trialReel, sent.trialReelShare], ["reel", true, "manual"]);
	for (const [platform, settings, why] of [
		["instagram", { trialReel: true, type: "post" }, /Only a reel/],
		["instagram", { trialReel: "yes" }, /true or false/],
		["instagram", { trialReel: true, trialReelShare: "MANUAL" }, /"auto" or "manual"/],
		["facebook", { trialReel: true }, /Instagram/],
	] as const) {
		await assert.rejects(async () => set({ id: "q1", platform, settings }, row.ctx), why);
	}
	const cards = tool(pipelineTools, "pipeline_set_publishing_profiles");
	await assert.rejects(async () => cards({ id: "p1", pipelineId: "p1", profiles: [accountCard("a1", { trialReel: true, type: "story" }, "instagram")] }, row.ctx), /profiles\[0\].*Only a reel/s);
});
