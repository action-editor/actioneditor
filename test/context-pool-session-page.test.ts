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

/** An ordinary page that answers the pool's reads, with one edit open beside it. */
async function openWithAnEdit(answers: { jobs?: number; pipeline?: string | null; parked?: boolean; goto?: () => Promise<void> } = {}) {
	const made = pool();
	const answer = async (fn: () => unknown) => {
		const source = String(fn);
		if (source.includes("__workerActiveJobs")) return answers.jobs ?? 0;
		if (source.includes("__workerPipelineId")) return answers.pipeline ?? null;
		if (source.includes("__parkSession")) return answers.parked ?? true;
		return 0;
	};
	made.main.evaluate = answer as never;
	if (answers.goto) made.main.goto = answers.goto as never;
	await made.p.ensure({ userId: USER, authorizeUrl: PLAIN_URL, pipelineId: "p1" });
	const entry = made.p.entries.get(USER) as unknown as { pipelineId: string | null };
	entry.pipelineId = "p1";
	const edit = await made.p.ensureSessionPage({ userId: USER, authorizeUrl: SESSION_URL, contextAuthorizeUrl: PLAIN_URL, sessionId: "s1" });
	(edit as unknown as { evaluate: unknown }).evaluate = answer;
	return { ...made, edit: edit as unknown as ReturnType<typeof fakePage>, entry };
}
const OTHER_PIPELINE = url({ pipelineId: "p2" });

test("a video run for another pipeline loads the ordinary page again and leaves the open edit up", async () => {
	// Live 2026-12-26: a run for another pipeline closed the browser, and an edit went with it.
	const { p, launched, main, edit, entry } = await openWithAnEdit();
	const got = await p.ensure({ userId: USER, authorizeUrl: OTHER_PIPELINE, pipelineId: "p2" });
	assert.equal(got, entry as never, "the same browser");
	assert.equal(launched.length, 1, "nothing new was launched");
	assert.deepEqual(main.went, [OTHER_PIPELINE]);
	assert.equal(p.pipelineOf(USER), "p2");
	assert.equal(edit.closed, false);
	assert.deepEqual(p.heldSessionIds(), ["s1"]);
	// Asked again for the one now open, it stays put.
	await p.ensure({ userId: USER, authorizeUrl: OTHER_PIPELINE, pipelineId: "p2" });
	assert.equal(main.went.length, 1);
});

test("a page that has opened that pipeline itself is not loaded again", async () => {
	const { p, launched, main } = await openWithAnEdit({ pipeline: "p2" });
	await p.ensure({ userId: USER, authorizeUrl: OTHER_PIPELINE, pipelineId: "p2" });
	assert.deepEqual([main.went, launched.length, p.pipelineOf(USER)], [[], 1, "p2"]);
	// Then a run for the first one, which the page does not hold any more.
	await p.ensure({ userId: USER, authorizeUrl: PLAIN_URL, pipelineId: "p1" });
	assert.deepEqual([main.went, p.pipelineOf(USER)], [[PLAIN_URL], "p1"]);
});

test("a page with a job on it is not taken away for another pipeline", async () => {
	const { p, launched, main } = await openWithAnEdit({ jobs: 1 });
	await assert.rejects(p.ensure({ userId: USER, authorizeUrl: OTHER_PIPELINE, pipelineId: "p2", waitMs: 0 }), { status: 503 });
	assert.deepEqual(main.went, []);
	assert.equal(launched.length, 1);
	assert.equal(p.pipelineOf(USER), "p1");
});

test("a page that does not come back starts over, and never a second browser beside an edit that did not save", async () => {
	const fails = async () => {
		throw new Error("net::ERR_ABORTED");
	};
	const saved = await openWithAnEdit({ goto: fails });
	await saved.p.ensure({ userId: USER, authorizeUrl: OTHER_PIPELINE, pipelineId: "p2" });
	assert.deepEqual(saved.launched, [PLAIN_URL, OTHER_PIPELINE], "closed, then opened again");

	const unsaved = await openWithAnEdit({ goto: fails, parked: false });
	await assert.rejects(unsaved.p.ensure({ userId: USER, authorizeUrl: OTHER_PIPELINE, pipelineId: "p2" }), { status: 503 });
	assert.deepEqual(unsaved.launched, [PLAIN_URL], "the browser with the unsaved edit is the only one");
	assert.deepEqual(unsaved.p.heldSessionIds(), ["s1"]);

	// The same when the ordinary page is gone and only the edit's is left.
	const alone = await openWithAnEdit({ parked: false });
	alone.main.closed = true;
	await assert.rejects(alone.p.ensure({ userId: USER, authorizeUrl: PLAIN_URL, pipelineId: "p1" }), { status: 503 });
	await assert.rejects(alone.p.ensureSessionPage({ userId: USER, authorizeUrl: url({ sessionId: "s2" }), sessionId: "s2" }), { status: 503 });
	assert.equal(alone.launched.length, 1);
	assert.equal(alone.edit.closed, false);
});

test("the drain opens another pipeline in the page, and closes the browser only when that page is stuck", () => {
	const controller = readFileSync("workers/ai-image-video/src/controller.mjs", "utf8");
	const drain = controller.slice(controller.indexOf("for (const u of drainUsers)"), controller.indexOf('tick.mark("open-contexts")'));
	assert.match(drain, /if \(!u\.pipelineId \|\| u\.pipelineId === pool\.pipelineOf\(u\.userId\)\) \{[\s\S]{0,300}if \(!\(await pool\.close\(u\.userId\)\)\) continue;/);
	// It has a slot already, so a full machine is no reason to leave it waiting.
	assert.match(drain, /if \(!pool\.has\(u\.userId\) && pool\.size\(\) >= config\.maxContexts\) break;/);
	assert.match(drain, /waitMs: 0,/);
	assert.match(drain, /if \(e\?\.status === 503\) continue;/);
	// Opening an edit does not restart the wait of a video run for the ordinary page.
	const route = readFileSync("app/api/worker/pending/route.ts", "utf8");
	assert.match(route, /const pages = s\.topic === EDITOR_REALM_PRESENCE_TOPIC \? editConnectedAt : workerConnectedAt;/);
	assert.match(route, /workerConnectedAt\.get\(u\.userId\) \?\? editConnectedAt\.get\(u\.userId\)/);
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
