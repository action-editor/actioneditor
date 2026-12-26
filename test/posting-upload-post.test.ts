/**
 * The Upload-Post plugin (integrations/upload-post) against answers recorded
 * from its docs (docs.upload-post.com, 2026-12-01), and the core record of a
 * person's own key (lib/posting/connections.ts). No network: fetch is faked.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	parseUploadPostAccounts,
	toUploadPostFields,
	uploadPostConnect,
	uploadPostCreateOutcome,
	uploadPostEndpoint,
	uploadPostErrorCode,
	uploadPostPublisher,
	uploadPostStatusOutcome,
} from "../integrations/upload-post";
import { publisherAccountRows } from "../lib/posting/connections";
import { legacyStatus } from "../lib/posting/receipts";
import { settleOpenReceipts } from "../lib/posting/settle";
import { allPlatforms } from "../lib/posting/platforms";
import { PublisherConnectError, type PublisherContext, publisherSupports, type Receipt, type ResolvedPost } from "../lib/posting/types";
import { fakeTables } from "./helpers/fake-tables";

const KEY = "k".repeat(40);

function post(platform: string, over: Partial<ResolvedPost> = {}): ResolvedPost {
	return {
		platform,
		caption: "Hello.\n\n#one #two",
		text: "Hello.",
		hashtags: ["#one", "#two"],
		title: "A title",
		media: [{ url: "https://cdn.example.com/a.mp4", mime: "video/mp4", kind: "video" }],
		options: {},
		...over,
	};
}

function fields(p: ResolvedPost, when: string | null = null): Array<[string, string]> {
	const built = toUploadPostFields(p, "brand", when);
	assert.ok("fields" in built, "error" in built ? built.error : "");
	return built.fields;
}
const get = (f: Array<[string, string]>, name: string) => f.filter(([k]) => k === name).map(([, v]) => v);

interface Call {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: unknown;
}

function fakeFetch(answers: Array<{ status: number; body: unknown } | Error>) {
	const calls: Call[] = [];
	const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({
			url: String(input),
			method: init?.method ?? "GET",
			headers: (init?.headers ?? {}) as Record<string, string>,
			body: init?.body instanceof FormData ? [...init.body.entries()] : init?.body ? JSON.parse(String(init.body)) : null,
		});
		const next = answers.shift();
		if (!next) throw new Error("unexpected call");
		if (next instanceof Error) throw next;
		return new Response(JSON.stringify(next.body), { status: next.status });
	}) as typeof fetch;
	return { calls, impl };
}

function ctx(impl: typeof fetch, key: string | null = KEY): PublisherContext {
	return { userId: "user-1234567890", fetch: impl, credentials: async () => (key ? { apiKey: key } : null) };
}

const account = {
	connectionId: "c1",
	platform: "x",
	externalAccountId: "brand:x",
	externalWorkspaceId: "brand",
	originId: null,
	hosting: "own" as const,
};

const receipt = (over: Partial<Receipt> = {}): Receipt => ({
	id: "r1",
	userId: "user-1234567890",
	connectionId: "c1",
	publisher: "upload-post",
	platform: "x",
	status: "accepted",
	scheduledFor: null,
	externalPostId: null,
	externalRequestId: null,
	externalWorkspaceId: "brand",
	externalAccountId: "brand:x",
	payload: null,
	...over,
});

test("a post is addressed by profile and platform, with the caption as title except where a platform has a real title", () => {
	const x = fields(post("x"));
	assert.deepEqual(get(x, "user"), ["brand"]);
	assert.deepEqual(get(x, "platform[]"), ["x"]);
	assert.deepEqual(get(x, "video"), ["https://cdn.example.com/a.mp4"]);
	assert.deepEqual(get(x, "title"), ["Hello.\n\n#one #two"]);
	assert.deepEqual(get(x, "async_upload"), ["true"], "a post now is a background upload");
	assert.deepEqual(get(x, "scheduled_date"), []);

	const yt = fields(post("youtube", { options: { privacyLevel: "unlisted" }, aiGenerated: true }));
	assert.deepEqual(get(yt, "title"), ["A title"]);
	assert.deepEqual(get(yt, "description"), ["Hello.\n\n#one #two"]);
	assert.deepEqual(get(yt, "privacyStatus"), ["unlisted"]);
	assert.deepEqual(get(yt, "tags[]"), ["one", "two"]);
	assert.deepEqual(get(yt, "containsSyntheticMedia"), ["true"]);
	assert.deepEqual(get(yt, "defaultLanguage"), [], "no language picked: YouTube decides");
	assert.deepEqual(get(yt, "categoryId"), []);

	const es = fields(post("youtube", { options: { categoryId: 27, defaultLanguage: "es-419", defaultAudioLanguage: "es-MX" } }));
	assert.deepEqual(get(es, "categoryId"), ["27"]);
	assert.deepEqual(get(es, "defaultLanguage"), ["es-419"]);
	assert.deepEqual(get(es, "defaultAudioLanguage"), ["es-MX"]);
	const bad = fields(post("youtube", { options: { defaultLanguage: "not a tag!", categoryId: "x" } }));
	assert.deepEqual(get(bad, "defaultLanguage"), [], "a malformed tag is left out, not sent");
	assert.deepEqual(get(bad, "categoryId"), []);
});

test("scheduling sends the time in UTC and no background flag; platform options map to Upload-Post's names", () => {
	const when = "2099-01-01T12:00:00.000Z";
	const tt = fields(post("tiktok", { options: { privacyLevel: "SELF_ONLY", enableDuet: false, videoDisclosure: true, promoteOtherBrand: true }, aiGenerated: true }), when);
	assert.deepEqual(get(tt, "scheduled_date"), [when]);
	assert.deepEqual(get(tt, "timezone"), ["UTC"]);
	assert.deepEqual(get(tt, "async_upload"), []);
	assert.deepEqual(get(tt, "privacy_level"), ["SELF_ONLY"]);
	assert.deepEqual(get(tt, "disable_duet"), ["true"]);
	assert.deepEqual(get(tt, "brand_content_toggle"), ["true"]);
	assert.deepEqual(get(tt, "is_aigc"), ["true"]);
	const wrong = toUploadPostFields(post("youtube", { options: { privacyLevel: "friends" } }), "brand", null);
	assert.ok("error" in wrong && /privacy is set to "friends".*Public, Unlisted or Private/.test(wrong.error), "someone meant to limit it, so it is not posted public");
	assert.deepEqual(get(fields(post("youtube")), "privacyStatus"), ["public"], "with nothing said it is public, as before");
	// An unrecognised privacy level is left out, so the account's own default applies.
	assert.deepEqual(get(fields(post("tiktok", { options: { privacyLevel: "public" } })), "privacy_level"), []);

	assert.deepEqual(get(fields(post("instagram", { options: { type: "story" } })), "media_type"), ["STORIES"]);
	assert.deepEqual(get(fields(post("instagram")), "media_type"), ["REELS"]);

	const pin = toUploadPostFields(post("pinterest"), "brand", null);
	assert.ok("error" in pin && /board/i.test(pin.error), "Pinterest without a board is refused before any call");
	assert.deepEqual(get(fields(post("pinterest", { options: { boardId: ["b1"] } })), "pinterest_board_id"), ["b1"]);
});

test("images and text go to their own endpoints", () => {
	const image = post("x", { media: [{ url: "https://cdn.example.com/a.jpg", mime: "image/jpeg", kind: "image" }] });
	assert.equal(uploadPostEndpoint(image), "/upload_photos");
	assert.deepEqual(get(fields(image), "photos[]"), ["https://cdn.example.com/a.jpg"]);
	const text = post("x", { media: [] });
	assert.equal(uploadPostEndpoint(text), "/upload_text");
	assert.deepEqual(get(fields(text), "async_upload"), []);
	assert.equal(uploadPostEndpoint(post("x")), "/upload");
});

test("each platform takes only its own kinds of post, and a text-only one is never sent a video", () => {
	const takes = (platform: string, kind: "video" | "image" | "text") => publisherSupports(uploadPostPublisher, platform, kind);
	for (const p of ["discord", "telegram", "mastodon", "wordpress"]) {
		for (const kind of ["video", "image", "text"] as const) assert.ok(takes(p, kind), `${p} ${kind}`);
	}
	assert.ok(!takes("lemmy", "video") && takes("lemmy", "image") && takes("lemmy", "text"));
	for (const p of ["slack", "nostr", "devto", "hashnode", "whop", "listmonk"]) {
		assert.ok(takes(p, "text") && !takes(p, "video") && !takes(p, "image"), p);
		const refused = toUploadPostFields(post(p), "brand", null);
		assert.ok("error" in refused, `${p}: refused before any call, whoever asks`);
	}
	assert.ok(!takes("reddit", "text"), "Upload-Post answers every Reddit post with 503");
	for (const { platform } of uploadPostPublisher.platforms) {
		assert.ok(allPlatforms().some((p) => p.id === platform), `${platform} has a name and limits in lib/posting/platforms.ts`);
	}
});

test("the newer platforms: a title of their own, Discord's size cap, Telegram's long captions, Dev.to's tags", () => {
	const text = (platform: string) => fields(post(platform, { media: [], title: "t".repeat(300), hashtags: ["#one", "#with_underscore", "#a", "#b", "#c", "#d"] }));
	for (const [platform, max] of [["wordpress", 200], ["lemmy", 200], ["devto", 128], ["hashnode", 250], ["whop", 200], ["listmonk", 300]] as const) {
		const f = text(platform);
		assert.deepEqual(get(f, `${platform}_title`), ["t".repeat(max)], platform);
		assert.deepEqual(get(f, "title"), ["Hello.\n\n#one #two"], `${platform}: the body is the caption`);
	}
	assert.deepEqual(get(text("devto"), "devto_tags"), ["one,a,b,c"]);
	assert.deepEqual(get(fields(post("discord")), "discord_max_file_mb"), ["500"]);
	assert.deepEqual(get(text("discord"), "discord_max_file_mb"), []);
	assert.deepEqual(get(fields(post("telegram")), "telegram_caption_overflow"), ["split"]);
	assert.deepEqual(get(text("telegram"), "telegram_caption_overflow"), []);
});

test("an account connected with a webhook or a key is listed, though the answer holds only its name", () => {
	const accounts = parseUploadPostAccounts({ profiles: [{ username: "brand", social_accounts: { discord: "My Server #news", telegram: " ", slack: "", mastodon: { username: "9", handle: "@me@mastodon.social" } } }] });
	assert.deepEqual(
		accounts.map((a) => [a.platform, a.externalAccountId, a.displayName, a.needsReconnect]),
		[
			["discord", "brand:discord", "My Server #news", false],
			["mastodon", "brand:mastodon", "@me@mastodon.social", false],
		],
	);
});

test("the accounts list reads connected platforms only, one per profile and platform", () => {
	const accounts = parseUploadPostAccounts({
		success: true,
		profiles: [
			{
				username: "brand",
				social_accounts: {
					x: { username: "123", handle: "brandx", display_name: "Brand", social_images: "https://img/x.png" },
					tiktok: { username: "tt9", display_name: "Brand TT", reauth_required: true },
					instagram: "",
					youtube: null,
				},
			},
			{ username: "second", social_accounts: { x: { handle: "other" } } },
		],
	});
	assert.deepEqual(
		accounts.map((a) => [a.externalWorkspaceId, a.platform, a.externalAccountId, a.displayName, a.needsReconnect]),
		[
			["brand", "x", "brand:x", "brandx", false],
			["brand", "tiktok", "brand:tiktok", "Brand TT", true],
			["second", "x", "second:x", "other", false],
		],
	);
	assert.deepEqual(parseUploadPostAccounts(null), []);

	const rows = publisherAccountRows("u1", "upload-post", "pc1", accounts.slice(0, 1), "2026-12-01T00:00:00.000Z");
	assert.equal(rows[0].publisher, "upload-post");
	assert.equal(rows[0].hosting, "own", "a person's own key: never counted toward the plan's limit");
	assert.equal(rows[0].ghl_location_id, "upload-post", "never the shared HighLevel location");
	assert.equal(rows[0].ghl_account_id, "upload-post:brand:x");
	assert.equal(rows[0].external_workspace_id, "brand");
	assert.equal(rows[0].publisher_connection_id, "pc1");
});

test("a create's answer: scheduled job, background request, full answer, and each refusal", () => {
	assert.deepEqual(uploadPostCreateOutcome(202, { success: true, job_id: "j1" }, "x", null), {
		state: "accepted",
		externalPostId: "j1",
		payload: null,
		response: { success: true, job_id: "j1" },
	});
	const bg = uploadPostCreateOutcome(200, { success: true, request_id: "rq1", total_platforms: 1 }, "x", null);
	assert.equal(bg.state, "accepted");
	assert.equal(bg.state === "accepted" && bg.requestId, "rq1");

	const done = uploadPostCreateOutcome(200, { success: true, results: { x: { success: true, url: "https://x.com/p/1", post_id: "p1" } } }, "x", null);
	assert.equal(done.state === "published" && done.postUrl, "https://x.com/p/1");
	// The top-level success does not mean the platform took it.
	const skipped = uploadPostCreateOutcome(
		200,
		{ success: true, results: { x: { success: false, skipped: true, error: "not connected", error_code: "profile_platform_mapping_invalid" } } },
		"x",
		null,
	);
	assert.equal(skipped.state === "failed" && skipped.code, "needs_reconnect");

	assert.equal(uploadPostErrorCode(401, { message: "Invalid or expired token" }), "needs_reconnect");
	assert.equal(uploadPostErrorCode(403, { message: "TikTok uploads are not available on the Free plan." }), "plan");
	assert.equal(uploadPostErrorCode(429, { message: "…", usage: { count: 10, limit: 10 } }), "plan");
	assert.equal(uploadPostErrorCode(429, { platform: "instagram", used_last_24h: 50, cap: 50 }), "daily_cap");
	assert.equal(uploadPostErrorCode(429, { violations: [{ platform: "x", type: "hard_cap" }] }), "daily_cap");
	assert.equal(uploadPostErrorCode(429, {}), "rate_limited");
	assert.equal(uploadPostErrorCode(400, { error_code: "profile_not_found" }), "needs_reconnect");
	assert.equal(uploadPostErrorCode(500, { error: "boom" }), "provider");
	// A concurrent duplicate of our own key: someone is already sending it.
	assert.equal(uploadPostCreateOutcome(409, { error_code: "IDEMPOTENCY_KEY_IN_USE" }, "x", null).state, "unknown");
});

test("a status answer: posted, failed, still waiting, and no record", () => {
	const ok = uploadPostStatusOutcome(
		200,
		{ status: "completed", results: [{ platform: "x", success: true, post_url: "https://x.com/p/1" }] },
		"x",
		false,
	);
	assert.equal(ok.state === "published" && ok.postUrl, "https://x.com/p/1");
	const bad = uploadPostStatusOutcome(200, { status: "completed", results: [{ platform: "x", success: false, status: "failed", message: "Duplicate" }] }, "x", false);
	assert.equal(bad.state === "failed" && bad.message, "Duplicate");
	assert.equal(uploadPostStatusOutcome(200, { status: "in_progress", results: [] }, "x", false).state, "accepted");
	assert.equal(uploadPostStatusOutcome(200, { status: "processing", results: [{ platform: "x", success: false, status: "retryable" }] }, "x", false).state, "accepted");
	assert.equal(uploadPostStatusOutcome(404, { status: "not_found" }, "x", false).state, "unknown");
	assert.equal(uploadPostStatusOutcome(404, { status: "not_found" }, "x", true).state, "accepted", "a job that has not fired has nothing to report");
});

test("publish sends the person's key, our idempotency key and a form; no key means no call", async () => {
	const { calls, impl } = fakeFetch([{ status: 200, body: { success: true, request_id: "rq1" } }]);
	const out = await uploadPostPublisher.publish({ idempotencyKey: "q1:c1:0", account, post: post("x"), scheduledFor: null }, ctx(impl));
	assert.equal(out.state, "accepted");
	assert.equal(calls[0].url, "https://api.upload-post.com/api/upload");
	assert.equal(calls[0].headers.Authorization, `Apikey ${KEY}`);
	assert.equal(calls[0].headers["Idempotency-Key"], "q1:c1:0");
	assert.ok((calls[0].body as Array<[string, string]>).some(([k, v]) => k === "user" && v === "brand"));
	assert.ok(!JSON.stringify(out).includes(KEY), "the key is never kept with the outcome");

	const none = fakeFetch([]);
	const refused = await uploadPostPublisher.publish({ idempotencyKey: "k", account, post: post("x"), scheduledFor: null }, ctx(none.impl, null));
	assert.equal(refused.state === "failed" && refused.code, "needs_reconnect");
	assert.equal(none.calls.length, 0);

	const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
	const late = await uploadPostPublisher.publish({ idempotencyKey: "k", account, post: post("x"), scheduledFor: null }, ctx(fakeFetch([timeout]).impl));
	assert.equal(late.state, "unknown", "no answer is never read as a failure that could be retried");
});

test("a scheduled job can be moved and cancelled; a background upload cannot be cancelled", async () => {
	const moved = fakeFetch([{ status: 200, body: { success: true, job_id: "j1" } }]);
	const out = await uploadPostPublisher.reschedule?.(receipt({ externalPostId: "j1" }), "2099-02-01T00:00:00.000Z", ctx(moved.impl));
	assert.equal(out?.state, "accepted");
	assert.equal(moved.calls[0].method, "PATCH");
	assert.match(moved.calls[0].url, /\/uploadposts\/schedule\/j1$/);
	assert.deepEqual(moved.calls[0].body, { scheduled_date: "2099-02-01T00:00:00.000Z", timezone: "UTC" });

	const locked = fakeFetch([{ status: 409, body: { success: false, error_code: "scheduled_post_in_progress" } }]);
	assert.equal((await uploadPostPublisher.reschedule?.(receipt({ externalPostId: "j1" }), "2099-02-01T00:00:00.000Z", ctx(locked.impl)))?.state, "failed");

	assert.equal(await uploadPostPublisher.cancel(receipt({ externalPostId: "j1" }), ctx(fakeFetch([{ status: 200, body: { success: true } }]).impl)), "cancelled");
	// Gone from the schedule may mean it was posted: not reported as cancelled.
	assert.equal(await uploadPostPublisher.cancel(receipt({ externalPostId: "j1" }), ctx(fakeFetch([{ status: 404, body: { error: "Job not found" } }]).impl)), "failed");
	assert.equal(await uploadPostPublisher.cancel(receipt({ externalRequestId: "rq1" }), ctx(fakeFetch([]).impl)), "failed");
});

/** The key form's own connect step: this publisher has one. */
const connectFromInput: NonNullable<typeof uploadPostConnect.fromInput> = (input, c) => {
	assert.ok(uploadPostConnect.fromInput, "Upload-Post connects with a key");
	return uploadPostConnect.fromInput(input, c);
};

