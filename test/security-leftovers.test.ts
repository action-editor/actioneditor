/**
 * Leftovers of the 2026-12-08 security batch: fixes that sat in files the first pass did not
 * touch. Behaviour where a helper can be called on its own; the source where the fix is a call
 * inside a route or a tool handler.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET ||= "security-leftovers-test-secret";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** The body of one MCP tool, from its `name:` to the next tool's. */
function toolBody(src: string, name: string): string {
	const start = src.indexOf(`name: "${name}"`);
	assert.ok(start >= 0, `tool ${name} not found`);
	const next = src.indexOf('\n\t\tname: "', start + 1);
	return src.slice(start, next < 0 ? undefined : next);
}

test("1. the AWS GPU link hands a machine this install's own origin, never a built-in host", () => {
	const src = read("app/api/worker/aws-gpu-link/route.ts");
	assert.doesNotMatch(src, /contentrewardsai\.com/);
	assert.match(src, /appOrigin\(\{ worker: true, httpsOnly: true, request: req \}\)/);
	// The other two links already used the install's origin.
	assert.match(read("app/api/worker/own-cloud-link/route.ts"), /ownCloudAppBaseUrl\(\)/);
	assert.doesNotMatch(read("app/api/worker/desktop-gpu-link/route.ts"), /contentrewardsai\.com/);
});

test("1. appOrigin: env first, the request only as a last resort, https only for machines", async () => {
	const { appOrigin } = await import("../lib/site/app-origin");
	const request = { url: "https://self.test/api/worker/aws-gpu-link", headers: new Headers() };
	assert.equal(appOrigin({ env: {}, worker: true, httpsOnly: true, request }), "https://self.test");
	assert.equal(
		appOrigin({ env: { WORKER_APP_BASE_URL: "https://boxes.test/x" }, worker: true, httpsOnly: true, request }),
		"https://boxes.test",
	);
	assert.equal(appOrigin({ env: { PUBLIC_APP_URL: "http://plain.test" }, worker: true, httpsOnly: true }), null);
});

