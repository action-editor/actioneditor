import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { resolveBearer } from "../lib/oauth/bearer";
import {
	authorizationRedirect,
	checkConsentTicket,
	makeConsentTicket,
	pickAuthorizeParams,
} from "../lib/oauth/consent";
import { s256Challenge, sha256Hex, verifyPkceS256 } from "../lib/oauth/crypto";
import { authorizationServerMetadata, protectedResourceMetadata } from "../lib/oauth/metadata";
import { parseScope } from "../lib/oauth/scopes";
import {
	ACCESS_TOKEN_TTL_SEC,
	AUTH_CODE_TTL_SEC,
	createOAuthServer,
	isAllowedRedirectUri,
	OAuthError,
	REFRESH_TOKEN_TTL_SEC,
} from "../lib/oauth/server";
import { createMemoryOAuthStore } from "../lib/oauth/store";

const USER = "11111111-1111-4111-8111-111111111111";
const REDIRECT = "https://wp.example.com/wp-admin/admin.php?page=action-editor-connect";

function setup() {
	let clock = Date.parse("2026-11-17T12:00:00Z");
	const store = createMemoryOAuthStore();
	const server = createOAuthServer({ store, now: () => clock });
	return {
		store,
		server,
		advance(ms: number) {
			clock += ms;
		},
	};
}

function verifierPair() {
	const verifier = randomBytes(32).toString("base64url");
	return { verifier, challenge: s256Challenge(verifier) };
}

function authorizeParams(clientId: string, challenge: string, extra: Record<string, string> = {}) {
	return new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: REDIRECT,
		scope: "mcp host:connect",
		state: "st-123",
		code_challenge: challenge,
		code_challenge_method: "S256",
		...extra,
	});
}

async function codeFor(ctx: ReturnType<typeof setup>, clientId: string) {
	const { verifier, challenge } = verifierPair();
	const check = await ctx.server.checkAuthorizeRequest(authorizeParams(clientId, challenge));
	assert.equal(check.ok, true);
	if (!check.ok) throw new Error("unreachable");
	const code = await ctx.server.issueCode(USER, check.request);
	return { code, verifier };
}

async function registered(ctx: ReturnType<typeof setup>, extra: Record<string, unknown> = {}) {
	return ctx.server.registerClient({ client_name: "My WordPress", redirect_uris: [REDIRECT], ...extra });
}

async function rejects(p: Promise<unknown>, error: string) {
	await assert.rejects(p, (e: unknown) => e instanceof OAuthError && e.error === error);
}

test("redirect URIs: https, or http only on loopback; no fragments", () => {
	assert.equal(isAllowedRedirectUri("https://a.example/cb"), true);
	assert.equal(isAllowedRedirectUri("http://localhost:9400/cb"), true);
	assert.equal(isAllowedRedirectUri("http://127.0.0.1:9400/cb"), true);
	assert.equal(isAllowedRedirectUri("http://a.example/cb"), false);
	assert.equal(isAllowedRedirectUri("https://a.example/cb#x"), false);
	assert.equal(isAllowedRedirectUri("cursor://callback"), false);
	assert.equal(isAllowedRedirectUri("javascript:alert(1)"), false);
	assert.equal(isAllowedRedirectUri("https://user:pw@a.example/cb"), false);
});

