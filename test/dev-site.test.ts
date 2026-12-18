/**
 * Local development against a site (docs/local-development.md): the key, the
 * gateway's forwarding rules and the local server's redirect of its database
 * calls.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DATABASE_UPDATES_OFF, pendingOnSite, runOnSite, SiteDatabaseError } from "../lib/dev-site/database";
import { callerKey, downstreamHeaders, forwardToSupabase, GATEWAY_PATH, gatewayRunsSetupSql, gatewayUpstreamPath, upstreamHeaders } from "../lib/dev-site/gateway";
import { checkDevSiteKey, DEV_SITE_KEY_TTL_MS, mintDevSiteKey, newDevSiteKeyId } from "../lib/dev-site/key";
import { devSiteConfig, devSiteFetch, devSiteTarget } from "../lib/dev-site/local";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import { ALREADY_APPLIED, type Upgrade } from "../lib/setup/upgrades";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
const SECRET = "site-secret";
const NOW = 1_800_000_000_000;

test("a key works only while it is the site's newest, unexpired, and signed by the site", () => {
	const keyId = newDevSiteKeyId();
	const key = mintDevSiteKey({ secret: SECRET, keyId, expiresAt: NOW + DEV_SITE_KEY_TTL_MS });
	assert.match(key, /^aedev_\d+\.[a-f0-9]{32}\.[A-Za-z0-9_-]{43}$/);
	assert.ok(!key.includes(SECRET));
	assert.deepEqual(checkDevSiteKey(key, { secret: SECRET, acceptedKeyId: keyId, now: NOW }), { ok: true, expiresAt: Math.floor((NOW + DEV_SITE_KEY_TTL_MS) / 1000) * 1000 });
	const reason = (k: string | null, o: { secret?: string; acceptedKeyId: string | null; now?: number }) => {
		const r = checkDevSiteKey(k, { secret: o.secret, acceptedKeyId: o.acceptedKeyId, now: o.now ?? NOW });
		return r.ok ? "ok" : r.reason;
	};
	// Off: no accepted key, or a site with no secret.
	assert.equal(reason(key, { secret: SECRET, acceptedKeyId: null }), "off");
	assert.equal(reason(key, { secret: undefined, acceptedKeyId: keyId }), "off");
	// A newer key replaced it.
	assert.equal(reason(key, { secret: SECRET, acceptedKeyId: newDevSiteKeyId() }), "replaced");
	assert.equal(reason(key, { secret: SECRET, acceptedKeyId: keyId, now: NOW + DEV_SITE_KEY_TTL_MS + 1000 }), "expired");
	// Another site's key, a longer life written in, another id written in.
	assert.equal(reason(mintDevSiteKey({ secret: "other", keyId, expiresAt: NOW + 1000 }), { secret: SECRET, acceptedKeyId: keyId }), "signature");
	const [exp, id, sig] = key.slice("aedev_".length).split(".");
	assert.equal(reason(`aedev_${Number(exp) + 999999}.${id}.${sig}`, { secret: SECRET, acceptedKeyId: keyId }), "signature");
	const other = newDevSiteKeyId();
	assert.equal(reason(`aedev_${exp}.${other}.${sig}`, { secret: SECRET, acceptedKeyId: other }), "signature");
	// Many keys, so one whose signature holds "_" or "-" is among them.
	for (let i = 0; i < 200; i++) {
		const k = newDevSiteKeyId();
		assert.equal(reason(mintDevSiteKey({ secret: SECRET, keyId: k, expiresAt: NOW + 1000 }), { secret: SECRET, acceptedKeyId: k }), "ok");
	}
	for (const bad of [null, "", "aedev", "aedev_1.2", "eyJhbGciOi.service.role", `${key}.x`, `aedev_x.${id}.${sig}`]) assert.equal(reason(bad, { secret: SECRET, acceptedKeyId: keyId }), "malformed");
});

test("the settings: off by default, and the key id is an id or nothing", () => {
	assert.equal(SITE_SETTING_DEFAULTS.localDevelopment, false);
	assert.equal(SITE_SETTING_DEFAULTS.localDevelopmentKeyId, null);
	assert.equal(parseSiteSetting("localDevelopment", true), true);
	assert.equal(parseSiteSetting("localDevelopment", "yes"), undefined);
	const id = newDevSiteKeyId();
	assert.equal(parseSiteSetting("localDevelopmentKeyId", id), id);
	assert.equal(parseSiteSetting("localDevelopmentKeyId", null), null);
	assert.equal(parseSiteSetting("localDevelopmentKeyId", "aedev_1.x.y"), undefined);
});

test("the gateway reaches the three Supabase services and nothing else", () => {
	assert.equal(gatewayUpstreamPath(["rest", "v1", "users"]), "rest/v1/users");
	assert.equal(gatewayUpstreamPath(["storage", "v1", "object", "post-media", "a b.mp4"]), "storage/v1/object/post-media/a%20b.mp4");
	assert.equal(gatewayUpstreamPath(["auth", "v1", "admin", "users"]), "auth/v1/admin/users");
	for (const bad of [[], ["rest"], ["functions", "v1", "x"], ["realtime", "v1", "x"], ["rest", "v1", "..", "x"], ["rest", "v1", "a/b"], ["pg", "meta"], ["rest", "v2", "x"]]) {
		assert.equal(gatewayUpstreamPath(bad), null, bad.join("/"));
	}
});

test("the caller's key and cookies never reach Supabase; the site's key goes instead", () => {
	const incoming = new Headers({
		authorization: "Bearer aedev_caller",
		apikey: "aedev_caller",
		cookie: "ae_session=abc",
		host: "www.example.com",
		"content-length": "12",
		"x-forwarded-for": "1.2.3.4",
		"cf-connecting-ip": "1.2.3.4",
		prefer: "return=representation",
		"content-profile": "public",
		range: "0-9",
		"x-upsert": "true",
		"content-type": "application/json",
	});
	const out = upstreamHeaders(incoming, "SERVICE");
	assert.equal(out.get("authorization"), "Bearer SERVICE");
	assert.equal(out.get("apikey"), "SERVICE");
	for (const gone of ["cookie", "host", "content-length", "x-forwarded-for", "cf-connecting-ip"]) assert.equal(out.get(gone), null, gone);
	for (const kept of ["prefer", "content-profile", "range", "x-upsert", "content-type"]) assert.ok(out.get(kept), kept);
	assert.equal(callerKey(incoming), "aedev_caller");
	assert.equal(callerKey(new Headers({ apikey: "k" })), "k");
	assert.equal(callerKey(new Headers()), null);
	const back = downstreamHeaders(new Headers({ "content-encoding": "gzip", "content-length": "9", "set-cookie": "a=b", "access-control-allow-origin": "*", "content-range": "0-9/20", "content-type": "application/json" }));
	for (const gone of ["content-encoding", "content-length", "set-cookie", "access-control-allow-origin"]) assert.equal(back.get(gone), null, gone);
	assert.equal(back.get("content-range"), "0-9/20");
	assert.equal(back.get("cache-control"), "no-store");
});

test("a forwarded call keeps its method, query and body", async () => {
	const seen: { url: string; method: string; auth: string | null; body: string }[] = [];
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		seen.push({
			url: String(input),
			method: init?.method ?? "GET",
			auth: new Headers(init?.headers).get("authorization"),
			body: init?.body ? await new Response(init.body as BodyInit).text() : "",
		});
		return new Response('[{"id":1}]', { status: 201, headers: { "content-type": "application/json", "set-cookie": "x=y" } });
	}) as typeof fetch;
	const request = new Request(`https://site.example${GATEWAY_PATH}/rest/v1/users?select=id&id=eq.1`, {
		method: "POST",
		headers: { authorization: "Bearer aedev_caller", "content-type": "application/json" },
		body: '{"name":"a"}',
	});
	const res = await forwardToSupabase({ request, supabaseUrl: "https://db.example/", serviceKey: "SERVICE", upstreamPath: "rest/v1/users", fetchImpl });
	assert.deepEqual(seen, [{ url: "https://db.example/rest/v1/users?select=id&id=eq.1", method: "POST", auth: "Bearer SERVICE", body: '{"name":"a"}' }]);
	assert.equal(res.status, 201);
	assert.equal(res.headers.get("set-cookie"), null);
	assert.equal(await res.text(), '[{"id":1}]');
});

test("the route: not found while off, the key checked before anything is forwarded, owner-only key making", () => {
	const route = read("app/api/dev-site/gateway/[...path]/route.ts");
	const off = route.indexOf("if (!settings.localDevelopment || !settings.localDevelopmentKeyId)");
	const check = route.indexOf("checkDevSiteKey(callerKey(request.headers)");
	const forward = route.indexOf("forwardToSupabase(");
	assert.ok(off > 0 && off < check && check < forward);
	assert.match(route, /if \(!settings\.localDevelopment \|\| !settings\.localDevelopmentKeyId\) \{\s*return Response\.json\(\{ error: "Not found" \}, \{ status: 404 \}\);/);
	assert.match(route, /if \(!check\.ok\) \{[\s\S]*?status: 401/);
	const keyRoute = read("app/api/site/dev-key/route.ts");
	for (const fn of ["export async function POST", "export async function DELETE"]) {
		const body = keyRoute.slice(keyRoute.indexOf(fn));
		assert.match(body, /^export async function \w+\(request: AppRequest\) \{\s*const owner = await siteOwnerForRequest\(request\);\s*if \(!owner\.ok\) return owner\.response;/);
	}
	assert.match(keyRoute, /if \(!siteSettings\(\)\.localDevelopment\) \{/);
	// The page never sends the key's id back with a save, and switching off ends the key.
	const page = read("app/(workspace)/workspace/settings/site/site-client.tsx");
	assert.match(page, /const \{ localDevelopmentKeyId: _keyId, \.\.\.rest \} = draft;/);
	assert.match(page, /if \(!draft\.localDevelopment\) body\.localDevelopmentKeyId = null;/);
});

test("the local server: only its own database calls go through the site", async () => {
	const key = mintDevSiteKey({ secret: SECRET, keyId: newDevSiteKeyId(), expiresAt: NOW });
	const env = { AE_DEV_SITE: "https://site.example/", AE_DEV_SITE_KEY: key, PUBLIC_SUPABASE_URL: "https://db.example/" };
	const config = devSiteConfig(env);
	assert.deepEqual(config, { site: "https://site.example", key, supabaseUrl: "https://db.example" });
	assert.equal(devSiteConfig({}), null);
	for (const bad of [
		{ ...env, NODE_ENV: "production" },
		{ ...env, AE_DEV_SITE_KEY: undefined },
		{ ...env, AE_DEV_SITE: "http://site.example" },
		{ ...env, AE_DEV_SITE_KEY: "eyJ.service.role" },
		{ ...env, PUBLIC_SUPABASE_URL: "" },
	]) {
		const r = devSiteConfig(bad);
		assert.ok(r && "error" in r, JSON.stringify(bad));
	}
	assert.ok(config && !("error" in config));
	const c = config as Exclude<typeof config, null | { error: string }>;
	const bearer = { authorization: `Bearer ${key}`, apikey: key };
	assert.equal(devSiteTarget("https://db.example/rest/v1/users?select=id", bearer, c), `https://site.example${GATEWAY_PATH}/rest/v1/users?select=id`);
	assert.equal(devSiteTarget("https://db.example/storage/v1/object/x", { authorization: null, apikey: key }, c), `https://site.example${GATEWAY_PATH}/storage/v1/object/x`);
	// The browser's anon key, a person's own token, another host: left alone.
	assert.equal(devSiteTarget("https://db.example/auth/v1/otp", { authorization: "Bearer anon", apikey: "anon" }, c), null);
	assert.equal(devSiteTarget("https://db.example/rest/v1/users", { authorization: "Bearer user-jwt", apikey: key }, c), null);
	assert.equal(devSiteTarget("https://db.example.evil.test/rest/v1/users", bearer, c), null);
	assert.equal(devSiteTarget("https://api.example/v1", bearer, c), null);

	const calls: string[] = [];
	const base = (async (input: RequestInfo | URL) => {
		calls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		return new Response("ok");
	}) as typeof fetch;
	const f = devSiteFetch(base, c);
	await f("https://db.example/rest/v1/a", { headers: bearer });
	await f(new Request("https://db.example/rest/v1/b", { headers: bearer }));
	await f("https://db.example/rest/v1/c", { headers: { apikey: "anon", authorization: "Bearer anon" } });
	await f("https://elsewhere.example/x");
	assert.deepEqual(calls, [
		`https://site.example${GATEWAY_PATH}/rest/v1/a`,
		`https://site.example${GATEWAY_PATH}/rest/v1/b`,
		"https://db.example/rest/v1/c",
		"https://elsewhere.example/x",
	]);
	// Startup installs it before the settings are read.
	const boot = read("src/server.ts");
	assert.match(boot, /import\("@\/lib\/dev-site\/local"\)\.then\(\(\{ installDevSite \}\) => installDevSite\(\)\)/);
	assert.match(boot, /\tawait devSite\(\);\n\tawait storedSettings\(\);\n[^\n]*\n\tawait refreshSiteSettings\(\);/);
});

test("database updates: the setup function is refused unless the owner allowed it, and the page switches it off with the mode", () => {
	assert.equal(SITE_SETTING_DEFAULTS.localDevelopmentDatabase, false);
	assert.equal(parseSiteSetting("localDevelopmentDatabase", true), true);
	assert.equal(parseSiteSetting("localDevelopmentDatabase", 1), undefined);
	for (const path of ["rest/v1/rpc/ae_setup_exec", "rest/v1/rpc/AE_SETUP_EXEC", "rest/v1/rpc/%61e_setup_exec", 'rest/v1/rpc/"ae_setup_exec"', "rest/v1/rpc/ae_setup_exec/x"]) {
		assert.equal(gatewayRunsSetupSql(path.split("/")), true, path);
	}
	for (const path of ["rest/v1/rpc/claim_jobs", "rest/v1/ae_setup_exec", "storage/v1/rpc/ae_setup_exec", "rest/v1/users"]) {
		assert.equal(gatewayRunsSetupSql(path.split("/")), false, path);
	}
	const route = read("app/api/dev-site/gateway/[...path]/route.ts");
	const refuse = route.indexOf("gatewayRunsSetupSql(segments) && !settings.localDevelopmentDatabase");
	assert.ok(refuse > route.indexOf("checkDevSiteKey(") && refuse < route.indexOf("forwardToSupabase("));
	assert.match(route, new RegExp(`code: "${DATABASE_UPDATES_OFF}" \\},\\s*\\{ status: 403 \\}`));
	const page = read("app/(workspace)/workspace/settings/site/site-client.tsx");
	assert.match(page, /if \(!draft\.localDevelopment\) body\.localDevelopmentDatabase = false;/);
	const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
	assert.equal(pkg.scripts["db:push"], "dotenv -e .env.local -- tsx scripts/db-push.ts");
	assert.equal(pkg.scripts["db:migrate"], pkg.scripts["db:push"]);
	assert.match(pkg.scripts["db:reset"] as string, /supabase db reset$/);
});

test("database updates: what is due is read and run through the gateway, in the site's words when it says no", async () => {
	const available: Upgrade[] = [
		{ version: "20270101000000", name: "one", sql: "select 1;" },
		{ version: "20270102000000", name: "two", sql: "select 2;" },
	];
	const calls: { url: string; method: string; auth: string | null; body: string | null }[] = [];
	const site = (answers: Array<[number, unknown]>): typeof fetch =>
		(async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: String(input), method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization"), body: typeof init?.body === "string" ? init.body : null });
			const [status, body] = answers.shift() as [number, unknown];
			return new Response(body === null ? null : JSON.stringify(body), { status });
		}) as typeof fetch;
	const target = (answers: Array<[number, unknown]>) => ({ site: "https://site.example", key: "aedev_k", fetchImpl: site(answers) });

	const due = await pendingOnSite(target([[200, [{ version: "20261231000000", baseline: true }, { version: "20270101000000", baseline: false }]]]), available);
	assert.deepEqual(due.map((u) => u.name), ["two"]);
	assert.deepEqual(calls[0], { url: `https://site.example${GATEWAY_PATH}/rest/v1/ae_schema_versions?select=version,baseline`, method: "GET", auth: "Bearer aedev_k", body: null });
	// No table yet (the database's own 404): everything newer than the floor is due.
	assert.equal((await pendingOnSite(target([[404, { code: "PGRST205", message: "no table" }]]), available)).length, 2);
	// The gateway's own answers.
	await assert.rejects(pendingOnSite(target([[404, { error: "Not found" }]]), available), /local development switched off/);
	await assert.rejects(pendingOnSite(target([[401, { error: "This local development key has expired.", code: "dev_key_expired" }]]), available), /expired/);

	calls.length = 0;
	await runOnSite(target([[204, null]]), available[0] as Upgrade);
	assert.equal(calls[0]?.url, `https://site.example${GATEWAY_PATH}/rest/v1/rpc/ae_setup_exec`);
	assert.equal(calls[0]?.method, "POST");
	const batch = (JSON.parse(String(calls[0]?.body)) as { batch: string }).batch;
	assert.ok(batch.includes("select 1;") && batch.includes("values ('20270101000000')"));
	// Already run (two people at once): not an error.
	await runOnSite(target([[400, { code: "P0001", message: ALREADY_APPLIED }]]), available[0] as Upgrade);
	await assert.rejects(runOnSite(target([[403, { error: "no", code: DATABASE_UPDATES_OFF }]]), available[0] as Upgrade), (e: Error) => e instanceof SiteDatabaseError && /Let that key update the database/.test(e.message));
	await assert.rejects(runOnSite(target([[404, { code: "PGRST202", message: "no function" }]]), available[0] as Upgrade), /no setup function/);
	await assert.rejects(runOnSite(target([[400, { code: "42601", message: "syntax error", hint: "check it" }]]), available[0] as Upgrade), /20270101000000_one failed, and nothing of it was kept: syntax error \(check it\)/);
});
