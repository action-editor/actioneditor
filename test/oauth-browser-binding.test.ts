/**
 * An OAuth sign-in that connects an outside account finishes only in the browser that
 * started it (lib/auth/oauth-browser-binding.ts): Google Drive, Dropbox and HighLevel.
 * The callbacks are called as the routes are, with a stand-in request; a refused one must
 * answer before anything is exchanged with the provider or read from the database, so
 * these tests run with no network and no database.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GET as ghlCallback } from "../app/api/ghl/auth/callback/route";
import { GET as ghlStart } from "../app/api/ghl/auth/start/route";
import { GET as dropboxCallback } from "../integrations/dropbox/routes/callback";
import { GET as driveCallback } from "../integrations/google-drive/routes/callback";
import {
	checkOAuthBinding,
	clearOAuthBindingCookie,
	oauthBindingCookieName,
	redirectWithCookies,
	startOAuthBinding,
} from "../lib/auth/oauth-browser-binding";
import { readGhlOAuthState, signGhlOAuthState } from "../lib/ghl/oauth-state";
import { SESSION_COOKIE, signSessionCookie, signState } from "../lib/ghl/sso";
import type { AppRequest } from "../src/web/http";

process.env.GHL_SHARED_SECRET = "test-secret-for-oauth-browser-binding";
process.env.GHL_CLIENT_ID = "app123-client";
process.env.GHL_REDIRECT_URI = "https://app.test/api/ghl/auth/callback";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

/** A request as the routes read it: the address and the cookies. */
function request(url: string, cookies: Record<string, string> = {}): AppRequest {
	return {
		url,
		nextUrl: new URL(url),
		headers: new Headers(),
		cookies: { get: (name: string) => (name in cookies ? { name, value: cookies[name] } : undefined) },
	} as unknown as AppRequest;
}

/** name → value of the cookies a response sets. */
function setCookies(res: Response): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of res.headers.getSetCookie()) {
		const [pair] = line.split(";");
		out[pair.slice(0, pair.indexOf("="))] = pair.slice(pair.indexOf("=") + 1);
	}
	return out;
}

/** Any provider call or database read would be a bug in a refused callback: make it loud. */
function noNetwork<T>(run: () => Promise<T>): Promise<T> {
	const real = globalThis.fetch;
	globalThis.fetch = (() => {
		throw new Error("the callback reached the network");
	}) as typeof fetch;
	return run().finally(() => {
		globalThis.fetch = real;
	});
}

