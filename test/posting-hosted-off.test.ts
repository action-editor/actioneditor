/**
 * People post through their own accounts (an Upload-Post key, their own
 * HighLevel) unless the install turns its shared HighLevel location on
 * (lib/posting/hosted.ts, owner's decision 2026-12-01).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { highLevelPublisher } from "../integrations/highlevel";
import { uploadPostPublisher } from "../integrations/upload-post";
import { ghlFetchForPosting } from "../lib/ghl";
import { SHARED_GHL_LOCATION_ID } from "./helpers/shared-location";
import { HOSTED_POSTING_ENDED_CODE, HOSTED_POSTING_ENDED_MESSAGE, hostedPostingEnabled, POSTING_KEYS_PATH } from "../lib/posting/hosted";
import { checkSocialConnectQuota, socialLimitResponse } from "../lib/posting/connect-quota";

// This site's shared HighLevel location, as Action Editor's own sites set it.
process.env.GHL_SHARED_LOCATION_ID = SHARED_GHL_LOCATION_ID;

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

function withEnv<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
	const before = process.env.HIGHLEVEL_HOSTED_POSTING;
	if (value === undefined) delete process.env.HIGHLEVEL_HOSTED_POSTING;
	else process.env.HIGHLEVEL_HOSTED_POSTING = value;
	return run().finally(() => {
		if (before === undefined) delete process.env.HIGHLEVEL_HOSTED_POSTING;
		else process.env.HIGHLEVEL_HOSTED_POSTING = before;
	});
}

test("shared posting is off unless the install sets HIGHLEVEL_HOSTED_POSTING=1", () => {
	assert.equal(hostedPostingEnabled({}), false);
	assert.equal(hostedPostingEnabled({ HIGHLEVEL_HOSTED_POSTING: "0" }), false);
	assert.equal(hostedPostingEnabled({ HIGHLEVEL_HOSTED_POSTING: "true" }), false);
	assert.equal(hostedPostingEnabled({ HIGHLEVEL_HOSTED_POSTING: "1" }), true);
	assert.deepEqual(highLevelPublisher.levels({}), { hosted: false, own: true });
	assert.deepEqual(highLevelPublisher.levels({ HIGHLEVEL_HOSTED_POSTING: "1" }), { hosted: true, own: true });
	assert.deepEqual(uploadPostPublisher.levels({}), { hosted: false, own: true }, "Upload-Post is own keys only, always");
	// The editor, with Settings open at Connections, which holds the posting services.
	assert.equal(POSTING_KEYS_PATH, "/app/media?settings=connections");
	assert.match(read("packages/actioneditor-editor/editor/settings/ConnectionsPanel.tsx"), /<PostingConnections \/>/);
});

test("a new post to the shared location is refused before anything is read or sent", async () => {
	await withEnv(undefined, async () => {
		// No database or token is reached: the refusal comes first.
		const res = await ghlFetchForPosting("u1", SHARED_GHL_LOCATION_ID, `/social-media-posting/${SHARED_GHL_LOCATION_ID}/posts`, {
			method: "POST",
			body: JSON.stringify({ accountIds: ["a"] }),
		});
		assert.equal(res.status, 403);
		const body = (await res.json()) as { code: string; error: string };
		assert.equal(body.code, HOSTED_POSTING_ENDED_CODE);
		assert.equal(body.error, HOSTED_POSTING_ENDED_MESSAGE);
	});
});

test("connecting on the shared location is refused with where to go, not an upgrade prompt", async () => {
	await withEnv(undefined, async () => {
		// biome-ignore lint/suspicious/noExplicitAny: never reached
		const quota = await checkSocialConnectQuota({} as any, "u1", { account: { platform: "youtube", accountId: "abc" } });
		assert.deepEqual(quota, { allowed: false, used: 0, limit: 0, ended: true });
		const res = socialLimitResponse(quota);
		assert.equal(res.status, 403);
		const body = (await res.json()) as Record<string, unknown>;
		assert.equal(body.code, HOSTED_POSTING_ENDED_CODE);
		assert.equal(body.settingsPath, POSTING_KEYS_PATH);
		assert.equal(body.upgrade, undefined);
	});
});

test("every way in to the shared connect flow checks the switch", () => {
	assert.match(read("app/api/social-connections/oauth-proxy/[platform]/route.ts"), /if \(!hostedPostingEnabled\(\)\)/);
	// The shared /connect/<token> page (was app/(auth)/connect/[userId]/layout.tsx).
	assert.match(read("src/routes/connect/$userId/route.tsx"), /if \(!hostedPostingEnabled\(\)\)/, "the /connect/<token> page checks the switch");
	assert.match(read("lib/mcp/tools/handoff.ts"), /if \(!hostedPostingEnabled\(\)\)/);
	assert.match(read("lib/mcp/tools/accounts.ts"), /if \(!hostedPostingEnabled\(\)\)/);
	// Edits and cancels are not create calls, so an earlier post can still be taken back.
	const gate = read("lib/ghl/index.ts");
	assert.ok(gate.indexOf("const creating = isCreatePostCall(path, options);") < gate.indexOf("if (!hostedPostingEnabled())"));
});

test("the message's affiliate addresses become links on the popup page", async () => {
	const { linkParts } = await import("../lib/text/link-parts");
	const { linkedHtml } = await import("../lib/posting/oauth-popup-page");
	const links = linkParts(HOSTED_POSTING_ENDED_MESSAGE).filter((p) => p.kind === "link").map((p) => (p as { href: string }).href);
	assert.deepEqual(links, ["https://upload-post.com/?ref=TDXZ8KPC", "https://www.gohighlevel.com/?fp_ref=actioneditor"]);
	assert.match(HOSTED_POSTING_ENDED_MESSAGE, /affiliate links/);
	const html = linkedHtml(HOSTED_POSTING_ENDED_MESSAGE);
	assert.match(html, /<a href="https:\/\/upload-post\.com\/\?ref=TDXZ8KPC" target="_blank" rel="sponsored noopener noreferrer">/);
	assert.equal(linkedHtml('<b>x</b> see (https://a.test/x).'), '&lt;b&gt;x&lt;/b&gt; see (<a href="https://a.test/x" target="_blank" rel="sponsored noopener noreferrer">https://a.test/x</a>).');
});
