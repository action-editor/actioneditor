/**
 * The /api/ghl guards (2026-12-03 review): cross-site writes refused in the
 * middleware, HighLevel's webhook signature checked, no route trusting an
 * account id from the address, no CORS headers left.
 */

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";
import { verifyGhlWebhook } from "../lib/ghl/webhook-signature";
import { isCrossSiteRequest, updateSession } from "../lib/supabase/middleware";

const req = (method: string, path: string, headers: Record<string, string> = {}) =>
	new AppRequest(`https://actioneditor.com${path}`, { method, headers });

test("cross-site: Sec-Fetch-Site decides; else Origin against the host", () => {
	assert.equal(isCrossSiteRequest(req("POST", "/api/ghl/media/delete", { "sec-fetch-site": "cross-site" })), true);
	assert.equal(isCrossSiteRequest(req("POST", "/api/ghl/media/delete", { "sec-fetch-site": "same-origin" })), false);
	assert.equal(isCrossSiteRequest(req("POST", "/api/ghl/media/delete", { "sec-fetch-site": "none" })), false);
	assert.equal(isCrossSiteRequest(req("POST", "/api/ghl/media/delete", { origin: "https://evil.example" })), true);
	assert.equal(isCrossSiteRequest(req("POST", "/api/ghl/media/delete", { origin: "https://actioneditor.com" })), false);
	assert.equal(isCrossSiteRequest(req("POST", "/api/ghl/media/delete", { origin: "null" })), true, "a sandboxed frame");
	assert.equal(isCrossSiteRequest(req("POST", "/api/ghl/media/delete")), false, "no browser headers: a server");
});

test("middleware: another site's write is refused, reads and HighLevel's server calls pass, no CORS headers", async () => {
	const evil = { "sec-fetch-site": "cross-site", origin: "https://evil.example" };
	assert.equal((await updateSession(req("POST", "/api/ghl/media/delete", evil))).status, 403);
	assert.equal((await updateSession(req("DELETE", "/api/ghl/me", evil))).status, 403);
	const read = await updateSession(req("GET", "/api/ghl/me", evil));
	assert.notEqual(read.status, 403);
	assert.equal(read.headers.get("access-control-allow-origin"), null);
	for (const path of ["/api/ghl/webhooks", "/api/ghl/external-auth/token", "/api/ghl/external-auth/refresh"]) {
		assert.notEqual((await updateSession(req("POST", path, evil))).status, 403, path);
	}
	assert.notEqual((await updateSession(req("POST", "/api/ghl/media/delete", { "sec-fetch-site": "same-origin" }))).status, 403);
});

test("webhook signature: Ed25519 over the body as sent, or its compact JSON; anything else refused", () => {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
	const body = '{"type":"UNINSTALL","appId":"a","locationId":"L1"}';
	const sig = sign(null, Buffer.from(body), privateKey).toString("base64");
	assert.equal(verifyGhlWebhook(body, sig, pem), true);
	assert.equal(verifyGhlWebhook('{ "type": "UNINSTALL", "appId": "a", "locationId": "L1" }', sig, pem), true, "same JSON, spaced");
	assert.equal(verifyGhlWebhook(body.replace("L1", "L2"), sig, pem), false, "changed body");
	assert.equal(verifyGhlWebhook(body, null, pem), false, "no signature");
	assert.equal(verifyGhlWebhook(body, "AAAA", pem), false, "short signature");
	assert.equal(verifyGhlWebhook(body, sig), false, "our key is HighLevel's, not this test key");
});

test("routes: the webhook checks the signature, no route takes the account from the address, kick-scheduler gone", () => {
	const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
	assert.match(src("app/api/ghl/webhooks/route.ts"), /verifyGhlWebhook\(raw/);
	assert.match(src("app/api/ghl/locations/list/route.ts"), /readSessionCookie/);
	const select = src("app/api/ghl/auth/select-locations/route.ts");
	assert.equal((select.match(/connectionViewer\(request/g) ?? []).length, 2, "GET and POST both check the viewer");
	assert.doesNotMatch(select, /value="\$\{(?!escapeHtml)/, "every attribute escaped");
	assert.doesNotMatch(src("lib/supabase/middleware.ts"), /Access-Control-Allow-Origin/);
	assert.throws(() => src("app/api/ghl/kick-scheduler/route.ts"));
});