test("connecting checks the key first and stores only the key", async () => {
	const good = fakeFetch([{ status: 200, body: { success: true, email: "Person@Example.com", plan: "Default" } }]);
	const made = await connectFromInput({ apiKey: ` ${KEY} ` }, ctx(good.impl));
	assert.equal(good.calls[0].url, "https://api.upload-post.com/api/uploadposts/me");
	assert.deepEqual(made, {
		accountId: "person@example.com",
		displayName: "person@example.com (Default)",
		method: "own-key",
		stored: { apiKey: KEY },
		meta: { plan: "Default" },
	});

	const bad = fakeFetch([{ status: 401, body: { success: false, message: "Invalid or expired token" } }]);
	await assert.rejects(connectFromInput({ apiKey: KEY }, ctx(bad.impl)), (e) => e instanceof PublisherConnectError && e.code === "invalid");
	const none = fakeFetch([]);
	await assert.rejects(connectFromInput({ apiKey: "short" }, ctx(none.impl)), PublisherConnectError);
	assert.equal(none.calls.length, 0, "an obviously wrong key is never sent anywhere");
});

test("the connect page uses the person's first profile, or makes one when there is none", async () => {
	const has = fakeFetch([
		{ status: 200, body: { profiles: [{ username: "brand", social_accounts: {} }] } },
		{ status: 200, body: { success: true, access_url: "https://app.upload-post.com/connect?token=t" } },
	]);
	const made = await uploadPostConnect.connectUrl?.({ apiKey: KEY }, {}, { returnUrl: "https://site.example/app/settings" }, ctx(has.impl));
	assert.deepEqual(made, { url: "https://app.upload-post.com/connect?token=t", meta: { profile: "brand" } });
	assert.deepEqual(has.calls[1].body, { username: "brand", redirect_url: "https://site.example/app/settings", preserve_settings: true });

	const empty = fakeFetch([
		{ status: 200, body: { profiles: [] } },
		{ status: 201, body: { success: true } },
		{ status: 200, body: { success: true, access_url: "https://app.upload-post.com/connect?token=t2" } },
	]);
	const fresh = await uploadPostConnect.connectUrl?.({ apiKey: KEY }, {}, { returnUrl: "https://site.example/" }, ctx(empty.impl));
	assert.equal(empty.calls[1].method, "POST");
	assert.deepEqual(empty.calls[1].body, { username: "action-editor-user123456" });
	assert.equal(fresh?.meta?.profile, "action-editor-user123456");

	const full = fakeFetch([{ status: 200, body: { profiles: [] } }, { status: 403, body: { error_code: "PROFILE_LIMIT_REACHED" } }]);
	await assert.rejects(
		async () => uploadPostConnect.connectUrl?.({ apiKey: KEY }, {}, { returnUrl: "https://site.example/" }, ctx(full.impl)),
		(e) => e instanceof PublisherConnectError && e.code === "plan",
	);
});

