/**
 * The routes of a person's own AI keys refuse a worker box's session
 * (lib/llm/own-keys/session.ts). How a box's cookie is marked, and kept marked, is in
 * test/box-session.test.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { AppRequest } from "@/src/web/http";

process.env.GHL_SHARED_SECRET ||= "box-session-test-secret";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("the own AI key routes refuse a box's cookie before anything is read, and a missing cookie is still a 401", async () => {
	const { SESSION_COOKIE, signSessionCookie } = await import("../lib/ghl/sso");
	const { ownKeyRouteUser } = await import("../lib/llm/own-keys/session");
	const withCookie = (value?: string) =>
		new AppRequest("https://app.test/api/user/ai-keys", {
			headers: value ? { cookie: `${SESSION_COOKIE}=${value}` } : {},
		});

	const box = await ownKeyRouteUser(withCookie(signSessionCookie("u1", { fromBox: true })));
	assert.equal(box.ok, false);
	if (!box.ok) {
		assert.equal(box.response.status, 403);
		assert.deepEqual(await box.response.json(), { error: "box_session" });
	}

	const none = await ownKeyRouteUser(withCookie());
	assert.equal(none.ok, false);
	if (!none.ok) assert.equal(none.response.status, 401);
});

test("every own AI key route asks the one helper who is calling", () => {
	for (const path of [
		"app/api/user/ai-keys/route.ts",
		"app/api/user/ai-keys/models/route.ts",
		"app/api/llm/own-key/complete/route.ts",
	]) {
		const src = read(path);
		assert.match(src, /ownKeyRouteUser\(request\)/, path);
		assert.doesNotMatch(src, /getSessionUserForRequest|readSessionCookie/, `${path} reads the session only through the helper`);
	}
});
