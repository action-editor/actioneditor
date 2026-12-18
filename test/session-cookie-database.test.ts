/**
 * A session cookie names an account by its id in one database. actioneditor.com moved to a new
 * database on 2026-12-10 and browsers kept the cookies the old site signed: the consent page
 * showed them as signed in, and pressing Allow failed (`server_error`) because the account had
 * no `users` row. Cookies now say which database they were signed for (lib/ghl/sso.ts), and one
 * for another database, or for none, is no session.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	readSessionCookie,
	readSessionCookiePayload,
	sessionCookieDatabase,
	signSessionCookie,
	signState,
} from "../lib/ghl/sso";

process.env.GHL_SHARED_SECRET = "session-cookie-database-test-secret";
const DAY = 24 * 60 * 60 * 1000;

function withDatabase<T>(url: string | undefined, run: () => T): T {
	const saved = process.env.PUBLIC_SUPABASE_URL;
	if (url === undefined) delete process.env.PUBLIC_SUPABASE_URL;
	else process.env.PUBLIC_SUPABASE_URL = url;
	try {
		return run();
	} finally {
		if (saved === undefined) delete process.env.PUBLIC_SUPABASE_URL;
		else process.env.PUBLIC_SUPABASE_URL = saved;
	}
}

test("the database is the host of PUBLIC_SUPABASE_URL, or none", () => {
	withDatabase("https://NewRef.supabase.co/", () => assert.equal(sessionCookieDatabase(), "newref.supabase.co"));
	withDatabase(undefined, () => assert.equal(sessionCookieDatabase(), ""));
	withDatabase("not a url", () => assert.equal(sessionCookieDatabase(), ""));
});

test("a cookie is good on the database it was signed for", () => {
	withDatabase("https://new.supabase.co", () => {
		const cookie = signSessionCookie("u1");
		assert.equal(readSessionCookiePayload(cookie)?.db, "new.supabase.co");
		assert.equal(readSessionCookie(cookie), "u1");
	});
});

test("a cookie signed for another database is no session", () => {
	const cookie = withDatabase("https://old.supabase.co", () => signSessionCookie("u1"));
	withDatabase("https://new.supabase.co", () => assert.equal(readSessionCookie(cookie), null));
});

test("a cookie that names no database is no session where the server has one", () => {
	const now = Date.now();
	const unstamped = signState({ k: "session", userId: "u1", exp: now + DAY, iat: now });
	const legacy = signState({ userId: "u1", exp: now + DAY });
	withDatabase("https://new.supabase.co", () => {
		assert.equal(readSessionCookie(unstamped), null);
		assert.equal(readSessionCookie(legacy), null);
	});
	withDatabase(undefined, () => assert.equal(readSessionCookie(unstamped), "u1"));
});

test("a stamped cookie is refused where the server has no database, and a malformed stamp anywhere", () => {
	const cookie = withDatabase("https://new.supabase.co", () => signSessionCookie("u1"));
	withDatabase(undefined, () => assert.equal(readSessionCookie(cookie), null));
	const now = Date.now();
	for (const db of ["", 7, null]) {
		const bad = signState({ k: "session", userId: "u1", exp: now + DAY, iat: now, db });
		withDatabase(undefined, () => assert.equal(readSessionCookie(bad), null, `db: ${JSON.stringify(db)}`));
	}
});
