/**
 * The open page of a machine that the site leaves alone (lib/fleet/quiet.ts): it asks for nothing and is
 * not online until the machine is called. And a page whose sign-in ran out, which lasts a day at most: until
 * 2026-12-30 it took no job any more, and its person's jobs waited there until the machine started again.
 */
import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { createElement } from "react";
import WorkerBoot from "../app/(embeds)/worker/worker-boot";
// Loaded before the stand-in window below, which is no real page for the editor's code to load into.
import "../packages/actioneditor-editor/editor/timeline/remote-edits";
import { _pollForTests, getMcpRelayActiveCount, registerMcpRelayHandlers, setMcpRelayResting } from "../packages/actioneditor-editor/services/mcp-relay-client";
import { config, keepsIdlePages } from "../workers/ai-image-video/src/config.mjs";
import { ContextPool } from "../workers/ai-image-video/src/context-pool.mjs";
import { mount } from "./helpers/dom";

const USER = "0a000000-0000-4000-8000-000000000001";
const MIN = 60_000;

/** The site as a machine's page meets it: what it was asked, the jobs it hands out, and whether it knows the page. */
function theSite() {
	const site = { asked: [] as string[], jobs: [] as Array<{ id: string; tool: string; args: object; created_at: string }>, signedIn: true, slowHello: 0 };
	const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
	globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		if (url.startsWith("/api/presence")) {
			const { action } = JSON.parse(init?.body ?? "{}") as { action: string };
			if (action === "connect" && site.slowHello) await new Promise((r) => setTimeout(r, site.slowHello));
			site.asked.push(action);
			return site.signedIn ? answer({ ok: true }) : answer({ error: "unauthenticated" }, 401);
		}
		if (!url.startsWith("/api/mcp/jobs")) return answer({}, 404);
		if (!site.signedIn) return answer({ error: "Unauthorized" }, 401);
		if (method === "GET") {
			site.asked.push("jobs?");
			return answer({ jobs: site.jobs });
		}
		const { jobId, status } = JSON.parse(init?.body ?? "{}") as { jobId: string; status?: string };
		if (method === "POST") site.jobs = site.jobs.filter((job) => job.id !== jobId);
		else if (status) site.asked.push(`${jobId} ${status}`);
		return answer(method === "POST" ? { claimed: true } : { ok: true });
	}) as typeof fetch;
	return site;
}
type MachinePage = { __workerRest: (on: boolean) => boolean; __workerSignedOut?: boolean };
const settle = () => new Promise((r) => setTimeout(r, 60));

test("a machine's page rests with its machine: no question, not online, and it looks at once when that is over", async (t) => {
	const real = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = real;
	});
	const site = theSite();
	// Its two clocks, turned by hand: a minute's sign that it is here, and the ten seconds between two questions.
	const clocks: Array<() => void> = [];
	const setInterval = t.mock.method(globalThis, "setInterval", ((fn: () => void) => clocks.push(fn)) as never);
	await mount(t, createElement(WorkerBoot, { userId: USER, instanceId: "wf-clore-c-house-editor-1" }));
	const page = window as unknown as MachinePage;
	// Its tools load first.
	for (let i = 0; i < 300 && !site.asked.includes("jobs?"); i++) await settle();
	assert.deepEqual(site.asked, ["connect", "jobs?"]);
	setInterval.mock.restore();
	const timePasses = async () => {
		for (const turn of clocks) turn();
		await settle();
	};
	site.asked = [];
	await timePasses();
	assert.deepEqual([...site.asked].sort(), ["heartbeat", "jobs?"]);

	site.asked = [];
	assert.equal(page.__workerRest(true), true);
	assert.equal(page.__workerRest(true), true);
	await settle();
	await timePasses();
	assert.deepEqual(site.asked, ["disconnect"], "said once, and nothing else");

	assert.equal(page.__workerRest(false), false);
	assert.equal(page.__workerRest(false), false);
	await settle();
	assert.deepEqual([...site.asked].sort(), ["connect", "disconnect", "jobs?"]);
	await timePasses();
	assert.deepEqual([...site.asked].sort(), ["connect", "disconnect", "heartbeat", "jobs?", "jobs?"]);

	// Told both in one moment: the page ends offline, whichever of the two took longer on its way.
	site.asked = [];
	site.slowHello = 30;
	page.__workerRest(true);
	page.__workerRest(false);
	page.__workerRest(true);
	await settle();
	await settle();
	assert.deepEqual(site.asked.filter((said) => said !== "jobs?"), ["disconnect", "connect", "disconnect"]);
	site.slowHello = 0;

	// The site does not know the page any more: it says so where the machine reads it.
	assert.equal(page.__workerSignedOut, false);
	site.signedIn = false;
	page.__workerRest(false);
	await settle();
	assert.equal(page.__workerSignedOut, true);
	site.signedIn = true;
	page.__workerRest(true);
	page.__workerRest(false);
	await settle();
	assert.equal(page.__workerSignedOut, false);
});

