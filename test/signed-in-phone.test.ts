/**
 * signed-in-phone.test.ts: a signed-in account opens its editor on a phone
 * with one load of the template, and a failure there says what broke.
 *
 * The signed-in path (/app, the experience, the editor) rendered in WebKit with
 * an iPhone profile, but every load ran the whole editor load twice: the
 * experience layout wrote the session cookie through a Server Action on every
 * visit, the action re-rendered the page, and the editor host took the template
 * it was sent again as a new one (two copies of each video in memory). Now the
 * cookie is written only when the request lacked a good one, and the host keeps
 * the template it has while the content is the same. The action took any user
 * id it was sent and signed a session for it; it now takes only a grant the
 * server signed for the account it verified. The experience error page names no
 * cause it cannot know and prints the message and digest for a screenshot.
 */

import * as intlModule from "use-intl";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type ComponentType, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Module from "node:module";
import messages from "../lib/i18n/messages/en";
import { STANDALONE_DARK } from "../lib/theme/standalone-page";

process.env.GHL_SHARED_SECRET ||= "signed-in-phone-test-secret";

const EXP = "app/(workspace)/workspace";
const HOST = `${EXP}/media/editor/[templateId]/editor-host.tsx`;
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

/** Run with another GHL_SHARED_SECRET (undefined: none), then put the test's back. */
function withSecret<T>(secret: string | undefined, run: () => T): T {
	const saved = process.env.GHL_SHARED_SECRET;
	if (secret === undefined) delete process.env.GHL_SHARED_SECRET;
	else process.env.GHL_SHARED_SECRET = secret;
	try {
		return run();
	} finally {
		if (saved === undefined) delete process.env.GHL_SHARED_SECRET;
		else process.env.GHL_SHARED_SECRET = saved;
	}
}

test("the session cookie is written only when the request lacked a good one for this account", async () => {
	const { sessionCookieNeedsWrite, SESSION_COOKIE_RENEW_WITHIN_MS } = await import("../lib/auth/first-party-session");
	const { signState, signSessionCookie } = await import("../lib/ghl/sso");
	const now = Date.now();
	const cookie = (payload: unknown) => signState(payload);

	assert.equal(sessionCookieNeedsWrite(signSessionCookie("u1"), "u1", now), false, "a fresh cookie for this account");
	assert.equal(
		sessionCookieNeedsWrite(cookie({ k: "session", userId: "u1", exp: now + SESSION_COOKIE_RENEW_WITHIN_MS + 60_000 }), "u1", now),
		false,
		"more than a week left",
	);
	assert.equal(
		sessionCookieNeedsWrite(cookie({ userId: "u1", exp: now + SESSION_COOKIE_RENEW_WITHIN_MS + 60_000 }), "u1", now),
		true,
		"a cookie from before the session mark is rewritten in the new shape",
	);

	assert.equal(sessionCookieNeedsWrite(undefined, "u1", now), true, "no cookie");
	assert.equal(sessionCookieNeedsWrite("", "u1", now), true, "an empty cookie");
	assert.equal(sessionCookieNeedsWrite("not.signed", "u1", now), true, "a cookie that does not verify");
	assert.equal(
		sessionCookieNeedsWrite(
			withSecret("another-secret", () => signSessionCookie("u1")),
			"u1",
			now,
		),
		true,
		"a cookie signed with another key",
	);
	assert.equal(sessionCookieNeedsWrite(signSessionCookie("u2"), "u1", now), true, "another account's cookie");
	assert.equal(sessionCookieNeedsWrite(cookie({ userId: "u1" }), "u1", now), true, "a cookie without an expiry");
	assert.equal(
		sessionCookieNeedsWrite(cookie({ k: "session", userId: "u1", exp: now + SESSION_COOKIE_RENEW_WITHIN_MS - 1 }), "u1", now),
		true,
		"less than a week left: renewed",
	);
	assert.equal(sessionCookieNeedsWrite(cookie({ userId: "u1", exp: now - 1 }), "u1", now), true, "expired");
	assert.equal(sessionCookieNeedsWrite(cookie({ userId: "", exp: now + 1e9 }), "", now), true, "no account");

	// The signed-in app's route signs a grant only then, and the page trades it for the cookie.
	const route = src("src/routes/workspace/route.tsx");
	assert.match(
		route,
		/const needsCookie =\s*sessionCookieNeedsWrite\(\(await cookies\(\)\)\.get\(SESSION_COOKIE\)\?\.value, ctx\.internalUserId\);/,
	);
	assert.match(route, /sessionGrant: needsCookie \? signSessionCookieGrant\(ctx\.internalUserId, Date\.now\(\), \{ fromBox \}\) : null,/);
	assert.match(route, /<SetSessionCookieClient grant=\{sessionGrant\} \/>/);
});

