/**
 * lib/site/app-origin.ts: the install's own public origin, never a guessed one.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AppOriginUnsetError, appOrigin, requireAppOrigin } from "../lib/site/app-origin";
import { avatarInviteUrl } from "../lib/avatar/invites";
import { ownCloudAppBaseUrl } from "../lib/fleet/own-cloud";
import { toolServerRedirectUrl } from "../lib/tool-servers/service";

const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

test("nothing set: no origin, and requireAppOrigin names the variable", () => {
	assert.equal(appOrigin({ env: {} }), null);
	assert.throws(() => requireAppOrigin({ env: {} }, "Share links"), (e: unknown) => {
		assert.ok(e instanceof AppOriginUnsetError);
		assert.match((e as Error).message, /PUBLIC_APP_URL/);
		assert.match((e as Error).message, /Share links/);
		return true;
	});
});

test("order: PUBLIC_APP_URL, PUBLIC_SITE_URL, Vercel's production address, the request", () => {
	const request = { url: "https://req.example.org/api/x", headers: new Headers() };
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "https://a.example.com/", PUBLIC_SITE_URL: "https://b.example.com" } }), "https://a.example.com");
	assert.equal(appOrigin({ env: { PUBLIC_SITE_URL: "https://b.example.com/path" } }), "https://b.example.com");
	assert.equal(appOrigin({ env: { VERCEL_PROJECT_PRODUCTION_URL: "c.example.com" } }), "https://c.example.com");
	assert.equal(appOrigin({ env: {}, request }), "https://req.example.org");
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "https://a.example.com" }, request }), "https://a.example.com");
});

test("worker: WORKER_APP_BASE_URL first; httpsOnly drops http and junk", () => {
	const env = { WORKER_APP_BASE_URL: "https://boxes.example.com", PUBLIC_APP_URL: "https://a.example.com" };
	assert.equal(appOrigin({ env, worker: true }), "https://boxes.example.com");
	assert.equal(appOrigin({ env }), "https://a.example.com");
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "http://localhost:3000" } }), "http://localhost:3000");
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "http://localhost:3000" }, httpsOnly: true }), null);
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "not a url at all" } }), null);
});

test("callers use the install's address and refuse without one", () => {
	assert.equal(avatarInviteUrl("tok", { PUBLIC_APP_URL: "https://mine.example.com" }), "https://mine.example.com/avatar-invite/tok");
	assert.throws(() => avatarInviteUrl("tok", {}), AppOriginUnsetError);
	assert.equal(
		toolServerRedirectUrl({ PUBLIC_APP_URL: "https://mine.example.com" }),
		"https://mine.example.com/api/user/tool-servers/oauth/callback",
	);
	assert.throws(() => toolServerRedirectUrl({}), AppOriginUnsetError);
	assert.equal(ownCloudAppBaseUrl({ WORKER_APP_BASE_URL: "https://boxes.example.com" }), "https://boxes.example.com");
	assert.throws(() => ownCloudAppBaseUrl({}), AppOriginUnsetError);
	assert.throws(() => ownCloudAppBaseUrl({ PUBLIC_APP_URL: "http://plain.example.com" }), AppOriginUnsetError);
});

test("no runtime fallback to the operator's own hosts in the files that build outbound links", () => {
	for (const rel of [
		"lib/share/links.ts",
		"integrations/s3/account-store.ts",
		"lib/storage/output-destination.ts",
		"lib/posting/connect-link.ts",
		"lib/avatar/invites.ts",
		"lib/tool-servers/service.ts",
		"lib/generators/external-job.ts",
		"lib/mcp/tools/links.ts",
		"lib/mcp/tools/accounts.ts",
		"lib/mcp/tools/handoff.ts",
		"lib/fleet/own-cloud.ts",
		"lib/fleet/ops.ts",
		"lib/payments/prepaid-reminder.ts",
		"app/api/social-connections/route.ts",
		"app/api/cron/fleet-rerent/route.ts",
	]) {
		assert.doesNotMatch(read(rel), /https:\/\/(www\.)?(actioneditor|contentrewardsai|extensiblecontent|extendcontent)\.com/, rel);
	}
});

test("the shared HighLevel location is never written into runtime code", () => {
	for (const rel of [
		"lib/ghl/shared-location.ts",
		"lib/pipeline/selected-files.ts",
		"lib/ghl/index.ts",
		"app/api/ghl/locations/mine/route.ts",
		"packages/actioneditor-editor/editor/SocialAccountsPanel.tsx",
	]) {
		assert.doesNotMatch(read(rel), /testSharedLocation01/, rel);
	}
});