test("the cookie is HttpOnly, first-party and Lax, and its hash is what the state carries", () => {
	const b = startOAuthBinding("google_drive", 900, "nonce-value");
	const name = oauthBindingCookieName("google_drive", b.stateValue);
	assert.match(name, /^ae_oauth_google_drive_[A-Za-z0-9_-]{10}$/);
	assert.equal(b.cookie, `${name}=nonce-value; Path=/; Max-Age=900; HttpOnly; Secure; SameSite=Lax`);
	assert.notEqual(b.stateValue, "nonce-value", "the state never carries the cookie's value");
	assert.doesNotMatch(b.cookie, /Partitioned|Domain=/);
	assert.equal(clearOAuthBindingCookie("google_drive", b.stateValue), `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
	assert.equal(clearOAuthBindingCookie("google_drive", undefined), null);
	// Two sign-ins started side by side keep a cookie each.
	const other = startOAuthBinding("google_drive", 900);
	assert.notEqual(oauthBindingCookieName("google_drive", other.stateValue), name);
	assert.notEqual(startOAuthBinding("dropbox", 900).cookie, startOAuthBinding("dropbox", 900).cookie);
});

test("only the account and the browser that started pass", () => {
	const b = startOAuthBinding("dropbox", 900, "n1");
	const name = oauthBindingCookieName("dropbox", b.stateValue);
	const check = (over: Partial<Parameters<typeof checkOAuthBinding>[0]>, cookies: Record<string, string> = { [name]: "n1" }) =>
		checkOAuthBinding({ flow: "dropbox", stateUserId: "u1", stateValue: b.stateValue, sessionUserId: "u1", cookieOf: (n) => cookies[n], ...over });
	assert.deepEqual(check({}), { ok: true });
	assert.deepEqual(check({ sessionUserId: null }), { ok: false, reason: "signed_out" });
	assert.deepEqual(check({ sessionUserId: "victim" }), { ok: false, reason: "other_account" });
	assert.deepEqual(check({}, {}), { ok: false, reason: "other_browser" });
	assert.deepEqual(check({}, { [name]: "guess" }), { ok: false, reason: "other_browser" });
	// A state signed before this (no `n`), and another flow's cookie of the same value.
	assert.deepEqual(check({ stateValue: undefined }), { ok: false, reason: "other_browser" });
	assert.deepEqual(check({ flow: "google_drive" }), { ok: false, reason: "other_browser" });
	// Knowing the state (it is in the address) is not holding the cookie.
	assert.deepEqual(check({}, { [name]: b.stateValue }), { ok: false, reason: "other_browser" });
});

test("a redirect carries its cookies", () => {
	const res = redirectWithCookies("https://example.test/x", ["a=1; Path=/", null, "b=2; Path=/"]);
	assert.equal(res.status, 302);
	assert.equal(res.headers.get("location"), "https://example.test/x");
	assert.deepEqual(res.headers.getSetCookie(), ["a=1; Path=/", "b=2; Path=/"]);
});

for (const [label, kind, callback, path] of [
	["Google Drive", "google_drive", driveCallback, "/api/google-drive/callback"],
	["Dropbox", "dropbox", dropboxCallback, "/api/dropbox/callback"],
] as const) {
	const attacker = "attacker-account";
	const started = () => {
		const binding = startOAuthBinding(kind, 900);
		const state = signState({ k: kind, u: attacker, r: "/app/settings?connect_tab=1", ru: `https://app.test${path}`, t: Date.now(), n: binding.stateValue });
		const [pair] = binding.cookie.split(";");
		return { state, cookieName: pair.slice(0, pair.indexOf("=")), cookieValue: pair.slice(pair.indexOf("=") + 1) };
	};
	const url = (state: string) => `https://app.test${path}?code=victims-code&state=${encodeURIComponent(state)}`;
	const refused = (res: Response, pattern: RegExp) => {
		assert.equal(res.status, 302);
		const to = new URL(res.headers.get("location") as string);
		assert.equal(to.origin, "https://app.test");
		assert.equal(to.searchParams.get("storage"), "error");
		assert.match(to.searchParams.get("message") ?? "", pattern);
	};

	test(`${label}: a consent link approved in another browser connects nothing`, async () => {
		const flow = started();
		// The victim is not signed in here.
		refused(await noNetwork(() => callback(request(url(flow.state)))), /Sign in to this site in this browser/);
		// The victim is signed in as themselves.
		const victim = { [SESSION_COOKIE]: signSessionCookie("victim-account") };
		refused(await noNetwork(() => callback(request(url(flow.state), victim))), /another browser or from another account/);
		// A browser signed in as the starter's account but without the start route's cookie
		// (sign-in forced on the victim's browser), and one with a made-up cookie.
		const asStarter = { [SESSION_COOKIE]: signSessionCookie(attacker) };
		refused(await noNetwork(() => callback(request(url(flow.state), asStarter))), /another browser or from another account/);
		const res = await noNetwork(() => callback(request(url(flow.state), { ...asStarter, [flow.cookieName]: "made-up" })));
		refused(res, /another browser or from another account/);
		assert.equal(setCookies(res)[flow.cookieName], "", "the one-time cookie is dropped");
	});

	test(`${label}: a state signed without a cookie is refused, and a bad state never redirects`, async () => {
		const old = signState({ k: kind, u: attacker, r: "/app/settings", ru: `https://app.test${path}`, t: Date.now() });
		refused(await noNetwork(() => callback(request(url(old), { [SESSION_COOKIE]: signSessionCookie(attacker) }))), /another browser/);
		const forged = await noNetwork(() => callback(request(url("not-a-state"))));
		assert.equal(forged.status, 400);
	});

	test(`${label}: the browser that started gets as far as the provider`, async () => {
		const flow = started();
		const cookies = { [SESSION_COOKIE]: signSessionCookie(attacker), [flow.cookieName]: flow.cookieValue };
		let asked = 0;
		const real = globalThis.fetch;
		globalThis.fetch = (async () => {
			asked++;
			return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400, headers: { "Content-Type": "application/json" } });
		}) as typeof fetch;
		// The provider's app keys for this run only.
		const keys = kind === "google_drive" ? ["GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET"] : ["DROPBOX_APP_KEY", "DROPBOX_APP_SECRET"];
		const before = keys.map((k) => process.env[k]);
		for (const k of keys) process.env[k] = "test";
		try {
			const res = await callback(request(url(flow.state), cookies));
			assert.equal(res.status, 302);
			assert.ok(asked >= 1, "the code was offered to the provider");
			assert.equal(setCookies(res)[flow.cookieName], "", "the one-time cookie is dropped");
		} finally {
			globalThis.fetch = real;
			keys.forEach((k, i) => {
				if (before[i] === undefined) delete process.env[k];
				else process.env[k] = before[i];
			});
		}
	});

	test(`${label}: the start route sets the cookie its state names`, () => {
		const dir = kind === "google_drive" ? "google-drive" : "dropbox";
		const start = read(`integrations/${dir}/routes/auth/start.ts`);
		assert.match(start, new RegExp(`const binding = startOAuthBinding\\("${kind}", BINDING_MAX_AGE_S\\);`));
		assert.match(start, /n: binding\.stateValue,/);
		assert.match(start, /return redirectWithCookies\(.*\[binding\.cookie\]\);/);
		assert.match(start, /getSessionUserForRequest\(request\)/);
		const cb = read(`integrations/${dir}/routes/callback.ts`);
		assert.ok(cb.indexOf("checkOAuthBinding({") < cb.indexOf("ConnectionFromCode(code"), "checked before the code is exchanged");
	});
}

