/** Social accounts a person types in: what the text means, and how they give way to a connected copy. */
import assert from "node:assert/strict";
import test from "node:test";
import { beehiivMarketingProvider } from "../integrations/beehiiv/provider";
import { highLevelMarketingProvider } from "../integrations/highlevel/provider";
import { announceSocialAccounts } from "../lib/marketing";
import type { MarketingEvent, MarketingProvider } from "../lib/marketing/types";
import { postingAbility } from "../lib/posting/accounts";
import { publisherAccountRows } from "../lib/posting/connections";
import { NO_PUBLISHER } from "../lib/posting/types";
import { accountFields } from "../lib/social/account-fields";
import { PROFILE_PLATFORMS, readTypedAccount, type TypedAccount } from "../lib/social/typed-accounts";
import { dropTypedTwins, isTypedTwin, saveTypedAccounts, TYPED_LOCATION } from "../lib/social/typed-accounts-store";
import { fakeTables } from "./helpers/fake-tables";

const typed = (text: string, platform?: string): TypedAccount => {
	const read = readTypedAccount(text, platform);
	assert.ok(read.ok, `${text}: ${JSON.stringify(read)}`);
	return { platform: read.platform, handle: read.handle, profileUrl: read.profileUrl };
};

test("a profile address says its own platform, whatever was picked", () => {
	for (const [text, platform, handle] of [
		["https://www.instagram.com/jane.doe/?hl=en", "instagram", "jane.doe"],
		["tiktok.com/@jane", "tiktok", "jane"],
		["https://m.youtube.com/@Jane/videos", "youtube", "Jane"],
		["https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv", "youtube", "UCabcdefghijklmnopqrstuv"],
		["https://www.facebook.com/profile.php?id=1000123", "facebook", "1000123"],
		["https://twitter.com/jane", "x", "jane"],
		["https://www.linkedin.com/company/acme/about", "linkedin", "acme"],
		["https://www.threads.com/@jane", "threads", "jane"],
		["https://uk.pinterest.com/jane/", "pinterest", "jane"],
		["https://bsky.app/profile/jane.bsky.social", "bluesky", "jane.bsky.social"],
	]) {
		const { platform: got, handle: name } = typed(text, "reddit");
		assert.deepEqual([got, name], [platform, handle], text);
	}
	assert.equal(typed("linkedin.com/company/acme").profileUrl, "https://www.linkedin.com/company/acme");
});

test("a handle needs its platform picked, and the address made for it reads back as the same account", () => {
	assert.deepEqual(readTypedAccount("@jane"), { ok: false, problem: "needs_platform" });
	assert.deepEqual(readTypedAccount("jane.bsky.social"), { ok: false, problem: "needs_platform" });
	assert.deepEqual(readTypedAccount("jane", "myspace"), { ok: false, problem: "needs_platform" });
	for (const { id } of PROFILE_PLATFORMS) {
		const account = typed(" @jane ", id);
		assert.deepEqual(account, { platform: id, handle: "jane", profileUrl: account.profileUrl });
		assert.deepEqual(typed(account.profileUrl), account, id);
	}
});

test("a post, another site and stray text are refused", () => {
	for (const text of ["https://www.instagram.com/p/Cabc123", "https://www.tiktok.com/", "instagram.com", "https://x.com/i/status/1", "https://example.com/jane", "https://notinstagram.com/jane", "https://www.youtube.com/watch?v=abc"]) {
		assert.deepEqual(readTypedAccount(text, "x"), { ok: false, problem: "not_a_profile" }, text);
	}
	for (const text of ["", "@", "jane doe", "javascript:alert(1)"]) assert.deepEqual(readTypedAccount(text, "x"), { ok: false, problem: "bad_handle" }, text);
});

const TABLE = "user_social_connections";
const uploadPost = (platform: string, id: string, name: string) =>
	publisherAccountRows("me", "upload-post", "conn", [{ platform, externalAccountId: id, displayName: name } as Parameters<typeof publisherAccountRows>[3][number]], "2026-12-28T00:00:00Z")[0];

test("typed accounts are kept once, cannot be posted to, and one that is connected already is not added", async () => {
	const db = fakeTables({ [TABLE]: [{ id: "c1", ...uploadPost("tiktok", "jane", "Jane") }] });
	const accounts = [typed("@jane", "instagram"), typed("https://instagram.com/JANE"), typed("tiktok.com/@jane")];
	await saveTypedAccounts(db.client, "me", accounts);
	await saveTypedAccounts(db.client, "me", accounts);
	const rows = db.tables[TABLE].filter((r) => r.ghl_location_id === TYPED_LOCATION);
	assert.deepEqual(rows.map((r) => [r.platform, r.publisher, r.hosting]), [["instagram", NO_PUBLISHER, "own"]]);
	const ability = postingAbility({ publisher: NO_PUBLISHER, platform: "instagram", hosting: "own", needsReconnect: false }, { env: {} });
	assert.equal(ability.canPost, false);
	assert.match(ability.reason ?? "", /HighLevel or Upload-Post/);
});

