/**
 * One list of accounts to post to, whatever service holds them, the person's
 * own and those shared with them (owner, 2026-12-01). A shared account posts
 * through its owner's key or HighLevel link.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { actingUserFor } from "../integrations/highlevel/publisher";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";
import { loadPostingAccounts, type PostingAccountRow, postingAbility, toListedAccounts } from "../lib/posting/accounts";
import { HOSTED_POSTING_ENDED_MESSAGE } from "../lib/posting/hosted";
import { postKindOf } from "../lib/posting/post-kind";
import { postSummaryOf, toPlannerPost } from "../lib/posting/planner-targets";
import { resolvePost } from "../lib/posting/resolve-post";
import { fakeTables } from "./helpers/fake-tables";

// This site's shared HighLevel location, as Action Editor's own sites set it.
process.env.GHL_SHARED_LOCATION_ID = SHARED_GHL_LOCATION_ID;

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

function row(over: Partial<PostingAccountRow>): PostingAccountRow {
	return {
		id: "c1",
		user_id: "me",
		platform: "x",
		display_name: "Me on X",
		origin_id: null,
		ghl_account_id: null,
		ghl_location_id: null,
		publisher: "upload-post",
		external_account_id: "default:x",
		external_workspace_id: "default",
		hosting: "own",
		publisher_connection_id: "k1",
		status: "ok",
		...over,
	};
}

test("the list holds every service, own and shared, postable first, each with its source", () => {
	const listed = toListedAccounts(
		[
			row({ id: "hosted", publisher: "highlevel", platform: "youtube", hosting: "hosted", display_name: "Shared location" }),
			row({ id: "up", publisher: "upload-post", platform: "x" }),
			row({ id: "own-hl", publisher: "highlevel", platform: "instagram", hosting: "own", ghl_location_id: "LOC" }),
			row({ id: "from-friend", user_id: "friend", publisher: "upload-post", platform: "threads" }),
			row({ id: "up", publisher: "upload-post", platform: "x" }),
		],
		"me",
		{ env: {} },
	);
	assert.deepEqual(
		listed.map((a) => [a.id, a.source, a.shared, a.canPost]),
		[
			["own-hl", "HighLevel", false, true],
			["from-friend", "Upload-Post", true, true],
			["up", "Upload-Post", false, true],
			["hosted", "HighLevel", false, false],
		],
		"one entry per account, shared ones marked, the ended shared location last",
	);
	assert.equal(listed.find((a) => a.id === "hosted")?.reason, HOSTED_POSTING_ENDED_MESSAGE);
});

test("why an account cannot post", () => {
	const base = { publisher: "upload-post", platform: "x", hosting: "own" as const, needsReconnect: false };
	assert.equal(postingAbility(base, { env: {} }).canPost, true);
	assert.match(postingAbility({ ...base, needsReconnect: true }, { env: {} }).reason ?? "", /Connect it again/);
	assert.match(postingAbility({ ...base, publisher: "highlevel" }, { env: {} }).reason ?? "", /cannot post to this platform/, "HighLevel has no X");
	assert.match(postingAbility(base, { env: { SOCIAL_PUBLISHERS: "highlevel" } }).reason ?? "", /not available on this site/);
	assert.equal(
		postingAbility({ ...base, publisher: "highlevel", platform: "youtube", hosting: "hosted" }, { env: { HIGHLEVEL_HOSTED_POSTING: "1" } }).canPost,
		true,
	);
});

test("posting reaches accounts shared with the poster, and no one else's", async () => {
	const db = fakeTables({
		user_social_connections: [
			{ ...row({ id: "mine" }) },
			{ ...row({ id: "shared", user_id: "friend" }) },
			{ ...row({ id: "stranger", user_id: "someone" }) },
		] as Array<Record<string, unknown>>,
		social_connection_shares: [{ connection_id: "shared", user_id: "me" }],
	});
	const { accounts } = await loadPostingAccounts(db.client, "me", ["mine", "shared", "stranger"]);
	assert.deepEqual(
		accounts.map((a) => [a.connectionId, a.ownerUserId]),
		[
			["mine", "me"],
			["shared", "friend"],
		],
	);
});

test("HighLevel acts as the account's owner on their own location, as the poster on the shared one", () => {
	assert.equal(actingUserFor("OWN_LOC", "me", "friend"), "friend");
	assert.equal(actingUserFor("OWN_LOC", "me", null), "me");
	assert.equal(actingUserFor(SHARED_GHL_LOCATION_ID, "me", "friend"), "me", "lib/ghl checks shares and plans for the poster");
});

test("a queue post is a video, an image or text only, and posts its media accordingly", () => {
	const text = { source_video_url: "", clip_title: "", social_meta: { post_kind: "text", platforms: [{ platform: "all", description: "Title line\nbody" }] } };
	assert.equal(postKindOf(text), "text");
	assert.equal(resolvePost(text, "x", {}).media.length, 0);
	assert.equal(resolvePost(text, "x", {}).caption, "Title line\nbody");
	assert.equal(resolvePost(text, "youtube", {}).title, "Title line");
	// An image whose address has no extension: the stated kind decides.
	const image = { source_video_url: "https://cdn.example.com/upload/abc", social_meta: { post_kind: "image" } };
	assert.deepEqual(resolvePost(image, "instagram", {}).media[0], { url: "https://cdn.example.com/upload/abc", mime: "image/jpeg", kind: "image" });
	// Rows from before post_kind: told by the address.
	assert.equal(postKindOf({ source_video_url: "https://cdn.example.com/a.png" }), "image");
	assert.equal(postKindOf({ source_video_url: "https://cdn.example.com/a.mp4" }), "video");
	assert.equal(postKindOf({ source_video_url: "" }), "text");
});

test("the history lists either service's posts", () => {
	assert.equal(postSummaryOf({ summary: "from HighLevel" }), "from HighLevel");
	assert.equal(postSummaryOf({ endpoint: "/upload", fields: [["title", "T"], ["description", "D"]] }), "D");
	assert.equal(postSummaryOf({ fields: [["title", "Only title"]] }), "Only title");
	const post = toPlannerPost({
		id: "r1",
		location_id: "default",
		payload: { fields: [["title", "Hi"]] },
		scheduled_for: null,
		status: "succeeded",
		attempts: 1,
		last_error: null,
		ghl_post_id: "job",
		source: "composer",
		publisher: "upload-post",
		created_at: "2026-12-01T00:00:00Z",
		platform: "x",
		account_label: "ContentRewardAI",
		post_url: "https://x.com/a/status/1",
	});
	assert.equal(post.accountLabel, "ContentRewardAI · x");
	assert.equal(post.source, "Upload-Post");
	assert.equal(post.scheduledFor, "2026-12-01T00:00:00Z");
	assert.equal(post.postUrl, "https://x.com/a/status/1");
});

test("the pickers read the combined list, and History cancels through core", () => {
	const history = read("app/api/posting/history/route.ts");
	assert.match(history, /listDirectPosts/);
	assert.match(history, /cancelReceipt/);
	assert.doesNotMatch(history, /ghlFetchForPosting/, "no HighLevel-only path");
	assert.match(read("app/api/social-connections/route.ts"), /can_post/);
	assert.match(read("lib/mcp/tools/accounts.ts"), /can_post/);
	assert.match(read("app/(workspace)/workspace/media/components/pipeline-queue-hooks.tsx"), /postableAccounts\(d\.connections/);
});

test("a new time alone on a scheduled post moves it at the publisher too", () => {
	const route = read("app/api/pipeline-queue/route.ts");
	assert.match(route, /if \(current\?\.status === "scheduled"\) update\.status = "scheduled";/);
});
