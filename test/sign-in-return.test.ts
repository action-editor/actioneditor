import assert from "node:assert/strict";
import { test } from "node:test";
import {
	googleFromAuthSettings,
	googleSignInEnabled,
	googleSignInMode,
	resetGoogleSignInCache,
} from "../lib/auth/google-enabled";
import {
	GOOGLE_STATE_COOKIE,
	identityFromIdToken,
	readGoogleStateCookie,
	startGoogleSignIn,
} from "../lib/auth/google-own";
import { signInReturnPath } from "../lib/experience/app";

test("signed-out visit to an app page comes back to that page", () => {
	assert.equal(signInReturnPath("/workspace/settings/site"), "/app/settings/site");
	assert.equal(signInReturnPath("/workspace/settings/site", "?tab=plugins"), "/app/settings/site?tab=plugins");
	assert.equal(signInReturnPath("/workspace/media"), "/app");
	assert.equal(signInReturnPath("/app/uploads", "?"), "/app/uploads");
	assert.equal(signInReturnPath("/somewhere-else"), "/app");
});

async function withEnv(env: Record<string, string | undefined>, reply: unknown, run: () => Promise<void>) {
	const saved = { ...process.env };
	const realFetch = globalThis.fetch;
	resetGoogleSignInCache();
	try {
		process.env.PUBLIC_SUPABASE_URL = "https://example.supabase.co";
		process.env.PUBLIC_SUPABASE_ANON_KEY = "anon";
		for (const k of ["PUBLIC_AUTH_GOOGLE", "GOOGLE_SIGN_IN_CLIENT_ID", "GOOGLE_SIGN_IN_CLIENT_SECRET", "GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET"]) {
			delete process.env[k];
		}
		for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
		globalThis.fetch = (async () => {
			if (reply instanceof Error) throw reply;
			return Response.json(reply);
		}) as typeof fetch;
		await run();
	} finally {
		globalThis.fetch = realFetch;
		process.env = saved;
		resetGoogleSignInCache();
	}
}

test("Google button: Supabase's provider first, the app's own client second, else none", async () => {
	assert.equal(googleFromAuthSettings({ external: { google: false, email: true } }), false);
	assert.equal(googleFromAuthSettings({ external: { google: true } }), true);
	assert.equal(googleFromAuthSettings({}), null);
	assert.equal(googleFromAuthSettings(null), null);

	await withEnv({}, { external: { google: true } }, async () => {
		assert.equal(await googleSignInEnabled(), false, "switch off: no button");
	});
	await withEnv({ PUBLIC_AUTH_GOOGLE: "1" }, { external: { google: true } }, async () => {
		assert.equal(await googleSignInMode(), "supabase");
	});
	await withEnv({ PUBLIC_AUTH_GOOGLE: "1" }, { external: { google: false } }, async () => {
		assert.equal(await googleSignInMode(), null, "provider off, no client: no button");
	});
	await withEnv(
		{ PUBLIC_AUTH_GOOGLE: "1", GOOGLE_SIGN_IN_CLIENT_ID: "cid", GOOGLE_SIGN_IN_CLIENT_SECRET: "sec" },
		{ external: { google: false } },
		async () => assert.equal(await googleSignInMode(), "own"),
	);
	await withEnv(
		{ PUBLIC_AUTH_GOOGLE: "1", GOOGLE_DRIVE_CLIENT_ID: "cid", GOOGLE_DRIVE_CLIENT_SECRET: "sec" },
		{ external: { google: false } },
		async () => assert.equal(await googleSignInMode(), "own", "the Drive client stands in"),
	);
	await withEnv({ PUBLIC_AUTH_GOOGLE: "1" }, new Error("offline"), async () => {
		assert.equal(await googleSignInMode(), "supabase", "unreadable settings: the switch decides, as before");
	});
});

function idToken(claims: Record<string, unknown>): string {
	const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
	return `${part({ alg: "RS256" })}.${part(claims)}.sig`;
}

test("own Google sign-in: only a verified email for our client from Google is taken", () => {
	const now = 1_800_000_000;
	const good = { iss: "https://accounts.google.com", aud: "cid", exp: now + 600, email: "A@Example.com", email_verified: true, name: "Ann" };
	assert.deepEqual(identityFromIdToken(idToken(good), "cid", now), { email: "a@example.com", name: "Ann", picture: null });
	assert.deepEqual(identityFromIdToken(idToken({ ...good, aud: "other" }), "cid", now), { error: "wrong audience" });
	assert.deepEqual(identityFromIdToken(idToken({ ...good, iss: "https://evil.example" }), "cid", now), { error: "wrong issuer" });
	assert.deepEqual(identityFromIdToken(idToken({ ...good, exp: now - 3600 }), "cid", now), { error: "expired" });
	assert.deepEqual(identityFromIdToken(idToken({ ...good, email_verified: false }), "cid", now), { error: "unverified email" });
	assert.deepEqual(identityFromIdToken("nope", "cid", now), { error: "not a JWT" });
});

test("own Google sign-in: the start sends state + PKCE to Google and keeps them in a cookie", async () => {
	const start = await startGoogleSignIn({
		origin: "https://site.example",
		clientId: "cid",
		ctx: { next: "/app/settings/site", updates: true, site: "action-editor" },
		secure: true,
	});
	const url = new URL(start.location);
	assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
	assert.equal(url.searchParams.get("redirect_uri"), "https://site.example/api/auth/google/callback");
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.match(start.cookie, new RegExp(`^${GOOGLE_STATE_COOKIE}=[^;]+; Path=/api/auth/google; Max-Age=600; HttpOnly; SameSite=Lax; Secure$`));
	const saved = readGoogleStateCookie(start.cookie.split(";")[0].split("=")[1]);
	assert.equal(saved?.state, url.searchParams.get("state"));
	assert.deepEqual(saved?.ctx, { next: "/app/settings/site", updates: true, site: "action-editor" });
	assert.equal(readGoogleStateCookie("garbage"), null);
	const evil = Buffer.from(JSON.stringify({ state: "s", verifier: "v", ctx: { next: "https://evil.example" } })).toString("base64url");
	assert.equal(readGoogleStateCookie(evil)?.ctx.next, "/app", "next is kept on this site");
});