test("connecting an account removes the typed copy of it, and nobody else's", async () => {
	const db = fakeTables({ [TABLE]: [] });
	await saveTypedAccounts(db.client, "me", [typed("@jane", "x"), typed("@jane", "instagram")]);
	await saveTypedAccounts(db.client, "friend", [typed("@jane", "x")]);
	db.tables[TABLE].push({ id: "c1", ...uploadPost("twitter", "jane", "Jane D") });
	await dropTypedTwins(db.client, "me");
	assert.deepEqual(
		db.tables[TABLE].map((r) => [r.user_id, r.platform, r.publisher]),
		[["me", "instagram", NO_PUBLISHER], ["friend", "x", NO_PUBLISHER], ["me", "x", "upload-post"]],
	);
});

test("a name that only resembles the handle is not the same account", () => {
	const connected = { platform: "instagram", display_name: "Jane Doe", profile_url: null, external_account_id: "17841400000" };
	assert.equal(isTypedTwin({ platform: "instagram", handle: "jane" }, connected), false);
	assert.equal(isTypedTwin({ platform: "instagram", handle: "Jane" }, { ...connected, profile_url: "https://instagram.com/jane" }), true);
	assert.equal(isTypedTwin({ platform: "tiktok", handle: "jane" }, { ...connected, profile_url: "https://instagram.com/jane" }), false);
});

const field = (fields: ReturnType<typeof accountFields>, key: string) => fields.find((f) => f.key === key);

test("each platform is one contact field: addresses joined, a name where there is none, whole addresses only, empty to clear", () => {
	const fields = accountFields([
		{ platform: "instagram", profile_url: "https://www.instagram.com/jane", display_name: "Jane" },
		{ platform: "instagram", profile_url: "https://www.instagram.com/shop", display_name: "Shop" },
		{ platform: "twitter", profile_url: null, display_name: "Jane on X" },
		...Array.from({ length: 40 }, (_, i) => ({ platform: "tiktok", profile_url: `https://www.tiktok.com/@client-${i}`, display_name: null })),
	]);
	assert.equal(fields.length, PROFILE_PLATFORMS.length);
	assert.deepEqual(field(fields, "instagram_profile"), { name: "Instagram profile", key: "instagram_profile", value: "https://www.instagram.com/jane, https://www.instagram.com/shop" });
	assert.equal(field(fields, "x_profile")?.value, "Jane on X");
	assert.equal(field(fields, "youtube_profile")?.value, "");
	const tiktok = field(fields, "tiktok_profile")?.value ?? "";
	assert.ok(tiktok.length <= 500 && /@client-\d+$/.test(tiktok));
	// HighLevel makes a field's key from its name: the two must agree.
	for (const f of fields) assert.equal(f.key, f.name.toLowerCase().replace(/ /g, "_"));
});

test("the lists hear a person's own accounts, never another's, and with their newsletter answer", async () => {
	const db = fakeTables({ users: [{ id: "me", email: "jane@example.com", name: "Jane", email_opt_in: false }], [TABLE]: [], marketing_subscriptions: [] });
	await saveTypedAccounts(db.client, "me", [typed("@jane", "x")]);
	await saveTypedAccounts(db.client, "friend", [typed("@friend", "instagram")]);
	const heard: MarketingEvent[] = [];
	const spy: MarketingProvider = { id: "spy", label: "Spy", configured: () => true, recordsSignUps: false, handle: async (_c, event) => (heard.push(event), null) };
	await announceSocialAccounts(db.client, "me", [spy]);
	const [event] = heard;
	assert.ok(event.type === "social_accounts" && event.newsletter === false);
	assert.deepEqual(event.fields.filter((f) => f.value).map((f) => [f.key, f.value]), [["x_profile", "https://x.com/jane"]]);
});

test("BeeHiiv hears about accounts only from someone who said yes, and HighLevel makes no contact for them", async () => {
	const calls: string[] = [];
	const real = globalThis.fetch;
	globalThis.fetch = (async (url: unknown) => (calls.push(String(url)), new Response("{}"))) as typeof fetch;
	try {
		const db = fakeTables({ users: [{ id: "me", ghl_contact_id: null }] });
		const stored = { user_id: "me", provider: "beehiiv", external_id: "sub_1", status: "active", status_at: null };
		const event = { type: "social_accounts" as const, fields: accountFields([]), newsletter: false };
		await beehiivMarketingProvider.handle({ userId: "me", email: "jane@example.com" }, event, { supabase: db.client, stored });
		await highLevelMarketingProvider.handle({ userId: "me", email: "jane@example.com" }, event, { supabase: db.client, stored: null });
		assert.deepEqual(calls, []);
	} finally {
		globalThis.fetch = real;
	}
});
