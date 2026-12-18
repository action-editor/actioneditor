/**
 * Compute connections: the provider catalog and its
 * key checks, Hugging Face OAuth with PKCE, the device store, and the site's own Hugging Face
 * client id (D2).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	type ComputeVault,
	DEVICE_COMPUTE_CHANGED,
	deleteDeviceComputeConnection,
	deviceConnectionExpired,
	deviceHuggingFaceToken,
	getDeviceComputeSecrets,
	listDeviceComputeConnections,
	saveDeviceComputeKey,
	saveDeviceHuggingFaceOAuth,
} from "../lib/compute/device";
import { challengeFor, HF_CALLBACK_PATH, hfAuthorizeUrl, makeVerifier, readHfTokenAnswer } from "../lib/compute/hf-oauth";
import { checkComputeKey, COMPUTE_PROVIDER_INFO, COMPUTE_PROVIDERS, keyHint, readKeyFields } from "../lib/compute/providers";
import { buildSiteManifest, huggingFaceClientId } from "../lib/site/manifest";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import { schemaHasRls, schemaPrivileges, schemaTableStatements } from "./helpers/schema-sql";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

function fakeFetch(answer: (url: string, init?: RequestInit) => { status: number; body: unknown; text?: string }) {
	const calls: { url: string; init?: RequestInit }[] = [];
	const impl = (async (url: string | URL, init?: RequestInit) => {
		calls.push({ url: String(url), init });
		const a = answer(String(url), init);
		return new Response(a.text ?? JSON.stringify(a.body), { status: a.status });
	}) as typeof fetch;
	return { impl, calls };
}

test("the catalog: OAuth only for Hugging Face, the AWS role only for AWS, keys everywhere", () => {
	for (const id of COMPUTE_PROVIDERS) {
		const info = COMPUTE_PROVIDER_INFO[id];
		assert.ok(info.methods.includes("key"), `${id} takes a key`);
		assert.ok(info.keyFields.some((f) => f.secret), `${id} has a secret field`);
		assert.match(info.keyPage, /^https:\/\//);
	}
	assert.deepEqual(COMPUTE_PROVIDER_INFO.huggingface.methods, ["oauth", "key"]);
	assert.deepEqual(COMPUTE_PROVIDER_INFO.aws.methods, ["role", "key"]);
	for (const id of ["runpod", "modal", "clore", "salad"] as const) assert.deepEqual(COMPUTE_PROVIDER_INFO[id].methods, ["key"]);
});

test("pasted fields are shape-checked before anything is sent, and hinted by their last four characters", () => {
	assert.deepEqual(readKeyFields("huggingface", { token: "nope" }), { ok: false, field: "token" });
	const hf = readKeyFields("huggingface", { token: " hf_abcdefghijklmnopqrstuvwxyz1234 " });
	assert.ok(hf.ok);
	assert.equal(keyHint("huggingface", hf.ok ? hf.values : {}), "…1234");
	// The region is optional; a wrong-shaped one is refused.
	const aws = { accessKeyId: "AKIAABCDEFGHIJKLMNOP", secretAccessKey: "a".repeat(40) };
	assert.ok(readKeyFields("aws", aws).ok);
	assert.deepEqual(readKeyFields("aws", { ...aws, region: "Mars" }), { ok: false, field: "region" });
	assert.deepEqual(readKeyFields("modal", { tokenId: "ak-1234567890", tokenSecret: "bad" }), { ok: false, field: "tokenSecret" });
});

test("key checks: each provider asked the way it answers; refused and unreachable kept apart", async () => {
	const hf = fakeFetch(() => ({ status: 200, body: { name: "someone", id: "u1" } }));
	assert.deepEqual(await checkComputeKey("huggingface", { token: "hf_x" }, hf.impl), { ok: true, checked: true, account: { name: "someone", id: "u1" } });
	assert.equal(hf.calls[0].url, "https://huggingface.co/api/whoami-v2");
	assert.equal(new Headers(hf.calls[0].init?.headers).get("authorization"), "Bearer hf_x");

	const refused = fakeFetch(() => ({ status: 401, body: {} }));
	const bad = await checkComputeKey("huggingface", { token: "hf_x" }, refused.impl);
	assert.equal(bad.ok === false && bad.reason, "refused");
	const down = fakeFetch(() => ({ status: 503, body: {} }));
	const later = await checkComputeKey("runpod", { apiKey: "k" }, down.impl);
	assert.equal(later.ok === false && later.reason, "unreachable");

	const sts = fakeFetch(() => ({
		status: 200,
		body: null,
		text: "<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:iam::123456789012:user/editor</Arn><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>",
	}));
	const aws = await checkComputeKey("aws", { accessKeyId: "AKIAABCDEFGHIJKLMNOP", secretAccessKey: "a".repeat(40) }, sts.impl);
	assert.deepEqual(aws, { ok: true, checked: true, account: { name: "user/editor", id: "123456789012" } });
	assert.match(sts.calls[0].url, /^https:\/\/sts\.amazonaws\.com\/\?.*Action=GetCallerIdentity/);
	assert.match(new Headers(sts.calls[0].init?.headers).get("authorization") ?? "", /^AWS4-HMAC-SHA256 Credential=AKIAABCDEFGHIJKLMNOP\/\d{8}\/us-east-1\/sts\/aws4_request/);

	const runpod = fakeFetch(() => ({ status: 200, body: { data: { myself: null } } }));
	const rp = await checkComputeKey("runpod", { apiKey: "k" }, runpod.impl);
	assert.equal(rp.ok === false && rp.reason, "refused", "RunPod answers 200 with no account for a bad key");
	const clore = fakeFetch(() => ({ status: 200, body: { code: 3 } }));
	const cl = await checkComputeKey("clore", { apiKey: "k" }, clore.impl);
	assert.equal(cl.ok === false && cl.reason, "refused", "Clore answers 200 with a non-zero code for a bad key");
	assert.equal(new Headers(clore.calls[0].init?.headers).get("auth"), "k");

	const never = fakeFetch(() => {
		throw new Error("Modal and Salad are not asked");
	});
	assert.deepEqual(await checkComputeKey("modal", {}, never.impl), { ok: true, checked: false, account: null });
	assert.deepEqual(await checkComputeKey("salad", {}, never.impl), { ok: true, checked: false, account: null });
});

test("Hugging Face OAuth: PKCE S256, the callback on this site, the base scopes only", async () => {
	// base64url(SHA-256(verifier)) with no padding, as computed apart with Python's hashlib.
	assert.equal(await challengeFor("dBjftJeZ4CVP-mJ92K1X2D3vM3Rpcd6x3E8SeH8qBtI"), "ViWCCBLnw-g86H-6g3XGSrHIqiMqpkK1bWEM3yHi4ZQ");
	const verifier = makeVerifier();
	assert.match(verifier, /^[A-Za-z0-9_-]{64}$/);
	const url = new URL(hfAuthorizeUrl({ clientId: "abc-123", origin: "https://site.example", challenge: "c", state: "s" }));
	assert.equal(url.origin + url.pathname, "https://huggingface.co/oauth/authorize");
	assert.equal(url.searchParams.get("redirect_uri"), `https://site.example${HF_CALLBACK_PATH}`);
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.equal(url.searchParams.get("scope"), "openid profile inference-api jobs");
	assert.equal(url.searchParams.get("client_secret"), null);
	assert.deepEqual(readHfTokenAnswer({ access_token: "a", refresh_token: "r", expires_in: 60, scope: "openid jobs" }, 1000), {
		accessToken: "a",
		refreshToken: "r",
		expiresAt: 61_000,
		scopes: ["openid", "jobs"],
	});
	assert.equal(readHfTokenAnswer({ error: "invalid_grant" }), null);
	// The callback page hands the code over on this site only, and also over a channel for a popup cut off from its opener.
	const page = read("public/oauth/hf-callback.html");
	assert.match(page, /window\.opener\.postMessage\(result, location\.origin\)/);
	assert.match(page, /new BroadcastChannel\("ae-hf-oauth"\)/);
	assert.ok(JSON.parse(read("third-party/assets.json")).assets.some((a: { files: string[] }) => a.files.includes("public/oauth/**")));
});

test("device store: the secret in the vault only, the rest listed while it is locked", async () => {
	const secrets = new Map<string, string>();
	let unlocked = true;
	const vault: ComputeVault = {
		saveSecret: async (id, _label, value) => void secrets.set(id, value),
		getSecret: async (id) => secrets.get(id) ?? null,
		deleteSecret: async (id) => void secrets.delete(id),
		isSessionUnlocked: () => unlocked,
	};
	const mem = new Map<string, string>();
	const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
	await saveDeviceComputeKey(vault, "runpod", { apiKey: "rp_secret_key_123456789" }, null, store, 5);
	assert.doesNotMatch(JSON.stringify([...mem.values()]), /rp_secret_key/);
	assert.deepEqual(listDeviceComputeConnections(store).map((c) => [c.provider, c.hint, c.method]), [["runpod", "…6789", "key"]]);
	assert.deepEqual(await getDeviceComputeSecrets(vault, "runpod"), { apiKey: "rp_secret_key_123456789" });
	unlocked = false;
	assert.equal(await getDeviceComputeSecrets(vault, "runpod"), null);
	await assert.rejects(saveDeviceComputeKey(vault, "modal", { tokenId: "ak-1", tokenSecret: "as-1" }, null, store), /Unlock/);
	unlocked = true;
	await deleteDeviceComputeConnection(vault, "runpod", store);
	assert.deepEqual(listDeviceComputeConnections(store), []);
	assert.equal(secrets.size, 0);
});

test("D2: each site's own Hugging Face client id, from its setting or the variable, in its manifest", () => {
	assert.equal(parseSiteSetting("huggingFaceOAuthClientId", " 1a2b3c4d-5e6f "), "1a2b3c4d-5e6f");
	assert.equal(parseSiteSetting("huggingFaceOAuthClientId", ""), null);
	assert.equal(parseSiteSetting("huggingFaceOAuthClientId", "bad id!"), undefined);
	const settings = { ...SITE_SETTING_DEFAULTS, huggingFaceOAuthClientId: "fromsetting1" };
	assert.equal(huggingFaceClientId(settings, {}), "fromsetting1");
	assert.equal(huggingFaceClientId(settings, { HF_OAUTH_CLIENT_ID: "fromvariable" }), "fromvariable");
	assert.equal(huggingFaceClientId(SITE_SETTING_DEFAULTS, {}), null);
	const manifest = buildSiteManifest({ origin: "https://site.example", env: {}, settings, payments: [] });
	assert.deepEqual(manifest.connections, { huggingFace: { clientId: "fromsetting1" } });
	assert.deepEqual(buildSiteManifest({ origin: "https://site.example", env: {}, settings: SITE_SETTING_DEFAULTS, payments: [] }).connections, { huggingFace: null });
});

test("the account route never answers with a secret, and the table is service-role only", () => {
	const route = read("app/api/user/compute-connections/route.ts");
	assert.doesNotMatch(route, /ciphertext|getComputeSecrets/);
	assert.ok(schemaHasRls("compute_connections"));
	assert.doesNotMatch(schemaTableStatements("compute_connections"), /CREATE POLICY/);
	assert.doesNotMatch(schemaPrivileges("compute_connections"), /anon|authenticated|PUBLIC/);
});

test("a Hugging Face sign-in kept in this browser renews with its refresh token, once at a time", async () => {
	const secrets = new Map<string, string>();
	const vault: ComputeVault = {
		saveSecret: async (id, _label, value) => void secrets.set(id, value),
		getSecret: async (id) => secrets.get(id) ?? null,
		deleteSecret: async (id) => void secrets.delete(id),
		isSessionUnlocked: () => true,
	};
	const mem = new Map<string, string>();
	const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
	const t0 = Date.now();
	await saveDeviceHuggingFaceOAuth(vault, { accessToken: "old", refreshToken: "r1", expiresAt: t0 + 3600_000, scopes: ["openid"] }, { name: "someone" } as never, store, t0);
	const clientId = async () => "client1";

	// Still good: the kept token, no request.
	const none = fakeFetch(() => ({ status: 500, body: {} }));
	assert.deepEqual(await deviceHuggingFaceToken(vault, { hfClientId: clientId }, none.impl, store, () => t0), { ok: true, token: "old" });
	assert.equal(none.calls.length, 0);

	// Run out: two asks at once make one renewal; the new token and refresh token are kept.
	const later = () => t0 + 5 * 3600_000;
	assert.equal(deviceConnectionExpired(listDeviceComputeConnections(store)[0], later()), true);
	const renew = fakeFetch(() => ({ status: 200, body: { access_token: "new", refresh_token: "r2", expires_in: 28800, scope: "openid" } }));
	// Settings hears of the renewal at once (its card rereads the list).
	const page = new EventTarget();
	let heard = 0;
	page.addEventListener(DEVICE_COMPUTE_CHANGED, () => heard++);
	(globalThis as { window?: unknown }).window = page;
	const [a, b] = await Promise.all([
		deviceHuggingFaceToken(vault, { hfClientId: clientId }, renew.impl, store, later),
		deviceHuggingFaceToken(vault, { hfClientId: clientId }, renew.impl, store, later),
	]);
	assert.deepEqual(a, { ok: true, token: "new" });
	assert.deepEqual(b, a);
	assert.equal(renew.calls.length, 1);
	delete (globalThis as { window?: unknown }).window;
	assert.equal(heard, 1);
	assert.match(String(renew.calls[0].init?.body), /grant_type=refresh_token/);
	assert.deepEqual(JSON.parse(secrets.get("compute:huggingface") as string), { accessToken: "new", refreshToken: "r2" });
	assert.equal(deviceConnectionExpired(listDeviceComputeConnections(store)[0], later()), false);

	// Hugging Face refuses after it ran out: ended, sign in again.
	const refused = fakeFetch(() => ({ status: 400, body: { error: "invalid_grant" } }));
	const gone = await deviceHuggingFaceToken(vault, { hfClientId: clientId }, refused.impl, store, () => Date.now() + 9 * 3600_000);
	assert.equal(gone.ok, false);
	assert.equal(!gone.ok && gone.code, "ended");
});
