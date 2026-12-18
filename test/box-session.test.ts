/**
 * A worker box's session is told apart from a person's sign-in (lib/ghl/sso.ts
 * `SessionCookiePayload.from`): `/worker/authorize` marks its cookie, and whatever is made from
 * a marked cookie (a renewal, a recorder link, an OBS link) stays marked, so a box cannot trade
 * its session for a plain one. Routes that must answer only the person refuse a marked cookie.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET ||= "box-session-test-secret";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("a sign-in cookie is not a box's, a box cookie is, and both still name the account", async () => {
	const { readSessionCookie, sessionCookieIsFromBox, signSessionCookie, signState } = await import("../lib/ghl/sso");
	const person = signSessionCookie("u1");
	const box = signSessionCookie("u1", { fromBox: true });
	assert.equal(readSessionCookie(person), "u1");
	assert.equal(readSessionCookie(box), "u1", "a box still acts as the job's user everywhere else");
	assert.equal(sessionCookieIsFromBox(person), false);
	assert.equal(sessionCookieIsFromBox(box), true);
	assert.equal(sessionCookieIsFromBox(signSessionCookie("u1", { fromBox: false })), false);
	// A cookie written before the mark existed is a sign-in.
	assert.equal(sessionCookieIsFromBox(signState({ userId: "u1", exp: Date.now() + 60_000 })), false);
	// No session at all is not a box session.
	assert.equal(sessionCookieIsFromBox(undefined), false);
	assert.equal(sessionCookieIsFromBox("not.signed"), false);
	assert.equal(sessionCookieIsFromBox(`${box.slice(0, -2)}xx`), false, "a cookie that does not verify");
	assert.equal(sessionCookieIsFromBox(signState({ userId: "u1", exp: Date.now() - 1, from: "box" })), false, "expired");
});

test("the worker sign-in marks its cookie, and no other sign-in does", () => {
	// One hour, marked (lib/auth/box-session.ts; test/person-session.test.ts reads the cookie itself).
	assert.match(read("app/(embeds)/worker/authorize/route.ts"), /boxPageSignInCookies\(\{ userId: claims\.userId, instanceId: claims\.instanceId \?\? null \}\)/);
	assert.match(
		read("lib/auth/box-session.ts"),
		/signSessionCookie\(input\.userId, \{ fromBox: true, lifetimeSeconds: BOX_SESSION_LIFETIME_SECONDS \}\)/,
	);
	assert.match(read("lib/auth/app.ts"), /signSessionCookie\(internalUserId\)\)/, "a person's sign-in is plain");
});

test("the signed-in app's renewal knows a box's cookie, and writes nothing for it", async () => {
	const { readSessionCookieGrant, sessionCookieGrantIsFromBox, signSessionCookieGrant } = await import(
		"../lib/auth/first-party-session"
	);
	const plain = signSessionCookieGrant("u1");
	const box = signSessionCookieGrant("u1", Date.now(), { fromBox: true });
	assert.ok(plain && box);
	assert.equal(readSessionCookieGrant(box), "u1");
	assert.equal(sessionCookieGrantIsFromBox(plain), false);
	assert.equal(sessionCookieGrantIsFromBox(box), true);
	assert.equal(sessionCookieGrantIsFromBox("u1"), false, "a bare id");

	// The signed-in app's route (src/routes/workspace/route.tsx) signs the grant its page trades
	// for the cookie: it reads whether the request's cookie is a box's and signs that into it.
	const workspace = read("src/routes/workspace/route.tsx");
	assert.match(workspace, /sessionCookieIsFromBox\(\(await cookies\(\)\)\.get\(SESSION_COOKIE\)\?\.value\)/);
	assert.match(workspace, /signSessionCookieGrant\(ctx\.internalUserId, Date\.now\(\), \{ fromBox \}\)/);
	// The action that trades the grant for a cookie refuses one with the mark: a box's
	// cookie is kept only by its own page, an hour at a time (lib/auth/box-session.ts).
	assert.match(read("app/(workspace)/workspace/set-cookie-action.ts"), /if \(sessionCookieGrantIsFromBox\(grant\)\) return;/);
});

test("a recorder link and an OBS link made from a box's session open a box's session", async () => {
	const { mintRecorderToken, verifyRecorderToken } = await import("../lib/recorder/auth");
	assert.equal(verifyRecorderToken(mintRecorderToken({ userId: "u1", fromBox: true }))?.fromBox, true);
	assert.equal(verifyRecorderToken(mintRecorderToken({ userId: "u1" }))?.fromBox, undefined);

	const { mintObsPlayerToken, verifyObsPlayerToken } = await import("../lib/livestream/obs-player-auth");
	const { maybeRefreshObsToken } = await import("../lib/livestream/obs-ctx");
	const obs = mintObsPlayerToken({ userId: "u1", playlistId: "p1", fromBox: true, ttlMs: 60_000 });
	assert.equal(verifyObsPlayerToken(obs.token)?.fromBox, true);
	assert.equal(verifyObsPlayerToken(mintObsPlayerToken({ userId: "u1", playlistId: "p1" }).token)?.fromBox, undefined);
	// A link that is nearly out of time is renewed as what it was.
	const renewed = maybeRefreshObsToken(obs.claims);
	assert.ok(renewed);
	assert.equal(verifyObsPlayerToken(renewed)?.fromBox, true);

	// A box's session (or a link's short one) mints no new link at all: 403 (lib/auth/link-session.ts).
	assert.match(read("app/api/recorder/token/route.ts"), /if \(!sessionMayMintLinks\(cookieValue\)\)/);
	assert.match(read("app/api/livestream-playlists/route.ts"), /body\.mintObs === true && !sessionMayMintLinks\(request\.cookies\.get\(SESSION_COOKIE\)\?\.value\)/);
	// Every link cookie is marked like a box's now (lib/auth/link-session.ts), and lasts no
	// longer than the link.
	for (const path of ["app/(embeds)/recorder/authorize/route.ts", "app/(embeds)/live/obs/authorize/route.ts"]) {
		assert.match(read(path), /linkSessionSetCookie\(\{\s*userId: claims\.userId,\s*linkExpiresAt: claims\.exp,/, path);
	}
	assert.match(read("lib/auth/link-session.ts"), /signSessionCookie\(input\.userId, \{ fromBox: true, lifetimeSeconds \}\)/);
});
