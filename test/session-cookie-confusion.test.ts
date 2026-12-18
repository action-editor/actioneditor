/**
 * `signState` (lib/ghl/sso.ts) signs any object with the key that signs the `ae_session`
 * cookie, and capability links (upload, recorder, OBS) were signed with the same secret when
 * WORKER_TOKEN_SECRET was unset. The session reader used to take any such blob with a
 * `userId`, so an OAuth state sent to a third party, or a link meant for someone else, was a
 * sign-in for its owner. These hold the fix in place: session cookies are marked and must
 * expire, other blobs name their account `u` and their kind `k`, and capability links are
 * signed with keys derived per kind.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import {
	capabilitySecret,
	capabilitySignatureValid,
	LEGACY_CAPABILITY_TOKENS_ACCEPTED_UNTIL_MS,
} from "../lib/auth/capability-key";
import { signGhlOAuthState } from "../lib/ghl/oauth-state";
import {
	LEGACY_SESSION_COOKIES_ACCEPTED_UNTIL_MS,
	readSessionCookie,
	readSessionCookiePayload,
	SESSION_COOKIE_MAX_AGE,
	sessionCookieIsFromBox,
	signSessionCookie,
	signState,
} from "../lib/ghl/sso";
import { mintObsPlayerToken, verifyObsPlayerToken } from "../lib/livestream/obs-player-auth";
import { mintRecorderToken, verifyRecorderToken } from "../lib/recorder/auth";
import { mintUploadToken, verifyUploadToken } from "../lib/upload/auth";
import { readFredirectState, signFredirectState } from "../integrations/fredirect/state";

const SHARED = "session-confusion-test-shared-secret";
process.env.GHL_SHARED_SECRET = SHARED;

/** Run with WORKER_TOKEN_SECRET set to `value` (undefined: unset), then put it back. */
function withWorkerSecret<T>(value: string | undefined, fn: () => T): T {
	const saved = process.env.WORKER_TOKEN_SECRET;
	if (value === undefined) delete process.env.WORKER_TOKEN_SECRET;
	else process.env.WORKER_TOKEN_SECRET = value;
	try {
		return fn();
	} finally {
		if (saved === undefined) delete process.env.WORKER_TOKEN_SECRET;
		else process.env.WORKER_TOKEN_SECRET = saved;
	}
}

const payloadOf = (signed: string) => JSON.parse(Buffer.from(signed.split(".")[0], "base64url").toString());
const DAY = 24 * 60 * 60 * 1000;

test("a new session cookie is marked, expires, and round-trips", () => {
	const cookie = signSessionCookie("u1");
	const payload = payloadOf(cookie);
	assert.equal(payload.k, "session");
	assert.equal(payload.userId, "u1");
	assert.equal(typeof payload.exp, "number");
	assert.equal(readSessionCookie(cookie), "u1");
	assert.equal(readSessionCookiePayload(cookie)?.legacy, false);
	assert.equal(sessionCookieIsFromBox(cookie), false);
	const box = signSessionCookie("u1", { fromBox: true });
	assert.equal(readSessionCookie(box), "u1");
	assert.equal(sessionCookieIsFromBox(box), true);
});

test("a cookie from before the mark is still read, until its date", () => {
	const now = Date.now();
	const legacy = signState({ userId: "u1", exp: now + 10 * DAY });
	if (now < LEGACY_SESSION_COOKIES_ACCEPTED_UNTIL_MS) {
		assert.equal(readSessionCookie(legacy), "u1");
		assert.equal(readSessionCookiePayload(legacy)?.legacy, true);
		const legacyBox = signState({ userId: "u1", exp: now + 10 * DAY, from: "box" });
		assert.equal(sessionCookieIsFromBox(legacyBox), true);
	}
	const at = LEGACY_SESSION_COOKIES_ACCEPTED_UNTIL_MS - 60_000;
	const old = signState({ userId: "u1", exp: at + DAY });
	assert.equal(readSessionCookiePayload(old, at)?.userId, "u1", "inside the window");
	assert.equal(readSessionCookiePayload(old, LEGACY_SESSION_COOKIES_ACCEPTED_UNTIL_MS), null, "from the date on");
	const marked = signState({ k: "session", userId: "u1", exp: LEGACY_SESSION_COOKIES_ACCEPTED_UNTIL_MS + DAY });
	assert.equal(readSessionCookiePayload(marked, LEGACY_SESSION_COOKIES_ACCEPTED_UNTIL_MS)?.userId, "u1", "marked ones stay good");
});