/** A window that says it is a machine's page, until the test is over. */
function standInPage(t: TestContext) {
	const real = { fetch: globalThis.fetch, window: Object.getOwnPropertyDescriptor(globalThis, "window"), document: Object.getOwnPropertyDescriptor(globalThis, "document") };
	t.after(() => {
		globalThis.fetch = real.fetch;
		for (const name of ["window", "document"] as const) {
			const was = real[name];
			if (was) Object.defineProperty(globalThis, name, was);
			else Reflect.deleteProperty(globalThis, name);
		}
	});
	const nobody = { addEventListener() {}, removeEventListener() {} };
	Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { __isSaladWorker: true, __workerInstanceId: "wf-clore-c-house-editor-1", ...nobody, location: { origin: "https://example.test" } } });
	Object.defineProperty(globalThis, "document", { configurable: true, writable: true, value: { visibilityState: "hidden", ...nobody, querySelector: () => null } });
}

test("a page with a job does not rest, and one that rests finds its job as soon as it is told", async (t) => {
	standInPage(t);
	const site = theSite();
	let end: (() => void) | undefined;
	registerMcpRelayHandlers({ template_render_image: () => new Promise((done) => (end = () => done({ ok: true }))) });
	const job = (id: string) => ({ id, tool: "template_render_image", args: {}, created_at: new Date().toISOString() });

	assert.equal(setMcpRelayResting(true), true);
	site.jobs = [job("first")];
	assert.equal(setMcpRelayResting(false), false);
	for (let i = 0; i < 100 && getMcpRelayActiveCount() === 0; i++) await settle();
	assert.equal(getMcpRelayActiveCount(), 1, "nobody had to wait for the next question");
	assert.equal(setMcpRelayResting(true), false, "it is at work");
	for (let i = 0; i < 100 && !end; i++) await settle();
	end?.();
	for (let i = 0; i < 100 && getMcpRelayActiveCount() > 0; i++) await settle();
	assert.deepEqual(site.asked, ["jobs?", "first done"]);
	assert.equal(setMcpRelayResting(true), true);
	setMcpRelayResting(false);
	await _pollForTests();
});

test("a page that an AI app is editing in does not rest: what it added is nowhere else, and its next call comes to this page", async (t) => {
	standInPage(t);
	const site = theSite();
	const calls = ["editor_add_text", "editor_save_template"];
	registerMcpRelayHandlers(Object.fromEntries(calls.map((tool) => [tool, async () => ({ ok: true })])));
	let later = 0;
	const now = Date.now;
	t.mock.method(Date, "now", () => now() + later);
	const run = async (tool: string, args: object = {}) => {
		site.jobs = [{ id: `${tool} at ${later / MIN}`, tool, args, created_at: new Date(Date.now()).toISOString() }];
		for (let i = 0; i < 100 && (site.jobs.length > 0 || getMcpRelayActiveCount() > 0); i++) {
			await _pollForTests();
			await settle();
		}
		assert.ok(site.asked.includes(`${tool} at ${later / MIN} done`), `${tool} ran: ${site.asked}`);
	};

	// A HighLevel workflow's saved call is no part of a person's edit.
	await run("editor_add_text", { __workflowMachine: { instance: "wf-clore-c-house-editor-1" } });
	assert.equal(setMcpRelayResting(true), true);
	setMcpRelayResting(false);

	(window as unknown as { __workerInstanceId: string }).__workerInstanceId = "clore-editor-1";
	for (const tool of calls) {
		later += 31 * MIN;
		await run(tool);
		assert.equal(setMcpRelayResting(true), false, tool);
		later += 29 * MIN;
		assert.equal(setMcpRelayResting(true), false, `${tool}: the site still sends the next call here`);
		later += 2 * MIN;
		assert.equal(setMcpRelayResting(true), true, `${tool}: and now it would not`);
		setMcpRelayResting(false);
	}
	await _pollForTests();
});