test("the settler asks only publishers that report status, and a failure reaches the clip", async () => {
	const db = fakeTables({
		pipeline_queue: [{ id: "q1", status: "posted", error: null }],
		user_social_connections: [],
		publish_receipts: [
			{ id: "r1", user_id: "u1", pipeline_queue_id: "q1", publisher: "upload-post", platform: "x", account_label: "brandx", status: "accepted", external_request_id: "rq1", scheduled_for: null, created_at: new Date().toISOString(), updated_at: "2026-01-01T00:00:00.000Z" },
			{ id: "r2", user_id: "u1", pipeline_queue_id: null, publisher: "upload-post", platform: "x", status: "accepted", external_request_id: "rq2", scheduled_for: null, created_at: new Date().toISOString(), updated_at: "2026-01-02T00:00:00.000Z" },
			{ id: "r3", user_id: "u1", pipeline_queue_id: null, publisher: "highlevel", platform: "youtube", status: "accepted", external_post_id: "hl1", scheduled_for: null, created_at: new Date().toISOString(), updated_at: "2026-01-01T00:00:00.000Z" },
			{ id: "r4", user_id: "u1", pipeline_queue_id: null, publisher: "upload-post", platform: "x", status: "accepted", external_post_id: "j9", scheduled_for: "2099-01-01T00:00:00.000Z", created_at: new Date().toISOString(), updated_at: "2026-01-01T00:00:00.000Z" },
			{ id: "r5", user_id: "u2", pipeline_queue_id: null, publisher: "upload-post", platform: "x", status: "accepted", external_request_id: "rq5", scheduled_for: null, created_at: new Date().toISOString(), updated_at: "2026-01-01T00:00:00.000Z" },
			{ id: "r6", user_id: "u1", pipeline_queue_id: null, publisher: "upload-post", platform: "x", status: "accepted", external_request_id: "rq6", scheduled_for: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() },
		],
	});
	const asked: string[] = [];
	const reporting = {
		...uploadPostPublisher,
		status: async (r: Receipt) => {
			asked.push(r.id);
			return r.id === "r1"
				? ({ state: "failed", code: "provider", message: "Duplicate content" } as const)
				: ({ state: "published", postUrl: "https://x.com/p/2" } as const);
		},
	};
	const run = await settleOpenReceipts(db.client, "u1", { publishers: [reporting] });
	assert.deepEqual(asked, ["r1", "r2"], "not HighLevel's, a job whose time has not come, someone else's, or one just asked about");
	assert.deepEqual(run, { asked: 2, published: 1, failed: 1, waiting: 0 });
	const rows = db.tables.publish_receipts as Array<Record<string, unknown>>;
	assert.deepEqual(rows.map((r) => r.status), ["failed", "published", "accepted", "accepted", "accepted", "accepted"]);
	assert.equal(rows[1].post_url, "https://x.com/p/2");
	assert.equal(db.tables.pipeline_queue[0].status, "failed");
	assert.equal(db.tables.pipeline_queue[0].error, "brandx: Duplicate content");
});

test("the old status names the Social page reads", () => {
	assert.equal(legacyStatus("accepted"), "succeeded");
	assert.equal(legacyStatus("published"), "succeeded");
	assert.equal(legacyStatus("unknown"), "pending");
	assert.equal(legacyStatus("cancelled"), "cancelled");
});

test("the coupon note shows only while the sign-up link is our affiliate link", () => {
	assert.equal(uploadPostPublisher.signupUrl({}), "https://upload-post.com/?ref=TDXZ8KPC");
	assert.equal(uploadPostPublisher.signupCoupon?.({}), true);
	assert.equal(uploadPostPublisher.signupCoupon?.({ UPLOAD_POST_SIGNUP_URL: "https://upload-post.com/?ref=OTHER" }), false);
	assert.equal(uploadPostPublisher.signupCoupon?.({ UPLOAD_POST_SIGNUP_URL: "  " }), true);
});