test("a legacy-shaped blob with any key an old session cookie never had is refused", () => {
	const now = Date.now();
	const base = { userId: "u1", exp: now + DAY };
	for (const extra of [
		{ purpose: "upload" },
		{ kind: "fredirect" },
		{ next: "/app" },
		{ origin: "https://a.test" },
		{ ts: now },
		{ jti: "j" },
		{ pipelineId: "p" },
		{ playlistId: "p" },
		{ iat: now },
		{ k: "ghl_oauth" },
		{ k: 1 },
		{ from: "person" },
	]) {
		assert.equal(readSessionCookie(signState({ ...base, ...extra })), null, JSON.stringify(extra));
	}
	// A marked cookie with an unknown key is not one either.
	assert.equal(readSessionCookie(signState({ k: "session", ...base, purpose: "upload" })), null);
});

test("a cookie without a numeric, unexpired, bounded exp is refused", () => {
	const now = Date.now();
	for (const value of [
		{ k: "session", userId: "u1" },
		{ userId: "u1" },
		{ k: "session", userId: "u1", exp: String(now + DAY) },
		{ k: "session", userId: "u1", exp: null },
		{ k: "session", userId: "u1", exp: now - 1 },
		{ userId: "u1", exp: now - 1 },
		{ k: "session", userId: "u1", exp: now + SESSION_COOKIE_MAX_AGE * 1000 + DAY },
		{ k: "session", userId: "", exp: now + DAY },
		{ k: "session", userId: 5, exp: now + DAY },
	]) {
		assert.equal(readSessionCookie(signState(value)), null, JSON.stringify(value));
		assert.equal(sessionCookieIsFromBox(signState({ ...value, from: "box" })), false, JSON.stringify(value));
	}
	assert.equal(readSessionCookie(signState(["u1"])), null);
	assert.equal(readSessionCookie(signState("u1")), null);
	assert.equal(readSessionCookie(signState(null)), null);
});

test("the fRedirect and HighLevel states are not session cookies, and each reads only its own", () => {
	const fr = signFredirectState({ userId: "u1", next: "/app/settings", origin: "https://actioneditor.com" });
	assert.equal(readSessionCookie(fr), null);
	assert.equal(sessionCookieIsFromBox(fr), false);
	assert.equal("userId" in payloadOf(fr), false);
	assert.deepEqual(readFredirectState(fr), { userId: "u1", next: "/app/settings", origin: "https://actioneditor.com" });

	const ghl = signGhlOAuthState("u1");
	assert.equal(readSessionCookie(ghl), null);
	assert.equal("userId" in payloadOf(ghl), false);

	assert.equal(readFredirectState(ghl), null, "a HighLevel state is not an fRedirect state");
	assert.equal(readFredirectState(signSessionCookie("u1")), null, "nor is a session cookie");
	// The old fRedirect shape (no expiry, userId) is refused: a connect started before the deploy fails once.
	assert.equal(
		readFredirectState(signState({ kind: "fredirect", userId: "u1", next: "/", origin: "https://a.test", ts: Date.now() })),
		null,
	);
	const now = Date.now();
	assert.equal(readFredirectState(signFredirectState({ userId: "u1", next: "/", origin: "o" }, now - 16 * 60_000), now), null, "expired");
	assert.equal(readFredirectState(signState({ k: "fredirect", u: "u1", n: "/", o: "o" })), null, "no expiry");
});

const mint = {
	upload: () => mintUploadToken({ userId: "u1" }).token,
	recorder: () => mintRecorderToken({ userId: "u1" }),
	"obs-player": () => mintObsPlayerToken({ userId: "u1", playlistId: "p1" }).token,
} as const;