test("registration: public clients only, valid redirect URIs and scopes", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	assert.match(reg.client_id, /^ae_client_/);
	assert.equal(reg.token_endpoint_auth_method, "none");
	assert.equal(reg.scope, "mcp host:connect account:read learn");
	await rejects(ctx.server.registerClient({ redirect_uris: [] }), "invalid_redirect_uri");
	await rejects(ctx.server.registerClient({ redirect_uris: ["http://evil.example/cb"] }), "invalid_redirect_uri");
	await rejects(
		ctx.server.registerClient({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" }),
		"invalid_client_metadata",
	);
	await rejects(ctx.server.registerClient({ redirect_uris: [REDIRECT], scope: "admin" }), "invalid_client_metadata");
	const named = await ctx.server.registerClient({ redirect_uris: [REDIRECT], client_name: "\u0007Evil\nName" });
	assert.equal(named.client_name, "EvilName");
});

test("authorize: unknown client and redirect mismatch are not redirected", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const { challenge } = verifierPair();
	const unknown = await ctx.server.checkAuthorizeRequest(authorizeParams("ae_client_nope", challenge));
	assert.deepEqual([unknown.ok, !unknown.ok && unknown.redirect], [false, false]);
	const mismatch = await ctx.server.checkAuthorizeRequest(
		authorizeParams(reg.client_id, challenge, { redirect_uri: `${REDIRECT}&x=1` }),
	);
	assert.equal(mismatch.ok, false);
	assert.equal(!mismatch.ok && mismatch.redirect, false);
	const prefix = await ctx.server.checkAuthorizeRequest(
		authorizeParams(reg.client_id, challenge, { redirect_uri: "https://wp.example.com/wp-admin/" }),
	);
	assert.equal(!prefix.ok && prefix.redirect, false);
});

test("authorize: PKCE is required and S256 only; other errors go back to the client", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const { challenge } = verifierPair();
	const plain = await ctx.server.checkAuthorizeRequest(
		authorizeParams(reg.client_id, challenge, { code_challenge_method: "plain" }),
	);
	assert.equal(plain.ok, false);
	assert.equal(!plain.ok && plain.redirect && plain.error, "invalid_request");
	const missing = authorizeParams(reg.client_id, challenge);
	missing.delete("code_challenge");
	const noPkce = await ctx.server.checkAuthorizeRequest(missing);
	assert.equal(!noPkce.ok && noPkce.redirect && noPkce.state, "st-123");
	const badScope = await ctx.server.checkAuthorizeRequest(authorizeParams(reg.client_id, challenge, { scope: "root" }));
	assert.equal(!badScope.ok && badScope.redirect && badScope.error, "invalid_scope");
	const noScope = authorizeParams(reg.client_id, challenge);
	noScope.delete("scope");
	const defaulted = await ctx.server.checkAuthorizeRequest(noScope);
	assert.deepEqual(defaulted.ok && defaulted.request.scopes, ["mcp"]);
	const narrow = await ctx.server.registerClient({ redirect_uris: [REDIRECT], scope: "mcp" });
	const over = await ctx.server.checkAuthorizeRequest(authorizeParams(narrow.client_id, challenge));
	assert.equal(!over.ok && over.redirect && over.error, "invalid_scope");
	const type = await ctx.server.checkAuthorizeRequest(authorizeParams(reg.client_id, challenge, { response_type: "token" }));
	assert.equal(!type.ok && type.redirect && type.error, "unsupported_response_type");
});

test("code exchange issues hashed tokens; access token resolves to user, client and scopes", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const { code, verifier } = await codeFor(ctx, reg.client_id);
	const tokens = await ctx.server.exchangeCode({
		code,
		clientId: reg.client_id,
		redirectUri: REDIRECT,
		codeVerifier: verifier,
	});
	assert.equal(tokens.token_type, "Bearer");
	assert.equal(tokens.expires_in, ACCESS_TOKEN_TTL_SEC);
	assert.equal(tokens.scope, "mcp host:connect");
	// Nothing stored in the clear.
	const [row] = [...ctx.store.tokens.values()];
	assert.equal(row.accessHash, sha256Hex(tokens.access_token));
	assert.equal(row.refreshHash, sha256Hex(tokens.refresh_token));
	assert.ok(!JSON.stringify([...ctx.store.tokens.values(), ...ctx.store.codes.values()]).includes(tokens.access_token));
	assert.ok(![...ctx.store.codes.keys()].includes(code));
	const resolved = await ctx.server.resolveAccessToken(tokens.access_token);
	assert.deepEqual(resolved && [resolved.userId, resolved.clientId, resolved.scopes], [
		USER,
		reg.client_id,
		["mcp", "host:connect"],
	]);
	ctx.advance(ACCESS_TOKEN_TTL_SEC * 1000);
	assert.equal(await ctx.server.resolveAccessToken(tokens.access_token), null);
});