test("2. MCP pipeline writers that can add a template check it is one the caller may reach", () => {
	const src = read("lib/mcp/tools/pipelines.ts");
	assert.match(src, /foreignTemplateIds\(ctx\.supabase, \{/);
	for (const name of ["pipeline_update_setting", "pipeline_set_template_group", "pipeline_set_generate_section"]) {
		const body = toolBody(src, name);
		assert.match(body, /const membership = await assertOr\(ctx, pipelineId, "editor"\)/, name);
		const check = body.indexOf("await assertTemplateRefs(");
		const write = body.indexOf('.from("pipeline_configs")\n\t\t\t\t.update(');
		assert.ok(check > 0 && write > check, `${name}: checked before the write`);
	}
});

test("3. viewers do not read ingest tokens through MCP", async () => {
	const src = read("lib/mcp/tools/pipelines.ts");
	for (const name of ["pipeline_list", "pipeline_get", "pipeline_get_settings"]) {
		assert.match(toolBody(src, name), /withoutIngestTokens\(/, name);
	}
	const { withoutIngestTokens } = await import("../lib/bulk-generate/merge-ingest");
	const out = withoutIngestTokens({
		bulkGenerate: { ingestToken: "root", groups: [{ id: "g", ingestToken: "grp", name: "G" }] },
	}) as { bulkGenerate: { ingestToken?: string; groups: Array<{ ingestToken?: string; name: string }> } };
	assert.equal(out.bulkGenerate.ingestToken, undefined);
	assert.equal(out.bulkGenerate.groups[0].ingestToken, undefined);
	assert.equal(out.bulkGenerate.groups[0].name, "G");
});

test("4. source tools treat only this install's storage as ours", () => {
	const src = read("lib/mcp/tools/sources.ts");
	assert.doesNotMatch(src, /isSupabaseUrl\(/);
	assert.equal((src.match(/isOwnSupabaseStorageUrl\(/g) ?? []).length, 3);
});

test("5. MCP set writers check the walker avatar and placed models like the HTTP route", () => {
	const src = read("lib/mcp/tools/sets.ts");
	const update = toolBody(src, "set_update");
	assert.match(update, /assertModelRefsUsable\(ctx\.supabase, ctx\.userId, \[\{ kind: "avatar", refId: walker \}\]\)/);
	const place = toolBody(src, "set_place_object");
	const check = place.indexOf("assertModelRefsUsable(");
	assert.ok(check > 0 && place.indexOf("persistSetGraph(") > check, "checked before the save");
	assert.match(place, /placementRefs\(m\.set\.placements\)/);
});

test("6. share lists show an address only where memberEmailShown allows it", () => {
	for (const file of [
		"app/api/product-lab/offers/[offerId]/shares/route.ts",
		"app/api/inspiration/libraries/[id]/shares/route.ts",
		"app/api/sets/shares/route.ts",
		"lib/product-lab/access.ts",
		"lib/mcp/tools/pipelines.ts",
	]) {
		const src = read(file);
		assert.match(src, /memberEmailShown\(/, file);
		assert.doesNotMatch(src, /email: u\?\.email \?\? null/, file);
		assert.doesNotMatch(src, /user_email: u\?\.email \?\? null/, file);
	}
	assert.equal((read("lib/mcp/tools/product-lab.ts").match(/listOfferShares\(ctx\.supabase, membership\.offerId, ctx\.userId\)/g) ?? []).length, 2);
	// A library row names any file id it likes: its URL counts only for the file's owner.
	const access = read("lib/media/access.ts");
	assert.match(access, /select\("source_id, url, user_id, owner_user_id"\)/);
	assert.match(access, /owners\?\.has\(row\.user_id as string\) && !owners\?\.has\(row\.owner_user_id as string\)/);
});

test("7a. trading a short or box session keeps its end; a full sign-in is renewed", async () => {
	const { activeUserProof, sessionExpToKeep, signActiveUserGrant } = await import("../lib/ghl/active-user");
	const { signSessionCookie, readSessionCookiePayload } = await import("../lib/ghl/sso");
	const now = Date.now();

	const full = signSessionCookie("u1");
	const fullProof = activeUserProof({ userId: "u1", cookieValue: full, now });
	assert.deepEqual(fullProof, { kind: "session", fromBox: false });

	const short = signSessionCookie("u1", { fromBox: true, lifetimeSeconds: 2 * 3600 });
	const shortPayload = readSessionCookiePayload(short);
	const shortProof = activeUserProof({ userId: "u1", cookieValue: short, now });
	assert.equal(shortProof?.kind, "session");
	assert.equal(shortProof && "sessionExp" in shortProof ? shortProof.sessionExp : null, shortPayload?.exp);
	assert.equal(shortProof?.fromBox, true);

	// A box's 30-day cookie keeps its end too.
	const box = signSessionCookie("u1", { fromBox: true });
	assert.equal(sessionExpToKeep(readSessionCookiePayload(box)), readSessionCookiePayload(box)?.exp);
	assert.equal(sessionExpToKeep(readSessionCookiePayload(full)), undefined);

	// Through the popup's grant: the grant carries the end and runs out no later.
	const sessionExp = now + 60_000;
	const grant = signActiveUserGrant("u1", { sessionExp, now });
	assert.ok(grant);
	const viaGrant = activeUserProof({ userId: "u1", grant, now });
	assert.equal(viaGrant?.kind, "grant");
	assert.equal(viaGrant && "sessionExp" in viaGrant ? viaGrant.sessionExp : null, sessionExp);
	assert.equal(activeUserProof({ userId: "u1", grant, now: sessionExp + 1 }), null);
	assert.equal(signActiveUserGrant("u1", { sessionExp: now - 1, now }), null);
	// A full sign-in's grant has no end of its own.
	const plain = activeUserProof({ userId: "u1", grant: signActiveUserGrant("u1", { now }), now });
	assert.deepEqual(plain, { kind: "grant", fromBox: false });

	const route = read("app/api/ghl/set-active-user/route.ts");
	assert.match(route, /signSessionCookie\(userId, \{ fromBox: proof\.fromBox, lifetimeSeconds \}\)/);
	assert.match(read("app/(embeds)/ext/signed-in/route.ts"), /sessionExp: sessionExpToKeep\(session\)/);
});

test("7b. only a full, non-box sign-in mints recorder and OBS links", async () => {
	const { sessionMayMintLinks } = await import("../lib/auth/link-session");
	const { signSessionCookie } = await import("../lib/ghl/sso");
	assert.equal(sessionMayMintLinks(signSessionCookie("u1")), true);
	assert.equal(sessionMayMintLinks(signSessionCookie("u1", { lifetimeSeconds: 7200 })), false);
	assert.equal(sessionMayMintLinks(signSessionCookie("u1", { fromBox: true })), false);
	assert.equal(sessionMayMintLinks(null), false);
	assert.equal(sessionMayMintLinks("not-a-cookie"), false);

	const recorder = read("app/api/recorder/token/route.ts");
	assert.match(recorder, /if \(!sessionMayMintLinks\(cookieValue\)\) \{\n\t\treturn Response\.json\(\{ error: "Forbidden" \}, \{ status: 403 \}\);/);
	const playlists = read("app/api/livestream-playlists/route.ts");
	assert.match(playlists, /body\.mintObs === true && !sessionMayMintLinks\(/);
});

test("8. the tour limiter keys on the platform's client address, not the caller's first hop", () => {
	const src = read("app/api/sets/[setId]/tour/route.ts");
	assert.match(src, /clientIp\(request\.headers\)/);
	assert.doesNotMatch(src, /x-forwarded-for/);
	assert.doesNotMatch(read("lib/setup/setup-token.ts"), /headers\.get\("x-forwarded-for"\)/);
});

test("9. the HighLevel location picker cannot be framed", () => {
	const src = read("app/api/ghl/auth/select-locations/route.ts");
	assert.match(src, /"X-Frame-Options": "DENY"/);
	assert.match(src, /"Content-Security-Policy": "frame-ancestors 'none'"/);
	assert.equal((src.match(/new Response\(html, \{ headers: HTML_HEADERS \}\)/g) ?? []).length, 2);
});

test("10. the shared location id is told to the database once per instance, errors ignored", async () => {
	const { resetSharedGhlLocationSyncForTests, syncSharedGhlLocationIdOnce } = await import("../lib/site/settings");
	const calls: Array<[string, unknown]> = [];
	const supabase = {
		rpc: async (fn: string, args: unknown) => {
			calls.push([fn, args]);
			throw new Error("function public.sync_shared_ghl_location_id does not exist");
		},
	} as never;
	resetSharedGhlLocationSyncForTests();
	await syncSharedGhlLocationIdOnce(supabase, {});
	assert.equal(calls.length, 0, "no variable: nothing sent");
	await syncSharedGhlLocationIdOnce(supabase, { GHL_SHARED_LOCATION_ID: " loc123 " });
	await syncSharedGhlLocationIdOnce(supabase, { GHL_SHARED_LOCATION_ID: "loc123" });
	assert.deepEqual(calls, [["sync_shared_ghl_location_id", { p_from_env: "loc123" }]]);
	resetSharedGhlLocationSyncForTests();
	assert.match(read("lib/site/settings.ts"), /await syncSharedGhlLocationIdOnce\(supabase\);\n\t\tconst \{ data, error \} = await supabase\.from\(SITE_SETTINGS_TABLE\)/);
});

test("11. the deleted ShotStack test route is gone from the build config and the docs", () => {
	for (const file of ["vite.config.mts", "src/site-rules.ts"]) assert.doesNotMatch(read(file), /shotstack\/test-render/, file);
	assert.doesNotMatch(read("docs/SHOTSTACK_UPLOADPOST_INTEGRATION.md"), /test-render/);
});

test("12. publisher credentials are sealed for their row; an old v1 value still opens", async () => {
	const { openPublisherCredentials, publisherCredentialsAad, sealPublisherCredentials } = await import(
		"../lib/posting/connections"
	);
	const { encryptStoredCredentials } = await import("../lib/storage/connections");
	const aad = publisherCredentialsAad("u1", "upload-post", "acct");
	const sealed = sealPublisherCredentials({ apiKey: "k" }, aad);
	assert.match(sealed, /^v2\./);
	assert.deepEqual(openPublisherCredentials(sealed, aad), { apiKey: "k" });
	assert.throws(() => openPublisherCredentials(sealed, publisherCredentialsAad("u2", "upload-post", "acct")));
	// What the store wrote before: the unbound v1 form.
	const legacy = encryptStoredCredentials({ apiKey: "old" });
	assert.match(legacy, /^v1\./);
	assert.deepEqual(openPublisherCredentials(legacy, aad), { apiKey: "old" });
	assert.doesNotMatch(read("lib/posting/connections.ts"), /encryptStoredCredentials\(/);
});

test("12. own-cloud secrets are sealed for their row; an old v1 value still opens", async () => {
	const { openOwnCloudSecret, sealOwnCloudSecret } = await import("../lib/fleet/own-cloud");
	const { encryptMachineKey } = await import("../lib/gpu/machine-connection");
	const sealed = sealOwnCloudSecret("u1", "runpod", "rp-key");
	assert.match(sealed, /^v2\./);
	assert.equal(openOwnCloudSecret("u1", "runpod", sealed), "rp-key");
	assert.throws(() => openOwnCloudSecret("u2", "runpod", sealed));
	assert.throws(() => openOwnCloudSecret("u1", "modal", sealed));
	assert.equal(openOwnCloudSecret("u1", "modal", encryptMachineKey("old-secret")), "old-secret");
	const route = read("app/api/user/own-cloud/route.ts");
	assert.doesNotMatch(route, /encryptMachineKey/);
	assert.equal((route.match(/sealOwnCloudSecret\(userId, host, /g) ?? []).length, 2);
});