const verify = {
	upload: (t: string) => verifyUploadToken(t)?.userId ?? null,
	recorder: (t: string) => verifyRecorderToken(t)?.userId ?? null,
	"obs-player": (t: string) => verifyObsPlayerToken(t)?.userId ?? null,
} as const;

const KINDS = ["upload", "recorder", "obs-player"] as const;

for (const [label, workerSecret] of [
	["WORKER_TOKEN_SECRET unset", undefined],
	["WORKER_TOKEN_SECRET empty", ""],
	["WORKER_TOKEN_SECRET set", "a-separate-worker-secret"],
	["WORKER_TOKEN_SECRET equal to GHL_SHARED_SECRET", SHARED],
] as const) {
	test(`${label}: capability links verify with their own verifier and are never a session`, () => {
		withWorkerSecret(workerSecret, () => {
			assert.equal(capabilitySecret(), workerSecret || SHARED);
			for (const kind of KINDS) {
				const token = mint[kind]();
				assert.equal(verify[kind](token), "u1", `${kind} verifies`);
				assert.equal(readSessionCookie(token), null, `${kind} is not a session`);
				assert.equal(sessionCookieIsFromBox(token), false);
				for (const other of KINDS) {
					if (other !== kind) assert.equal(verify[other](token), null, `${kind} is not a ${other} token`);
				}
				const [body, sig] = token.split(".");
				assert.equal(capabilitySignatureValid(kind, body, sig), true);
				for (const other of KINDS) {
					if (other !== kind) assert.equal(capabilitySignatureValid(other, body, sig), false, `${kind} MAC under ${other} key`);
				}
				// Not the session MAC: signState over the same body gives a different signature.
				assert.notEqual(signState(payloadOf(token)).split(".")[1], sig);
			}
		});
	});
}

test("a token signed the old way (with the secret itself) works only in its own verifier, only inside the grace window", () => {
	withWorkerSecret(undefined, () => {
		const now = Date.now();
		const claims = {
			upload: { userId: "u1", jti: "j1", maxFiles: 1, maxTotalBytes: 10, purpose: "upload", exp: now + DAY },
			recorder: { userId: "u1", purpose: "recorder", exp: now + DAY },
			"obs-player": { userId: "u1", playlistId: "p1", purpose: "obs-player", exp: now + DAY },
		} as const;
		for (const kind of KINDS) {
			const body = Buffer.from(JSON.stringify(claims[kind])).toString("base64url");
			const sig = createHmac("sha256", SHARED).update(body).digest("base64url");
			const old = `${body}.${sig}`;
			// The old upload/recorder/OBS token was signState's format under the same secret:
			// the session reader must refuse it whatever the date (it has no session mark).
			assert.equal(readSessionCookie(old), null, `${kind}: never a session`);

			const inside = LEGACY_CAPABILITY_TOKENS_ACCEPTED_UNTIL_MS - 1;
			assert.equal(capabilitySignatureValid(kind, body, sig, inside), true, `${kind}: inside the window`);
			assert.equal(capabilitySignatureValid(kind, body, sig, LEGACY_CAPABILITY_TOKENS_ACCEPTED_UNTIL_MS), false, `${kind}: after it`);
			if (now < LEGACY_CAPABILITY_TOKENS_ACCEPTED_UNTIL_MS) {
				assert.equal(verify[kind](old), "u1", `${kind}: its own verifier takes it`);
			} else {
				assert.equal(verify[kind](old), null, `${kind}: the window has closed`);
			}
			for (const other of KINDS) {
				if (other !== kind) assert.equal(verify[other](old), null, `${kind}: not a ${other} token`);
			}
		}
	});
});

test("with no secret at all nothing is minted or verified", () => {
	const saved = process.env.GHL_SHARED_SECRET;
	try {
		withWorkerSecret("", () => {
			process.env.GHL_SHARED_SECRET = "   ";
			assert.equal(capabilitySecret(), null);
			assert.throws(() => mintUploadToken({ userId: "u1" }), /WORKER_TOKEN_SECRET/);
			assert.equal(capabilitySignatureValid("upload", "a", "b"), false);
		});
	} finally {
		process.env.GHL_SHARED_SECRET = saved;
	}
});