test("PKCE failure is invalid_grant and burns the code", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const { code, verifier } = await codeFor(ctx, reg.client_id);
	const wrong = randomBytes(32).toString("base64url");
	await rejects(
		ctx.server.exchangeCode({ code, clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: wrong }),
		"invalid_grant",
	);
	await rejects(
		ctx.server.exchangeCode({ code, clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: verifier }),
		"invalid_grant",
	);
	assert.equal(verifyPkceS256("short", s256Challenge("short")), false);
});

test("code reuse is refused and revokes the tokens already issued from it", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const { code, verifier } = await codeFor(ctx, reg.client_id);
	const args = { code, clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: verifier };
	const first = await ctx.server.exchangeCode(args);
	assert.ok(await ctx.server.resolveAccessToken(first.access_token));
	await rejects(ctx.server.exchangeCode(args), "invalid_grant");
	assert.equal(await ctx.server.resolveAccessToken(first.access_token), null);
	await rejects(ctx.server.refresh({ refreshToken: first.refresh_token, clientId: reg.client_id }), "invalid_grant");
});

test("code exchange: redirect mismatch, other client, expiry", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const other = await registered(ctx);

	const a = await codeFor(ctx, reg.client_id);
	await rejects(
		ctx.server.exchangeCode({
			code: a.code,
			clientId: reg.client_id,
			redirectUri: "https://wp.example.com/other",
			codeVerifier: a.verifier,
		}),
		"invalid_grant",
	);

	const b = await codeFor(ctx, reg.client_id);
	await rejects(
		ctx.server.exchangeCode({ code: b.code, clientId: other.client_id, redirectUri: REDIRECT, codeVerifier: b.verifier }),
		"invalid_grant",
	);

	const c = await codeFor(ctx, reg.client_id);
	ctx.advance(AUTH_CODE_TTL_SEC * 1000 + 1);
	await rejects(
		ctx.server.exchangeCode({ code: c.code, clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: c.verifier }),
		"invalid_grant",
	);
	await rejects(
		ctx.server.exchangeCode({ code: "ae_ac_unknown", clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: c.verifier }),
		"invalid_grant",
	);
	await rejects(
		ctx.server.exchangeCode({ code: c.code, clientId: "ae_client_none", redirectUri: REDIRECT, codeVerifier: c.verifier }),
		"invalid_client",
	);
});

test("refresh rotates; reusing an old refresh token revokes the whole grant", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const { code, verifier } = await codeFor(ctx, reg.client_id);
	const t1 = await ctx.server.exchangeCode({ code, clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: verifier });
	const t2 = await ctx.server.refresh({ refreshToken: t1.refresh_token, clientId: reg.client_id });
	assert.notEqual(t2.refresh_token, t1.refresh_token);
	assert.notEqual(t2.access_token, t1.access_token);
	assert.ok(await ctx.server.resolveAccessToken(t2.access_token));
	const fam = await ctx.server.resolveAccessToken(t2.access_token);
	const fam1 = await ctx.server.resolveAccessToken(t1.access_token);
	assert.equal(fam?.familyId, fam1?.familyId);

	// The old refresh token presented again: a replay. Everything in the grant dies.
	await rejects(ctx.server.refresh({ refreshToken: t1.refresh_token, clientId: reg.client_id }), "invalid_grant");
	assert.equal(await ctx.server.resolveAccessToken(t2.access_token), null);
	await rejects(ctx.server.refresh({ refreshToken: t2.refresh_token, clientId: reg.client_id }), "invalid_grant");
});

