/**
 * Posting through HighLevel both ways (lib/ghl/own-accounts.ts,
 * lib/ghl/index.ts ghlFetchForPosting, lib/posting/accounts.ts): accounts from the
 * user's own HighLevel are imported and post with their own link; accounts on
 * our shared location post with its own token, but only ones the user owns.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { postingTokenSource } from "../lib/ghl";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";
import { isOwnLocation, ownAccountRows, parseGhlSocialAccounts } from "../lib/ghl/own-accounts";
import { postingAbility } from "../lib/posting/accounts";

// This site's shared HighLevel location, as Action Editor's own sites set it.
process.env.GHL_SHARED_LOCATION_ID = SHARED_GHL_LOCATION_ID;

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("HighLevel's account list is read wrapped or not, flat or per platform, each id once", () => {
	const flat = {
		results: {
			accounts: [
				{ id: "a1_loc", platform: "youtube", name: "My Channel", originId: "UC1", type: "page", avatar: "https://x/a.png" },
				{ id: "a2_loc", platform: "TikTok", name: "me", profileId: "tt9" },
				{ id: "a1_loc", platform: "youtube", name: "dup" },
				{ name: "no id" },
			],
		},
	};
	assert.deepEqual(parseGhlSocialAccounts(flat), [
		{ id: "a1_loc", platform: "youtube", name: "My Channel", avatar: "https://x/a.png", originId: "UC1", type: "page" },
		{ id: "a2_loc", platform: "tiktok", name: "me", avatar: "", originId: "tt9", type: "account" },
	]);
	const perPlatform = { instagram: [{ _id: "ig1", username: "shop" }], facebook: [{ id: "fb1", displayName: "Page" }] };
	assert.deepEqual(
		parseGhlSocialAccounts(perPlatform).map((a) => [a.id, a.platform, a.name, a.originId]),
		[
			["fb1", "facebook", "Page", "fb1"],
			["ig1", "instagram", "shop", "ig1"],
		],
	);
	assert.deepEqual(parseGhlSocialAccounts(null), []);
	assert.deepEqual(parseGhlSocialAccounts({ results: [] }), []);
});

test("imported rows sit on the user's own location, never the shared one", () => {
	const [row] = ownAccountRows(
		"u1",
		"ownLoc",
		[{ id: "a1", platform: "youtube", name: "", avatar: "", originId: "UC1", type: "page" }],
		"2026-11-27T00:00:00.000Z",
	);
	assert.deepEqual(row, {
		user_id: "u1",
		platform: "youtube",
		ghl_account_id: "a1",
		origin_id: "UC1",
		display_name: "youtube account",
		account_type: "page",
		avatar_url: null,
		ghl_location_id: "ownLoc",
		hosting: "own",
		updated_at: "2026-11-27T00:00:00.000Z",
	});
	// Hosted posting is off on most installs: an own row has to post all the same.
	assert.equal(
		postingAbility({ publisher: "highlevel", platform: "youtube", hosting: row.hosting as "own", needsReconnect: false }, { env: {} }).canPost,
		true,
	);
	assert.equal(isOwnLocation("ownLoc"), true);
	assert.equal(isOwnLocation(SHARED_GHL_LOCATION_ID), false);
	assert.equal(isOwnLocation(`location/${SHARED_GHL_LOCATION_ID}`), false);
});

test("the shared location posts with its own token; every other location with the user's link", () => {
	assert.equal(postingTokenSource(SHARED_GHL_LOCATION_ID), "shared");
	assert.equal(postingTokenSource("ownLoc"), "user-link");
});

test("posting paths use ghlFetchForPosting; raw proxies keep the strict ghlFetch", () => {
	for (const file of [
		// The queue's, the board's and the Social page's posting goes through the HighLevel publisher.
		"integrations/highlevel/publisher.ts",
	]) {
		const src = read(file);
		assert.match(src, /ghlFetchForPosting\(/, `${file} posts with ghlFetchForPosting`);
		assert.doesNotMatch(src, /await ghlFetch\(/, `${file} has no strict ghlFetch left on a posting path`);
	}
	// Queue posts (videos, images, text: Publish → New post) go through core, which takes only accounts the poster owns or had shared with them.
	assert.match(read("lib/pipeline/post.ts"), /publisherSupports\(publisher, normalizePlatform\(account\.platform\), postKind\)/);
	assert.match(read("lib/posting/direct.ts"), /loadPostingAccounts\(/);
});

test("only shared-location accounts count toward the plan's social limit", () => {
	assert.match(read("lib/posting/connect-quota.ts"), /\.eq\("ghl_location_id", requireSharedGhlLocationId\(\)\)/);
});

test("signing in to HighLevel imports its accounts", () => {
	for (const file of [
		"app/api/ghl/auth/callback/route.ts",
		"app/api/ghl/auth/select-locations/route.ts",
		"app/api/ghl/locations/activate/route.ts",
	]) {
		assert.match(read(file), /await importAfterLink\(/, file);
	}
});
