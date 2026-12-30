/**
 * A machine's page whose sign-in ran out. It is signed in for a day at most (lib/auth/box-session.ts), and an
 * editor machine keeps it open for longer: until 2026-12-30 such a page took no job any more, and its person's
 * jobs waited there until the machine started again. The page says so, and the machine signs it in again as soon
 * as the site hands it work for that person.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import WorkerBoot from "../app/(embeds)/worker/worker-boot";
import { ContextPool } from "../workers/ai-image-video/src/context-pool.mjs";
import { mount } from "./helpers/dom";

const USER = "0a000000-0000-4000-8000-000000000001";
const settle = () => new Promise((r) => setTimeout(r, 30));

test("a machine's page says that the site does not know it any more, and that it does again", async (t) => {
	const real = globalThis.fetch;
	t.after(() => {
		globalThis.fetch = real;
	});
	const site = { signedIn: true, down: false, asked: [] as string[] };
	globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
		if (site.down) throw new TypeError("fetch failed");
		const presence = String(input).startsWith("/api/presence");
		if (presence) site.asked.push((JSON.parse(init?.body ?? "{}") as { action: string }).action);
		return new Response(JSON.stringify(presence ? { ok: true } : { jobs: [] }), { status: site.signedIn ? 200 : 401 });
	}) as typeof fetch;
	// Its clocks, turned by hand: a sign every minute that it is here, and its questions for work.
	const clocks: Array<() => void> = [];
	const setInterval = t.mock.method(globalThis, "setInterval", ((fn: () => void) => clocks.push(fn)) as never);
	await mount(t, createElement(WorkerBoot, { userId: USER, instanceId: "clore-editor-1" }));
	const page = window as unknown as { __workerSignedOut?: boolean };
	setInterval.mock.restore();
	const aMinuteLater = async () => {
		for (const turn of clocks) turn();
		await settle();
	};
	assert.deepEqual(site.asked, ["connect"]);
	assert.equal(page.__workerSignedOut, false);

	await aMinuteLater();
	assert.deepEqual(site.asked, ["connect", "heartbeat"]);
	assert.equal(page.__workerSignedOut, false);
	site.signedIn = false;
	await aMinuteLater();
	assert.equal(page.__workerSignedOut, true);
	// A site that does not answer says nothing about the sign-in.
	site.down = true;
	await aMinuteLater();
	assert.equal(page.__workerSignedOut, true);
	Object.assign(site, { down: false, signedIn: true });
	await aMinuteLater();
	assert.equal(page.__workerSignedOut, false);
	site.down = true;
	await aMinuteLater();
	assert.equal(page.__workerSignedOut, false);
	site.down = false;
});

/** One machine with open pages, and the addresses that were asked to sign them in. */
function machine(pages: Record<string, { signedOut?: boolean; closed?: boolean; gone?: boolean; signInFails?: boolean }>) {
	const p = new ContextPool();
	const asked: string[] = [];
	for (const [userId, page] of Object.entries(pages)) {
		p.entries.set(userId, {
			page: {
				isClosed: () => page.closed ?? false,
				evaluate: async (fn: unknown) => {
					if (page.gone) throw new Error("Target crashed");
					assert.match(String(fn), /__workerSignedOut/);
					return page.signedOut ?? false;
				},
			},
			context: {
				request: {
					get: async (url: string, opts: { maxRedirects?: number }) => {
						assert.equal(opts.maxRedirects, 0, "the page behind the address is open already");
						asked.push(url);
						if (page.signInFails) throw new Error("no answer");
						return { status: () => 302 };
					},
				},
			},
		} as never);
	}
	return { p, pages, asked: () => asked.splice(0) };
}
const link = (userId: string) => ({ userId, authorizeUrl: `https://site.test/worker/authorize?token=${Buffer.from(JSON.stringify({ userId })).toString("base64url")}.sealed` });

test("the machine signs such a page in again when it is handed work for its person, and no other page", async () => {
	const { p, asked, pages } = machine({ a: { signedOut: true }, b: {}, c: { signedOut: true, closed: true }, d: { signedOut: true, gone: true } });
	await p.signInAgain([]);
	assert.deepEqual(asked(), [], "nobody has work: there is no address to sign in with");
	await p.signInAgain([link("a"), link("b"), link("c"), link("d"), link("nobody is open")]);
	assert.deepEqual(asked(), [link("a").authorizeUrl]);
	await p.signInAgain([{ userId: "a", authorizeUrl: undefined as unknown as string }]);
	assert.deepEqual(asked(), []);
	// Never with somebody else's address: the page would show and do that person's things.
	await p.signInAgain([{ ...link("b"), userId: "a" }]);
	assert.deepEqual(asked(), []);
	// One that fails stops nothing: the others are signed in, and the next time the site names the person it is tried again.
	Object.assign(pages.a, { signInFails: true });
	Object.assign(pages.b, { signedOut: true });
	await p.signInAgain([link("a"), link("b")]);
	await p.signInAgain([link("a")]);
	assert.deepEqual(asked(), [link("a").authorizeUrl, link("b").authorizeUrl, link("a").authorizeUrl]);
});

test("the machine does it at every look for work, before it asks who has a page already", () => {
	const controller = readFileSync(new URL("../workers/ai-image-video/src/controller.mjs", import.meta.url), "utf8");
	const signIn = controller.indexOf("await pool.signInAgain([...interactive, ...(backgroundUsers ?? [])]);");
	assert.ok(signIn > controller.indexOf("async function drainTickSteps("));
	assert.ok(signIn < controller.indexOf("if (pool.has(u.userId)) {"));
});
