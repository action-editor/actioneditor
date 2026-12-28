/**
 * Connecting a social account on the shared HighLevel location for someone
 * else (/connect/<token>): the owner is named by a signed, expiring token, never
 * by an account id in the address or the body; an OAuth accountId someone else
 * already saved is refused unless they shared it; the popup's error page
 * escapes what it shows; pages only listen to the popup they opened.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fakeTables } from "./helpers/fake-tables";

process.env.GHL_SHARED_SECRET ||= "test-secret-for-social-connect";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("a connect token names its owner and cannot be forged, edited, reused for someone else or kept past expiry", async () => {
	const { mintSocialConnectToken, readSocialConnectToken, socialConnectUrl, SOCIAL_CONNECT_TOKEN_TTL_MS } = await import(
		"../lib/posting/connect-token"
	);
	const now = Date.parse("2026-12-08T12:00:00Z");
	const token = mintSocialConnectToken("owner-1", { now });
	assert.match(token, /^sc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, "path-safe");
	assert.deepEqual(readSocialConnectToken(token, now + 1000), { ownerId: "owner-1", exp: now + SOCIAL_CONNECT_TOKEN_TTL_MS });
	assert.deepEqual(readSocialConnectToken(encodeURIComponent(token), now)?.ownerId, "owner-1", "still encoded from a path");
	assert.notEqual(mintSocialConnectToken("owner-1", { now }), token, "two links differ");

	// Expired.
	assert.equal(readSocialConnectToken(token, now + SOCIAL_CONNECT_TOKEN_TTL_MS + 1), null);
	// A longer life than the cap cannot be asked for.
	const long = mintSocialConnectToken("owner-1", { now, ttlMs: 365 * 24 * 3600 * 1000 });
	assert.equal(readSocialConnectToken(long, now + SOCIAL_CONNECT_TOKEN_TTL_MS + 1), null);

	// Edited: someone else's id swapped into the body, signature kept.
	const [prefix, body, sig] = token.split(".");
	const claims = JSON.parse(Buffer.from(body, "base64url").toString());
	const swapped = Buffer.from(JSON.stringify({ ...claims, u: "victim" })).toString("base64url");
	assert.equal(readSocialConnectToken(`${prefix}.${swapped}.${sig}`, now), null, "wrong owner");
	const later = Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 1e12 })).toString("base64url");
	assert.equal(readSocialConnectToken(`${prefix}.${later}.${sig}`, now), null, "expiry pushed out");

	// Forged: signed with the shared secret itself (as signState and the session cookie are).
	const forgedSig = createHmac("sha256", process.env.GHL_SHARED_SECRET as string).update(`sc1.${swapped}`).digest("base64url");
	assert.equal(readSocialConnectToken(`sc1.${swapped}.${forgedSig}`, now), null, "plain-secret signature");
	const { signState } = await import("../lib/ghl/sso");
	const stateBlob = signState({ p: "social-connect", u: "victim", exp: now + 1e9, n: "x" });
	assert.equal(readSocialConnectToken(stateBlob, now), null, "a signState blob is not a connect token");
	assert.equal(readSocialConnectToken(`sc1.${stateBlob}`, now), null);

	// A bare account id (the old /connect/<user id> links) and junk.
	for (const junk of ["owner-1", "", "sc1..", "sc1.a.b", "sc1.%E0%A4%A.x", null, undefined]) {
		assert.equal(readSocialConnectToken(junk as string, now), null, String(junk));
	}

	// Without the secret nothing verifies and nothing is minted.
	const secret = process.env.GHL_SHARED_SECRET;
	delete process.env.GHL_SHARED_SECRET;
	try {
		assert.equal(readSocialConnectToken(token, now), null);
		assert.throws(() => mintSocialConnectToken("owner-1"));
	} finally {
		process.env.GHL_SHARED_SECRET = secret;
	}

	const url = socialConnectUrl("owner-1", "https://www.actioneditor.com/");
	assert.match(url, /^https:\/\/www\.actioneditor\.com\/connect\/sc1\./);
	assert.equal(readSocialConnectToken(url.split("/connect/")[1])?.ownerId, "owner-1");
	assert.ok(!url.includes("owner-1"), "the owner id is not readable in the address as a plain segment");
});

test("without a session, an account id in the body or address names nobody", async () => {
	const { mintSocialConnectToken, resolveConnectOwner } = await import("../lib/posting/connect-token");
	// The old way in: no session, forUserId in the body. There is nothing to read it from any more.
	assert.equal(resolveConnectOwner({ sessionUserId: null }), null);
	assert.equal(resolveConnectOwner({ sessionUserId: null, connectToken: "victim-user-id" }), null);
	assert.equal(resolveConnectOwner({ sessionUserId: null, connectToken: 42 }), null);

	assert.deepEqual(resolveConnectOwner({ sessionUserId: "me" }), { ownerId: "me", via: "session" });
	const token = mintSocialConnectToken("owner-1");
	assert.deepEqual(resolveConnectOwner({ sessionUserId: null, connectToken: token }), { ownerId: "owner-1", via: "token" });
	// On the link's page the link's owner is who it is for, even for a signed-in visitor.
	assert.deepEqual(resolveConnectOwner({ sessionUserId: "visitor", connectToken: token }), { ownerId: "owner-1", via: "token" });
	// A token that does not verify is refused, not swapped for the session.
	assert.equal(resolveConnectOwner({ sessionUserId: "visitor", connectToken: `${token}x` }), null);

	// The routes and pages take the owner from these, and nothing reads forUserId / for_user.
	const post = read("app/api/social-connections/route.ts");
	assert.doesNotMatch(post, /body\.forUserId|forUserId\?:/);
	assert.match(post, /resolveConnectOwner\(\{/);
	assert.match(post, /checkAccountIdClaim\(supabase, \{ ownerId: userId, accountId \}\)/);
	const proxy = read("app/api/social-connections/oauth-proxy/[platform]/route.ts");
	assert.doesNotMatch(proxy, /get\("for_user"\)/);
	assert.match(proxy, /resolveConnectOwner\(\{/);
	const page = read("app/(auth)/connect/[userId]/page.tsx");
	assert.doesNotMatch(page, /forUserId|for_user/);
	assert.match(page, /\?t=\$\{encodeURIComponent\(connectToken\)\}/);
	assert.match(read("src/routes/connect/$userId/route.tsx"), /readSocialConnectToken\(data\.userId\)/);
	// Every place that hands out the link mints a signed one.
	for (const file of ["app/api/social-connections/route.ts", "lib/mcp/tools/accounts.ts", "lib/mcp/tools/handoff.ts"]) {
		const src = read(file);
		assert.match(src, /socialConnectUrl\(/, file);
		assert.doesNotMatch(src, /\/connect\/\$\{encodeURIComponent\((ctx\.)?userId\)\}/, file);
	}
	assert.doesNotMatch(read("app/(embeds)/ext/settings/page.tsx"), /\/connect\/\$\{encodeURIComponent\(u\.userId\)\}/);
});

test("a HighLevel accountId belongs to whoever saved it first, unless they shared it", async () => {
	const { checkAccountIdClaim } = await import("../lib/posting/connect-token");
	const db = fakeTables({
		user_social_connections: [
			{ id: "c-b", user_id: "B", ghl_account_id: "acct-b", ghl_location_id: "LOC" },
			{ id: "c-me", user_id: "me", ghl_account_id: "acct-me", ghl_location_id: "LOC" },
			{ id: "c-c", user_id: "C", ghl_account_id: "acct-shared", ghl_location_id: "LOC" },
			{ id: "c-d", user_id: "D", ghl_account_id: "acct-two", ghl_location_id: "LOC" },
			{ id: "c-e", user_id: "E", ghl_account_id: "acct-two", ghl_location_id: null },
		],
		social_connection_shares: [
			{ connection_id: "c-c", user_id: "me" },
			{ connection_id: "c-d", user_id: "me" },
		],
	});
	const claim = (accountId: string, ownerId = "me") => checkAccountIdClaim(db.client, { ownerId, accountId });
	assert.deepEqual(await claim("acct-new"), { ok: true }, "nobody has it yet");
	assert.deepEqual(await claim("acct-me"), { ok: true }, "my own (phase 2, a second page)");
	const refused = await claim("acct-b");
	assert.equal(refused.ok, false, "B's account, posted by me");
	assert.equal(refused.ok === false && refused.reason, "claimed");
	assert.deepEqual(await claim("acct-shared"), { ok: true }, "C shared it with me");
	assert.equal((await claim("acct-two")).ok, false, "D shared it, E (an older row with no location) did not");
	assert.deepEqual(await claim("acct-b", "B"), { ok: true }, "B itself");
});

test("other people's HighLevel account ids are not listed", () => {
	const route = read("app/api/social-connections/route.ts");
	assert.match(route, /if \(!mine\) delete rest\.ghl_account_id;/);
	assert.match(read("lib/mcp/tools/accounts.ts"), /if \(owner !== viewerId\) delete rest\.ghl_account_id;/);
});

test("the OAuth popup's error page escapes what it shows and checks the platform first", async () => {
	const { escapeHtml, oauthPopupErrorPage, OAUTH_POPUP_ERROR_HEADERS } = await import("../lib/posting/oauth-popup-page");
	assert.equal(escapeHtml(`<img src=x onerror="alert(1)">'&\``), "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;&#39;&amp;&#96;");
	const html = oauthPopupErrorPage("<script>t()</script>", `"><script>alert(document.cookie)</script>`);
	assert.ok(!html.includes("<script>"), "no script from the input");
	assert.match(html, /&lt;script&gt;alert\(document\.cookie\)&lt;\/script&gt;/);
	assert.match(html, /<title>&lt;script&gt;t\(\)&lt;\/script&gt;<\/title>/);
	assert.match(OAUTH_POPUP_ERROR_HEADERS["Content-Type"], /^text\/html/);
	assert.equal(OAUTH_POPUP_ERROR_HEADERS["X-Content-Type-Options"], "nosniff");

	const { isSocialConnectPlatform } = await import("../lib/posting/connect-token");
	assert.equal(isSocialConnectPlatform("tiktok"), true);
	for (const bad of ["<script>", "Facebook", "x", "", undefined]) assert.equal(isSocialConnectPlatform(bad), false, String(bad));

	const proxy = read("app/api/social-connections/oauth-proxy/[platform]/route.ts");
	assert.match(proxy, /if \(!isSocialConnectPlatform\(platform\)\)/);
	assert.doesNotMatch(proxy, /\$\{platform\}/, "the address's platform is never written into a page");
	assert.doesNotMatch(proxy, /function errorPage/);
	assert.doesNotMatch(proxy, /"Content-Type": "text\/html" \}/, "every error page goes out with the page headers");
});

test("pages act only on messages from the popup they opened, from our origin or HighLevel's", async () => {
	const { isTrustedSocialOAuthOrigin, socialOAuthMessage } = await import("../lib/posting/oauth-message");
	const own = "https://www.actioneditor.com";
	const popup = { name: "popup" };
	const data = { page: "social_media_posting", actionType: "close", platform: "tiktok", accountId: "a1" };
	assert.deepEqual(socialOAuthMessage({ data, origin: "https://services.leadconnectorhq.com", source: popup as never }, popup, own), data);
	assert.deepEqual(socialOAuthMessage({ data, origin: own, source: popup as never }, popup, own), data);
	assert.equal(socialOAuthMessage({ data, origin: own, source: { other: true } as never }, popup, own), null, "another window");
	assert.equal(socialOAuthMessage({ data, origin: own, source: null }, null, own), null, "no popup opened");
	assert.equal(socialOAuthMessage({ data, origin: "https://evil.example", source: popup as never }, popup, own), null);
	assert.equal(socialOAuthMessage({ data: { page: "other" }, origin: own, source: popup as never }, popup, own), null);
	assert.equal(socialOAuthMessage({ data: "social_media_posting", origin: own, source: popup as never }, popup, own), null);

	assert.equal(isTrustedSocialOAuthOrigin("https://app.gohighlevel.com", own), true);
	assert.equal(isTrustedSocialOAuthOrigin("https://leadconnectorhq.com", own), true);
	for (const bad of ["https://leadconnectorhq.com.evil.com", "https://evilleadconnectorhq.com", "http://services.leadconnectorhq.com", "null", ""]) {
		assert.equal(isTrustedSocialOAuthOrigin(bad, own), false, bad);
	}

	for (const file of [
		"app/(auth)/connect/[userId]/page.tsx",
		"app/(auth)/connect/own/[token]/connect-own-buttons.tsx",
		"app/(embeds)/ext/settings/page.tsx",
	]) {
		const src = read(file);
		assert.match(src, /socialOAuthMessage\(e, /, file);
		assert.doesNotMatch(src, /\.page !== "social_media_posting"|\.page === "social_media_posting"/, file);
	}
});

test("the address a connect link for a person's own service gives has a page", () => {
	// connectLinkUrl() makes /connect/own/<token>; without this route the link is "page not found".
	assert.match(read("lib/posting/connect-link.ts"), /\/connect\/own\/\$\{encodeURIComponent\(token\)\}/);
	const route = read("src/routes/connect/own.$token.tsx");
	assert.match(route, /createFileRoute\("\/connect\/own\/\$token"\)/);
	assert.match(route, /readConnectLinkToken\(/);
	assert.match(route, /importAfterConnect\(/);
	assert.match(read("src/routeTree.gen.ts"), /routes\/connect\/own\.\$token/);
});

test("a connect link's HighLevel sign-in is finished: the channel behind the account id is added to the location", async () => {
	const { extractAllProfiles } = await import("../lib/ghl/social-profiles");
	// One YouTube channel: attached without asking.
	const one = extractAllProfiles("youtube", { results: { accounts: [{ id: "UC123", name: "My Channel", avatar: "a.png" }] } });
	assert.equal(one.length, 1);
	assert.deepEqual([one[0].originId, one[0].attachType, one[0].name], ["UC123", "account", "My Channel"]);
	// Facebook pages: several, so the page asks which.
	const many = extractAllProfiles("facebook", { results: { pages: [{ id: "1", name: "A" }, { id: "2", name: "B", isConnected: true }] } });
	assert.deepEqual(many.map((p) => [p.originId, p.attachType, p.isConnected]), [["1", "page", false], ["2", "page", true]]);
	assert.deepEqual(extractAllProfiles("youtube", { results: {} }), []);

	// The sign-in window's message carries the account id; the page sends it on instead of only reloading.
	const buttons = read("app/(auth)/connect/own/[token]/connect-own-buttons.tsx");
	assert.match(buttons, /method: "POST"/);
	assert.match(buttons, /JSON\.stringify\(\{ platform, accountId, reconnectAccounts, selectedOriginId \}\)/);
	assert.match(buttons, /needsSelection/);

	const route = read("app/api/posting/connect-link/[token]/route.ts");
	assert.match(route, /export async function POST\(/);
	assert.match(route, /readConnectLinkToken\(token\)/);
	assert.match(route, /attachAfterConnect\(target, /);
	assert.match(read("src/routes/api/posting/connect-link/$token/index.ts"), /\["GET","POST"\]/);

	// HighLevel reads the choices and attaches with the owner's own location and its token.
	const hl = read("integrations/highlevel/connect.ts");
	const attach = hl.slice(hl.indexOf("async attachAccount("), hl.indexOf("async importWorkspace("));
	assert.match(attach, /ownHighLevelLocations\(supabase, ctx\.userId, \[workspaceId\]\)/);
	assert.match(attach, /social-media-posting\/oauth\/\$\{encodeURIComponent\(workspaceId\)\}\/\$\{encodeURIComponent\(as\)\}\/accounts\/\$\{encodeURIComponent\(accountId\)\}/);
	assert.match(attach, /doFetch\(accountsUrl\(signedInAs\), \{ headers \}\)/, "read under the id the sign-in ended with");
	assert.match(attach, /doFetch\(accountsUrl\(platform\), \{\s*method: "POST"/, "attached under ours");
	assert.match(attach, /method: "POST"/);
	assert.match(attach, /needsSelection: true/);
});

test("linking HighLevel asks for the permissions that adding a social account needs", () => {
	// HighLevel answers 401 to the accounts read and the attach without these two.
	const start = read("app/api/ghl/auth/start/route.ts");
	assert.match(start, /socialplanner\/oauth\.readonly/);
	assert.match(start, /socialplanner\/oauth\.write/);
	// A location linked before then says so, instead of a bare status code.
	assert.match(read("integrations/highlevel/connect.ts"), /listRes\.status === 401[\s\S]*NEEDS_RELINK/);
});

test("a TikTok sign-in that HighLevel ends as tiktok-business is attached as TikTok", async () => {
	const { extractAllProfiles, signInPlatform } = await import("../lib/ghl/social-profiles");
	assert.deepEqual(signInPlatform("tiktok-business"), { platform: "tiktok", signedInAs: "tiktok-business" });
	assert.deepEqual(signInPlatform("YouTube"), { platform: "youtube", signedInAs: "youtube" });
	const profile = (type: string) => extractAllProfiles("tiktok", { results: { profile: [{ id: "7", name: "Me", username: "me", type }] } })[0];
	assert.equal(profile("business").attachType, "business");
	assert.equal(profile("profile").attachType, "profile");

	// Both places that attach read the sign-in under the id it came back with, and attach under ours.
	for (const file of ["integrations/highlevel/connect.ts", "app/api/social-connections/route.ts"]) {
		assert.match(read(file), /const \{ platform, signedInAs \} = signInPlatform\(/, file);
	}
});
