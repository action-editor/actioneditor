/**
 * POST /api/ghl/auto-link adds the signed-in account to a HighLevel connection, which opens every
 * /api/ghl/* route that authorises on `ghl_connection_users`. A company or location id is not a
 * secret, so the subaccount must come from HighLevel's encrypted SSO payload, never from the body.
 * Next to it: locations/activate takes the account from the session, not the body, and
 * page-context tells nobody about a subaccount on its id alone.
 */
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET ||= "auto-link-test-secret";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** What HighLevel sends its embedded page: OpenSSL "Salted__" AES-256-CBC of the context, in base64. */
function highLevelPayload(context: Record<string, unknown>, secret = process.env.GHL_SHARED_SECRET as string): string {
	const salt = randomBytes(8);
	let material: Buffer = Buffer.alloc(0);
	let last: Buffer = Buffer.alloc(0);
	while (material.length < 48) {
		last = createHash("md5").update(Buffer.concat([last, Buffer.from(secret, "utf8"), salt])).digest();
		material = Buffer.concat([material, last]);
	}
	const cipher = createCipheriv("aes-256-cbc", material.subarray(0, 32), material.subarray(32, 48));
	const body = Buffer.concat([cipher.update(JSON.stringify(context), "utf8"), cipher.final()]);
	return Buffer.concat([Buffer.from("Salted__", "utf8"), salt, body]).toString("base64");
}

test("auto-link: a location or company in the body links nothing", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST } = await import("../app/api/ghl/auto-link/route");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	const cookie = `ae_session=${signSessionCookie("u1")}`;
	const post = (headers: Record<string, string>, body: unknown = {}) =>
		POST(
			new AppRequest("https://app.test/api/ghl/auto-link", {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify(body),
			}),
		);

	assert.equal((await post({}, { locationId: "loc-1" })).status, 401, "not signed in");
	for (const res of [
		await post({ cookie }, { locationId: "loc-1" }),
		await post({ cookie }, { companyId: "co-1", locationId: "loc-1" }),
		await post({ cookie, "x-ghl-sso": "bG9jLTE=" }, { locationId: "loc-1" }),
		await post({ cookie, "x-ghl-sso": highLevelPayload({ activeLocation: "loc-1" }, "someone-else") }),
		await post({ cookie, "x-ghl-sso": highLevelPayload({ userId: "hl-user" }) }),
	]) {
		assert.equal(res.status, 403);
		assert.deepEqual(await res.json(), { error: "proof_required" });
	}

	const src = read("app/api/ghl/auto-link/route.ts");
	// Ids come from HighLevel's payload only; the body is never read.
	assert.doesNotMatch(src, /request\.json\(/);
	assert.match(src, /highLevelSubaccount\(request\.headers\.get\(HIGHLEVEL_SSO_HEADER\), request\.headers\)/);
	assert.match(src, /companyId: vouched\.companyId,\s*locationId: vouched\.locationId,/);
	// It is the only caller of linkUserToGhl.
	assert.match(read("lib/ghl/link.ts"), /never ids a client sent/);
});

test("auto-link: the settings page sends HighLevel's payload, not ids from its address", () => {
	const page = read("app/(embeds)/ext/settings/page.tsx");
	const call = page.slice(page.indexOf('fetch("/api/ghl/auto-link"'));
	const options = call.slice(0, call.indexOf("});"));
	assert.match(options, /headers: \{ "x-ghl-sso": ghlSsoPayload \}/);
	assert.doesNotMatch(options, /body:/);
	assert.match(page, /if \(!ghlSsoPayload \|\| !unlinkedUserId\) return;/);
	assert.equal(page.match(/fetch\("\/api\/ghl\/auto-link"/g)?.length, 1);
});

test("locations/activate: the account is the session's, never the body's", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { POST } = await import("../app/api/ghl/locations/activate/route");
	const res = await POST(
		new AppRequest("https://app.test/api/ghl/locations/activate", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ userId: "u1", locationId: "loc-1", connectionId: "c1" }),
		}),
	);
	assert.equal(res.status, 401);

	const src = read("app/api/ghl/locations/activate/route.ts");
	assert.match(src, /const userId = readSessionCookie\(request\.cookies\.get\(SESSION_COOKIE\)\?\.value\);/);
	assert.doesNotMatch(src, /body\.userId|\{ userId, locationId, connectionId \} = body/);
	assert.match(src, /\.eq\("connection_id", connectionId\)\s*\.eq\("user_id", userId\)/);
	assert.doesNotMatch(read("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx"), /JSON\.stringify\(\{\s*userId,\s*locationId: loc\.id/);
});

test("page-context: a location id alone says nothing about the subaccount", async () => {
	const { AppRequest } = await import("@/src/web/http");
	const { GET } = await import("../app/api/ghl/page-context/route");
	const get = (query: string, headers: Record<string, string> = {}) =>
		GET(new AppRequest(`https://app.test/api/ghl/page-context?${query}`, { headers }));

	for (const res of [
		await get("locationId=loc-1"),
		await get("companyId=co-1"),
		await get("locationId=loc-1", { "x-ghl-sso": "bG9jLTE=" }),
		await get("locationId=loc-1", { "x-ghl-sso": highLevelPayload({ activeLocation: "loc-1" }, "someone-else") }),
	]) {
		assert.equal(res.status, 403);
		assert.deepEqual(await res.json(), { error: "proof_required" });
	}

	const src = read("app/api/ghl/page-context/route.ts");
	assert.match(
		src,
		/if \(!sessionUserId \|\| !\(await linkedToSubaccount\(sessionUserId, companyId, locationId\)\)\) \{\s*return Response\.json\(\{ error: "proof_required" \}, \{ status: 403 \}\);/,
	);
	assert.ok(src.indexOf("linkedToSubaccount(sessionUserId") < src.indexOf("const supabase = getServiceSupabase()"));
	// An account not linked here does not learn the subaccount's name or reauth state either.
	assert.match(src, /locationName: viaHighLevel \? locationName : null,\s*activation: viaHighLevel \? activation : null,/);
});