/** One machine with open pages: what each was told, the sign-ins it got, and whether it is still open. */
function machine(pages: Record<string, { signedOut?: boolean; jobs?: number; hangs?: boolean; signInFails?: boolean; lastUsed?: number; calls?: number }>) {
	const p = new ContextPool();
	const log: string[] = [];
	for (const [userId, page] of Object.entries(pages)) {
		let resting = false;
		p.entries.set(userId, {
			page: {
				isClosed: () => false,
				evaluate: async (fn: unknown, arg: unknown) => {
					const source = String(fn);
					if (source.includes("__workerActiveJobs")) return page.jobs ?? 0;
					if (page.hangs) throw new Error("the page is gone");
					if (source.includes("__workerSignedOut")) return page.signedOut ?? false;
					if (!source.includes("__workerRest")) return 0;
					resting = arg === true && !page.jobs;
					log.push(`${userId} ${arg ? "rest" : "go on"}`);
					return resting;
				},
			},
			context: {
				request: {
					get: async (url: string, opts: { maxRedirects?: number }) => {
						assert.equal(opts.maxRedirects, 0, "the page behind the address is open already");
						// The site takes a moment to answer.
						await new Promise((done) => setTimeout(done, 5));
						log.push(`${userId} signs in with ${url}`);
						if (page.signInFails) throw new Error("no answer");
						return { status: () => 302 };
					},
				},
				close: async () => {},
			},
			dir: "/nowhere",
			lastUsed: page.lastUsed ?? Date.now(),
			missedPings: 0,
			pinned: false,
			calls: page.calls,
			sessionPages: new Map(),
		} as never);
	}
	(p as unknown as { reapOrphans: () => number }).reapOrphans = () => 0;
	return { p, pages, log: () => log.splice(0) };
}
const link = (userId: string) => ({ userId, authorizeUrl: `https://site.test/worker/authorize?token=${Buffer.from(JSON.stringify({ userId })).toString("base64url")}.sealed` });

test("the machine tells its pages once, and signs the person in again before the page looks", async () => {
	const { p, log } = machine({ a: {}, b: {} });
	await p.rest(false, [link("a")]);
	assert.deepEqual(log(), [], "nobody rests: there is nothing to tell");
	await p.rest(true);
	assert.deepEqual(log(), ["a rest", "b rest"]);
	await p.rest(false, [link("a")]);
	assert.deepEqual(log(), [`a signs in with ${link("a").authorizeUrl}`, "a go on", "b go on"], "b has no job and no address");
	await p.rest(false, [link("a"), link("b")]);
	assert.deepEqual(log(), []);
});

test("a page the site no longer knows is signed in again when there is work for its person, without loading it again", async () => {
	const { p, log, pages } = machine({ a: { signedOut: true } });
	await p.rest(false);
	assert.deepEqual(log(), [], "no work, no address: nothing to do");
	await p.rest(false, [link("a")]);
	assert.deepEqual(log(), [`a signs in with ${link("a").authorizeUrl}`]);
	// Never with somebody else's address: the page would show and do that person's things.
	await p.rest(false, [{ ...link("b"), userId: "a" }]);
	assert.deepEqual(log(), []);
	pages.a.signedOut = false;
	await p.rest(false, [link("a")]);
	assert.deepEqual(log(), []);
	// A sign-in that fails, or a page that does not answer, stops nothing: the next ask tries again.
	Object.assign(pages.a, { signedOut: true, signInFails: true });
	await p.rest(false, [link("a")]);
	await p.rest(false, [link("a")]);
	assert.equal(log().length, 2);
	pages.a.hangs = true;
	await p.rest(true);
	await p.rest(false, [link("a")]);
	assert.deepEqual(log(), []);
});

test("a page that began a job while it was told to rest goes on", async () => {
	const { p, log, pages } = machine({ a: { jobs: 1 } });
	await p.rest(true);
	assert.deepEqual(log(), ["a rest"]);
	pages.a.jobs = 0;
	await p.rest(false, [link("a")]);
	assert.deepEqual(log(), [], "it never rested");
});

test("a page nobody used for ten minutes is closed on a workflow's machine, and stays open on any other editor machine", async (t) => {
	const { keepChrome } = config as typeof config & { keepChrome: boolean };
	const were = { keepChrome, instanceId: config.instanceId };
	t.after(() => Object.assign(config, were));
	const editor = { keepChrome: true, instanceId: "clore-1" };
	assert.equal(keepsIdlePages(editor), true);
	assert.equal(keepsIdlePages({ ...editor, instanceId: "hfspace-someone" }), true, "a person's own Space");
	assert.equal(keepsIdlePages({ ...editor, instanceId: "wf-clore-c-house-editor-1" }), false);
	assert.equal(keepsIdlePages({ ...editor, keepChrome: false }), false);

	const now = Date.now();
	mock.timers.enable({ apis: ["Date"], now });
	t.after(() => mock.timers.reset());
	const open = async (over: object) => {
		Object.assign(config, editor, over);
		const { p } = machine({
			idle: { lastUsed: now - 11 * MIN },
			used: { lastUsed: now - 9 * MIN },
			working: { lastUsed: now - 11 * MIN, jobs: 1 },
			asked: { lastUsed: now - 11 * MIN, calls: 1 },
		});
		await p.sweepIdle();
		return [...p.entries.keys()];
	};
	assert.deepEqual(await open({}), ["idle", "used", "working", "asked"]);
	assert.deepEqual(await open({ instanceId: "wf-clore-c-house-editor-1" }), ["used", "working", "asked"]);
});