test("refresh: other client, narrowing scope, expiry", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const other = await registered(ctx);
	const { code, verifier } = await codeFor(ctx, reg.client_id);
	const t1 = await ctx.server.exchangeCode({ code, clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: verifier });
	await rejects(ctx.server.refresh({ refreshToken: t1.refresh_token, clientId: other.client_id }), "invalid_grant");
	await rejects(
		ctx.server.refresh({ refreshToken: t1.refresh_token, clientId: reg.client_id, scope: "account:read" }),
		"invalid_scope",
	);
	const narrowed = await ctx.server.refresh({ refreshToken: t1.refresh_token, clientId: reg.client_id, scope: "mcp" });
	assert.equal(narrowed.scope, "mcp");
	ctx.advance(REFRESH_TOKEN_TTL_SEC * 1000 + 1);
	await rejects(ctx.server.refresh({ refreshToken: narrowed.refresh_token, clientId: reg.client_id }), "invalid_grant");
});

test("revoke: refresh token ends the grant, access token only itself, other clients ignored", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const other = await registered(ctx);
	const a = await codeFor(ctx, reg.client_id);
	const t = await ctx.server.exchangeCode({ code: a.code, clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: a.verifier });

	await ctx.server.revoke({ token: t.access_token, clientId: other.client_id });
	assert.ok(await ctx.server.resolveAccessToken(t.access_token));

	await ctx.server.revoke({ token: t.access_token, clientId: reg.client_id });
	assert.equal(await ctx.server.resolveAccessToken(t.access_token), null);
	// The refresh token issued with it goes too (one row per issuance; RFC 7009 §2.1 allows this).
	await rejects(ctx.server.refresh({ refreshToken: t.refresh_token, clientId: reg.client_id }), "invalid_grant");

	const b = await codeFor(ctx, reg.client_id);
	const u = await ctx.server.exchangeCode({ code: b.code, clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: b.verifier });
	const u2 = await ctx.server.refresh({ refreshToken: u.refresh_token, clientId: reg.client_id });
	await ctx.server.revoke({ token: u2.refresh_token, clientId: reg.client_id });
	assert.equal(await ctx.server.resolveAccessToken(u2.access_token), null);
	assert.equal(await ctx.server.resolveAccessToken(u.access_token), null);
	await ctx.server.revoke({ token: "ae_rt_unknown", clientId: reg.client_id });
	await rejects(ctx.server.revoke({ token: null, clientId: reg.client_id }), "invalid_request");
});

test("consent ticket binds the user and exact parameters", () => {
	const secret = "test-secret";
	const sign = (data: unknown) => {
		const p = Buffer.from(JSON.stringify(data)).toString("base64url");
		return `${p}.${createHmac("sha256", secret).update(p).digest("base64url")}`;
	};
	const verify = (signed: string) => {
		const [p, s] = signed.split(".");
		if (createHmac("sha256", secret).update(p).digest("base64url") !== s) return null;
		return JSON.parse(Buffer.from(p, "base64url").toString());
	};
	const now = 1_000_000;
	const params = authorizeParams("ae_client_x", "a".repeat(43));
	const ticket = makeConsentTicket(sign, USER, params, now);
	assert.equal(checkConsentTicket(verify, ticket, USER, params, now), true);
	// Extra unknown params are ignored by both sides.
	const noisy = new URLSearchParams(params);
	noisy.set("ticket", "x");
	noisy.set("decision", "approve");
	assert.equal(checkConsentTicket(verify, ticket, USER, pickAuthorizeParams(noisy), now), true);
	assert.equal(checkConsentTicket(verify, ticket, "someone-else", params, now), false);
	const edited = new URLSearchParams(params);
	edited.set("redirect_uri", "https://evil.example/cb");
	assert.equal(checkConsentTicket(verify, ticket, USER, edited, now), false);
	assert.equal(checkConsentTicket(verify, ticket, USER, params, now + 11 * 60 * 1000), false);
	assert.equal(checkConsentTicket(verify, `${ticket}x`, USER, params, now), false);
	assert.equal(checkConsentTicket(verify, null, USER, params, now), false);
});

