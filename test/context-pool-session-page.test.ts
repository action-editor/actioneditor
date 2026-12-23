/**
 * An editor session that is the first thing a box opens for a person: the
 * context's own page is their ordinary page (it takes every other job), and the
 * session gets a page of its own. Opened with the session's address, the first
 * page was a second copy of the session and the person's other jobs sat pending.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ContextPool } from "../workers/ai-image-video/src/context-pool.mjs";

const USER = "user-1";
const url = (claims: Record<string, unknown>) =>
	`https://site.test/worker/authorize?token=${Buffer.from(JSON.stringify({ userId: USER, ...claims })).toString("base64url")}.sig`;
const SESSION_URL = url({ sessionId: "s1", templateId: "t1" });
const PLAIN_URL = url({});

function fakePage() {
	const page = {
		closed: false,
		went: [] as string[],
		isClosed: () => page.closed,
		on: () => {},
		goto: async (to: string) => {
			page.went.push(to);
		},
		waitForFunction: async () => {},
		evaluate: async () => 0,
		close: async () => {
			page.closed = true;
		},
	};
	return page;
}

function pool() {
	const p = new ContextPool();
	const launched: string[] = [];
	const opened: ReturnType<typeof fakePage>[] = [];
	const main = fakePage();
	const context = {
		newPage: async () => {
			const page = fakePage();
			opened.push(page);
			return page;
		},
		close: async () => {},
	};
	const stub = p as unknown as { _launch: (userId: string, authorizeUrl: string) => Promise<unknown>; reapOrphans: () => number };
	stub.reapOrphans = () => 0;
	stub._launch = async (userId, authorizeUrl) => {
		launched.push(authorizeUrl);
		const entry = { context, page: main, dir: "/nowhere", lastUsed: 0, missedPings: 0, pinned: false, sessionPages: new Map() };
		p.entries.set(userId, entry as never);
		return entry;
	};
	return { p, launched, opened, main };
}

test("a session that opens the context gives the person an ordinary page first", async () => {
	const { p, launched, opened } = pool();
	const page = await p.ensureSessionPage({ userId: USER, authorizeUrl: SESSION_URL, contextAuthorizeUrl: PLAIN_URL, sessionId: "s1" });
	assert.deepEqual(launched, [PLAIN_URL]);
	assert.equal(opened.length, 1);
	assert.deepEqual(opened[0].went, [SESSION_URL]);
	assert.equal(page, opened[0] as never);
	assert.deepEqual(p.heldSessionIds(), ["s1"]);
	// The same session again opens nothing.
	await p.ensureSessionPage({ userId: USER, authorizeUrl: SESSION_URL, contextAuthorizeUrl: PLAIN_URL, sessionId: "s1" });
	assert.equal(launched.length, 1);
	assert.equal(opened.length, 1);
});

test("an open context is kept, and a site that sends no ordinary address still opens the session", async () => {
	const { p, launched, opened } = pool();
	await p.ensureSessionPage({ userId: USER, authorizeUrl: SESSION_URL, sessionId: "s1" });
	assert.deepEqual(launched, [SESSION_URL]);
	await p.ensureSessionPage({ userId: USER, authorizeUrl: url({ sessionId: "s2" }), contextAuthorizeUrl: PLAIN_URL, sessionId: "s2" });
	assert.equal(launched.length, 1);
	assert.ok(opened.length >= 2);
});

test("another person's ordinary address is refused", async () => {
	const { p, launched } = pool();
	const other = `https://site.test/worker/authorize?token=${Buffer.from(JSON.stringify({ userId: "user-2" })).toString("base64url")}.sig`;
	await assert.rejects(p.ensureSessionPage({ userId: USER, authorizeUrl: SESSION_URL, contextAuthorizeUrl: other, sessionId: "s1" }), /different user/);
	assert.equal(launched.length, 0);
});

test("the site sends the ordinary address and the controller passes it on", () => {
	const route = readFileSync("app/api/worker/pending/route.ts", "utf8");
	const fn = route.slice(route.indexOf("async function workerEditorSessions"), route.indexOf("async function takePrefetchRequests"));
	const plain = fn.slice(fn.indexOf("contextAuthorizeUrl: mintAuthorizeUrl({"));
	assert.ok(plain.length > 0);
	// The ordinary page's address names no session and no template.
	assert.doesNotMatch(plain.slice(0, plain.indexOf("})")), /sessionId|templateId/);
	const controller = readFileSync("workers/ai-image-video/src/controller.mjs", "utf8");
	assert.match(controller, /contextAuthorizeUrl: s\.contextAuthorizeUrl \?\? null/);
});