test("the cookie action takes a grant the server signed, never a bare user id", async () => {
	const { readSessionCookieGrant, SESSION_COOKIE_GRANT_TTL_MS, signSessionCookieGrant } = await import(
		"../lib/auth/first-party-session"
	);
	const { readSessionCookie, signSessionCookie } = await import("../lib/ghl/sso");
	const now = Date.now();

	const grant = signSessionCookieGrant("u1", now);
	assert.ok(grant);
	assert.equal(readSessionCookieGrant(grant, now), "u1");
	assert.equal(readSessionCookieGrant(grant, now + SESSION_COOKIE_GRANT_TTL_MS + 1), null, "stale");
	assert.equal(readSessionCookieGrant("u1", now), null, "a bare id");
	assert.equal(readSessionCookieGrant(signSessionCookie("u1"), now), null, "a session cookie is not a grant");
	assert.equal(readSessionCookie(grant), null, "a grant is not a session cookie");
	assert.equal(
		readSessionCookieGrant(
			withSecret("another-secret", () => signSessionCookieGrant("u1", now)),
			now,
		),
		null,
		"signed with another key",
	);
	assert.equal(readSessionCookieGrant(undefined, now), null);
	assert.equal(readSessionCookieGrant({ sessionCookieFor: "u1", exp: now + 1000 }, now), null, "an unsigned object");
	assert.equal(signSessionCookieGrant("", now), null, "no account");
	assert.equal(
		withSecret(undefined, () => signSessionCookieGrant("u1", now)),
		null,
		"no secret: no grant, and no throw in the layout",
	);

	// A bare id or a forged grant returns before the cookie jar is touched.
	const { setSessionCookieAction } = await import(`../${EXP}/set-cookie-action`);
	assert.equal(await setSessionCookieAction("u1"), undefined);
	assert.equal(await setSessionCookieAction(withSecret("another-secret", () => signSessionCookieGrant("u1")) ?? ""), undefined);

	const action = src(`${EXP}/set-cookie-action.ts`);
	assert.match(action, /^"use server";/);
	assert.match(
		action,
		/export async function setSessionCookieAction\(grant: string\) \{\n\tconst internalUserId = readSessionCookieGrant\(grant\);\n\tif \(!internalUserId\) return;\n/,
	);
	const wrapper = src(`${EXP}/set-session-cookie.tsx`);
	assert.doesNotMatch(wrapper, /"use client"/, "the grant is signed on the server");
	assert.match(wrapper, /grant=\{write \? signSessionCookieGrant\(internalUserId, Date\.now\(\), \{ fromBox \}\) : null\}/);
	const client = src(`${EXP}/set-session-cookie-client.tsx`);
	assert.match(client, /^"use client";/);
	assert.match(
		client,
		/if \(!grant\) return;\n\t\tsetSessionCookieAction\(grant\)/,
	);
});

test("the editor host keeps the template it has while the content is the same", async () => {
	const { keepSameContent } = await import(`../${EXP}/media/editor/[templateId]/same-content`);
	type Edit = { timeline: { tracks: { clips: unknown[] }[] }; output: { size: { width: number; height: number } } };
	const first: Edit = {
		timeline: { tracks: [{ clips: [{ asset: { type: "video", src: "a.mp4" } }] }] },
		output: { size: { width: 1080, height: 1920 } },
	};

	let memo = keepSameContent(null, first);
	assert.equal(memo.output, first);
	assert.equal(keepSameContent(memo, first), memo, "the same object");

	const resent = structuredClone(first);
	memo = keepSameContent(memo, resent);
	assert.equal(memo.output, first, "the same content sent again keeps the first object");

	// The content is read on arrival: the load changing its object is not a new edit.
	first.timeline.tracks.push({ clips: [] });
	memo = keepSameContent(memo, structuredClone(resent));
	assert.equal(memo.output, first);

	const changed = structuredClone(resent);
	changed.output.size.width = 720;
	memo = keepSameContent(memo, changed);
	assert.equal(memo.output, changed, "a changed edit is a new load");

	const empty = keepSameContent(null, undefined);
	assert.equal(empty.output, undefined);
	assert.equal(keepSameContent(empty, undefined), empty);

	const cyclic: Record<string, unknown> = {};
	cyclic.self = cyclic;
	const unreadable = keepSameContent(null, cyclic);
	assert.equal(unreadable.output, cyclic, "a value that is not JSON does not throw in render");
	const other: Record<string, unknown> = {};
	other.self = other;
	assert.equal(keepSameContent(unreadable, other).output, other, "and is always new");

	const host = src(HOST);
	assert.match(host, /memo\.current = keepSameContent\(memo\.current, value\);/);
	assert.match(host, /const loadEdit = useSameContent\(initialEdit\);/);
	assert.match(host, /shotstackToOpenReel\(loadEdit as ShotstackEdit,/);
	assert.match(host, /\}, \[loadEdit, templateId, templateName\]\);/);
	assert.doesNotMatch(host, /shotstackToOpenReel\(initialEdit/);
	assert.doesNotMatch(host, /\[initialEdit, templateId, templateName\]/);
});

test("the experience error page names no cause it cannot know and prints the message and digest", async () => {
	const page = src(`${EXP}/error.tsx`);
	assert.match(page, /^"use client";\n/);
	assert.match(page, /^export default function \w+\(\{ error, retry \}: \{ error: unknown; retry: \(\) => void \}\)/m);
	assert.match(page, /onClick=\{\(\) => window\.location\.reload\(\)\}/);
	assert.match(page, /onClick=\{\(\) => retry\(\)\}/);

	type Props = { error: unknown; retry: () => void };
	const { default: ExperienceError } = (await import(`../${EXP}/error`)) as { default: ComponentType<Props> };
	const error = Object.assign(new Error("Supabase timed out"), { digest: "904322167" });
	// The page reads its words through use-intl, so it renders inside the provider with the English messages.
	const { IntlProvider } = intlModule;
	const html = renderToStaticMarkup(
		// biome-ignore lint/correctness/noChildrenProp: the provider's props type requires children
		createElement(IntlProvider, { locale: "en", timeZone: "UTC", messages, children: createElement(ExperienceError, { error, retry: () => {} }) }),
	);
	assert.match(html, /open your workspace/);
	assert.match(html, /Supabase timed out\ndigest: 904322167/);
	assert.match(html, />Reload</);
	assert.match(html, />Try again</);
	assert.ok(html.includes(`background-color:${STANDALONE_DARK.page}`), "dark without the stylesheet");
	assert.doesNotMatch(html, /Whop|sign in/i, "no session blame");

	const { describeError } = await import(`../${EXP}/describe-error`);
	assert.equal(describeError(new Error("boom")), "boom");
	assert.equal(describeError(new TypeError("x is not a function")), "TypeError: x is not a function");
	assert.equal(describeError(Object.assign(new Error("boom"), { digest: "42" })), "boom\ndigest: 42");
	assert.equal(describeError("plain"), "plain");
	assert.equal(describeError(null), "null");
	assert.equal(describeError(new Error("x".repeat(700))).length, 600);
	const hostile = {
		get message(): string {
			throw new Error("no");
		},
	};
	assert.equal(describeError(hostile), "Unknown error");
});