test("authorization response carries state and iss", () => {
	const ok = new URL(authorizationRedirect(REDIRECT, "https://www.actioneditor.com", "s1", { code: "ae_ac_1" }));
	assert.equal(ok.searchParams.get("page"), "action-editor-connect");
	assert.equal(ok.searchParams.get("code"), "ae_ac_1");
	assert.equal(ok.searchParams.get("state"), "s1");
	assert.equal(ok.searchParams.get("iss"), "https://www.actioneditor.com");
	const denied = new URL(authorizationRedirect(REDIRECT, "https://x", null, { error: "access_denied" }));
	assert.equal(denied.searchParams.get("error"), "access_denied");
	assert.equal(denied.searchParams.has("state"), false);
});

test("discovery documents", () => {
	const as = authorizationServerMetadata("https://www.actioneditor.com");
	assert.equal(as.issuer, "https://www.actioneditor.com");
	assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
	assert.equal(as.registration_endpoint, "https://www.actioneditor.com/api/oauth/register");
	const pr = protectedResourceMetadata("https://www.actioneditor.com", "/api/mcp");
	assert.equal(pr.resource, "https://www.actioneditor.com/api/mcp");
	assert.deepEqual(pr.authorization_servers, ["https://www.actioneditor.com"]);
	assert.deepEqual(parseScope("mcp  mcp account:read"), ["mcp", "account:read"]);
	assert.equal(parseScope("mcp nope"), null);
});

test("bearer: OAuth token or ec_ API key; API key keeps full access", async () => {
	const ctx = setup();
	const reg = await registered(ctx);
	const { code, verifier } = await codeFor(ctx, reg.client_id);
	const t = await ctx.server.exchangeCode({ code, clientId: reg.client_id, redirectUri: REDIRECT, codeVerifier: verifier });
	let apiKeyCalls = 0;
	const resolvers = {
		oauth: (token: string) => ctx.server.resolveAccessToken(token),
		apiKey: async (req: { headers: Headers; url?: string }) => {
			apiKeyCalls++;
			const auth = req.headers.get("authorization") ?? "";
			const key = auth.replace(/^Bearer\s+/i, "") || new URL(req.url ?? "http://x").searchParams.get("key");
			return key === "ec_good" ? { userId: "key-user", keyId: "key-1" } : null;
		},
	};
	const req = (auth?: string, url = "https://app.example/api/mcp") => ({
		headers: new Headers(auth ? { authorization: auth } : {}),
		url,
	});

	const viaOAuth = await resolveBearer(req(`Bearer ${t.access_token}`), resolvers);
	assert.deepEqual(viaOAuth, {
		userId: USER,
		scopes: ["mcp", "host:connect"],
		clientId: reg.client_id,
		keyId: viaOAuth?.keyId,
	});
	assert.equal(apiKeyCalls, 0);

	const viaKey = await resolveBearer(req("Bearer ec_good"), resolvers);
	assert.deepEqual(viaKey, {
		userId: "key-user",
		scopes: ["mcp", "host:connect", "account:read", "learn"],
		clientId: null,
		keyId: "key-1",
	});
	// The ?key= fallback still reaches the API key path.
	assert.equal((await resolveBearer(req(undefined, "https://app.example/api/mcp?key=ec_good"), resolvers))?.userId, "key-user");
	assert.equal(await resolveBearer(req("Bearer ae_at_forged"), resolvers), null);
	assert.equal(await resolveBearer(req("Bearer ec_bad"), resolvers), null);
	assert.equal(await resolveBearer(req(), resolvers), null);
});
