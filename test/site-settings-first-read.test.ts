/**
 * The first read of the site's settings by a new server (lib/site/settings.ts refreshSiteSettings). Until it is in,
 * the snapshot holds the defaults, by which paid runs are off and signing up is open, so the requests that arrive
 * meanwhile wait for it. Played with a copy of the module for each new server, on the two kinds of host.
 */
import assert from "node:assert/strict";
import test from "node:test";
// Loaded before the clocks below are stopped: the first read imports it.
import "../lib/supabase/service";

delete process.env.GHL_SHARED_LOCATION_ID;
process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "made-up";

/** Each read of the settings, waiting for its answer. */
let reads: Array<(answer: Response) => void> = [];
globalThis.fetch = (async (input: string | URL | Request) => {
	const { pathname } = new URL(input instanceof Request ? input.url : String(input));
	if (pathname.endsWith("/site_settings")) return new Promise<Response>((resolve) => reads.push(resolve));
	assert.ok(pathname.endsWith("/access_products"), pathname);
	return Response.json([]);
}) as typeof fetch;

const rows = (on: boolean) => Response.json([{ key: "workflowPaid", value: on }]);
const down = () => Response.json({ message: "upstream connect error" }, { status: 503 });

let copies = 0;
async function newServer(userAgent: string): Promise<typeof import("../lib/site/settings")> {
	Object.defineProperty(globalThis, "navigator", { value: { userAgent }, configurable: true });
	reads = [];
	copies += 1;
	return import(`../lib/site/settings.ts?copy=${copies}`);
}

/** Whether a promise has ended by now, with everything that needs no clock done. A read imports a module first, and imports are answered in turn, late on a busy computer. */
async function ended(work: Promise<unknown>): Promise<boolean> {
	let over = false;
	void work.then(() => {
		over = true;
	});
	for (let i = 0; i < 5; i += 1) {
		await import("../lib/supabase/service");
		for (let j = 0; j < 10; j += 1) await new Promise((r) => setImmediate(r));
	}
	return over;
}

for (const [host, userAgent] of [
	["a server", "Node.js/22"],
	["Workers, where no request can wait for another's read", "Cloudflare-Workers"],
]) {
	const onWorkers = userAgent === "Cloudflare-Workers";

	test(`${host}: a request that comes during the first read has the owner's settings too`, async () => {
		const site = await newServer(userAgent);
		// Something read a setting before the request asked for them all.
		assert.equal(site.siteSettings().workflowPaid, false);
		const [first, second] = [site.refreshSiteSettings(), site.refreshSiteSettings()];
		assert.deepEqual([await ended(first), await ended(second)], [false, false]);
		assert.equal(reads.length, onWorkers ? 2 : 1);
		for (const answer of reads) answer(rows(true));
		await Promise.all([first, second]);
		assert.deepEqual([site.siteSettingsLoaded(), site.siteSettings().workflowPaid], [true, true]);
	});

	test(`${host}: a failed first read is made again after two seconds, a later one after thirty`, async (t) => {
		const site = await newServer(userAgent);
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		t.mock.method(console, "warn", () => {});
		const request = async (answer: Response | null) => {
			const before = reads.length;
			const asking = site.refreshSiteSettings();
			await ended(asking);
			if (answer) reads[before](answer);
			await asking;
			return reads.length - before;
		};
		assert.equal(await request(down()), 1);
		t.mock.timers.tick(1_999);
		assert.equal(await request(null), 0);
		assert.equal(site.siteSettingsLoaded(), false);
		t.mock.timers.tick(1);
		assert.equal(await request(rows(true)), 1);
		assert.equal(site.siteSettings().workflowPaid, true);

		t.mock.timers.tick(30_000);
		assert.equal(await request(down()), 1);
		t.mock.timers.tick(29_999);
		assert.equal(await request(null), 0);
		assert.equal(site.siteSettings().workflowPaid, true, "what was read before is kept");
		t.mock.timers.tick(1);
		assert.equal(await request(rows(false)), 1);
		assert.equal(site.siteSettings().workflowPaid, false);

		// Nobody waits for another's read from here on: what was read before is this site's.
		t.mock.timers.tick(30_000);
		const refresh = site.refreshSiteSettings();
		assert.equal(await ended(refresh), false);
		assert.equal(await request(null), 0);
	});

	test(`${host}: a first read that gets no answer holds the requests after it up for three seconds`, async (t) => {
		const site = await newServer(userAgent);
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const [first, second] = [site.refreshSiteSettings(), site.refreshSiteSettings()];
		t.mock.timers.tick(2_999);
		assert.deepEqual([await ended(first), await ended(second)], [false, false]);
		t.mock.timers.tick(1);
		assert.equal(await ended(second), true);
		assert.equal(site.siteSettingsLoaded(), false);
		for (const answer of reads) answer(rows(true));
		await first;
		assert.equal(site.siteSettings().workflowPaid, true);
	});
}

test("a server without a database asks once in 30 seconds, and nobody waits", async (t) => {
	const url = process.env.PUBLIC_SUPABASE_URL;
	delete process.env.PUBLIC_SUPABASE_URL;
	try {
		const site = await newServer("Node.js/22");
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const warned: unknown[] = [];
		t.mock.method(console, "warn", (...said: unknown[]) => warned.push(said));
		await Promise.all([site.refreshSiteSettings(), site.refreshSiteSettings()]);
		t.mock.timers.tick(29_999);
		await site.refreshSiteSettings();
		assert.equal(warned.length, 1);
		t.mock.timers.tick(1);
		await site.refreshSiteSettings();
		assert.equal(warned.length, 2);
		assert.equal(reads.length, 0);
	} finally {
		process.env.PUBLIC_SUPABASE_URL = url;
	}
});

test("while the settings are unread, a paid run is not said to be off but to be tried again", async (t) => {
	reads = [];
	t.mock.method(console, "warn", () => {});
	const { PAID_FAILURES } = await import("../integrations/highlevel-workflows/paid");
	const { startPaidRun } = await import("../integrations/highlevel-workflows/paid-run");
	const { waySale } = await import("../integrations/highlevel-workflows/sale");
	const { siteSettingsLoaded } = await import("../lib/site/settings");
	const answered = async <T>(work: Promise<T>): Promise<T> => {
		await ended(work);
		for (const answer of reads.splice(0)) answer(down());
		return work;
	};
	const step = { action: "translate", kinds: ["writing" as const], parts: { machine: false, ai: true }, call: {} as never, location: {} as never, userId: "u", forwarded: false };
	assert.deepEqual(await answered(startPaidRun({} as never, step, { appId: "app" })), { branch: "failed", reason: PAID_FAILURES.unread });

	const sale = () => waySale("x402", () => assert.fail("nothing is asked of the database"));
	assert.equal((await answered(sale())).runs.translate?.not, "unread");
	assert.equal(siteSettingsLoaded(), false);

	// Whoever asks while they are read waits for them.
	const later = Date.now() + 2_000;
	t.mock.method(Date, "now", () => later);
	const asking = sale();
	await ended(asking);
	for (const answer of reads.splice(0)) answer(Response.json([{ key: "workflowPaidWays", value: { x402: { translate: 30_000 } } }]));
	assert.deepEqual((await asking).runs.translate, { micros: 30_000, not: "payment" });
});