test("HighLevel: start sets the cookie its state names", async () => {
	const res = await ghlStart(request("https://app.test/api/ghl/auth/start", { [SESSION_COOKIE]: signSessionCookie("u1") }));
	assert.equal(res.status, 302);
	const to = new URL(res.headers.get("location") as string);
	assert.equal(to.origin + to.pathname, "https://marketplace.gohighlevel.com/v2/oauth/chooselocation");
	const state = readGhlOAuthState(to.searchParams.get("state"));
	assert.equal(state.kind, "user");
	if (state.kind !== "user") return;
	assert.equal(state.userId, "u1");
	const cookies = setCookies(res);
	const name = oauthBindingCookieName("ghl", state.binding as string);
	assert.ok(cookies[name], "the cookie is set");
	assert.deepEqual(
		checkOAuthBinding({ flow: "ghl", stateUserId: "u1", stateValue: state.binding, sessionUserId: "u1", cookieOf: (n) => cookies[n] }),
		{ ok: true },
	);
	// Signed out: to the sign-in page, with no cookie and no state.
	const out = await ghlStart(request("https://app.test/api/ghl/auth/start"));
	assert.match(out.headers.get("location") ?? "", /^https:\/\/app\.test\/login\?next=/);
	assert.deepEqual(out.headers.getSetCookie(), []);
});

test("HighLevel: a state that names an account links only in the browser that started", async () => {
	const binding = startOAuthBinding("ghl", 3600);
	const state = signGhlOAuthState("attacker-account", Date.now(), binding.stateValue);
	const url = `https://app.test/api/ghl/auth/callback?code=victims-code&state=${encodeURIComponent(state)}`;
	const name = oauthBindingCookieName("ghl", binding.stateValue);

	const signedOut = await noNetwork(() => ghlCallback(request(url)));
	assert.equal(signedOut.status, 403);
	assert.match(await signedOut.text(), /Sign in to Action Editor in this browser/);

	const victim = await noNetwork(() => ghlCallback(request(url, { [SESSION_COOKIE]: signSessionCookie("victim-account") })));
	assert.equal(victim.status, 403);
	assert.match(await victim.text(), /another browser or from another account/);

	const noCookie = await noNetwork(() => ghlCallback(request(url, { [SESSION_COOKIE]: signSessionCookie("attacker-account") })));
	assert.equal(noCookie.status, 403);
	assert.equal(setCookies(noCookie)[name], "", "the one-time cookie is dropped");

	// A state signed before the cookie existed names an account too: refused.
	const old = signGhlOAuthState("attacker-account");
	const oldRes = await noNetwork(() =>
		ghlCallback(request(`https://app.test/api/ghl/auth/callback?code=c&state=${encodeURIComponent(old)}`, { [SESSION_COOKIE]: signSessionCookie("attacker-account") })),
	);
	assert.equal(oldRes.status, 403);
});

test("HighLevel: an install from the marketplace (no state) is still taken, linked to nobody", () => {
	const callback = read("app/api/ghl/auth/callback/route.ts");
	// The browser is asked for nothing unless the state names an account.
	assert.match(callback, /if \(state\.kind === "user"\) \{\s*const bound = checkOAuthBinding\(\{/);
	assert.match(callback, /const clear = state\.kind === "user" \? clearOAuthBindingCookie\("ghl", state\.binding\) : null;/);
	assert.deepEqual(readGhlOAuthState(null), { kind: "none" });
});
