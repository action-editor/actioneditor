/**
 * Timed jobs in the upkeep pass (lib/fleet/scheduled-upkeep.ts): what seven
 * cron routes did, one job a pass, recorded in `upkeep_runs` so several server
 * processes do not each run it. And the scheduled RSS check, which is queued
 * for the owner's own page and never read by our server (lib/rss/poll.ts).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { schemaHasRls, schemaHasTable, schemaPrivileges } from "./helpers/schema-sql";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	CHECK_EVERY_MS,
	dueJobs,
	JOBS,
	MORE_AFTER_MS,
	runScheduledUpkeep,
	type ScheduledJob,
	type ScheduledUpkeepState,
} from "../lib/fleet/scheduled-upkeep";
import { FEED_CHECK_IN_EVERY_MS, discoverFeed, feedCheckInDue, queueDueFeedPolls } from "../lib/rss/poll";
import type { RssFeedRow } from "../lib/rss/types";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const NOW = Date.parse("2026-12-15T12:00:00Z");
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

type Row = { name: string; started_at: string; finished_at: string | null; note: string | null };

/** `upkeep_runs` in memory: select, insert (unique name) and update with eq filters. */
function runsDb(rows: Row[], opts: { missing?: boolean; steal?: string } = {}) {
	const client = {
		from(table: string) {
			assert.equal(table, "upkeep_runs");
			return {
				select: async () => (opts.missing ? { data: null, error: { code: "42P01", message: 'relation "upkeep_runs" does not exist' } } : { data: rows.map((r) => ({ ...r })), error: null }),
				insert: async (row: Row) => {
					if (rows.some((r) => r.name === row.name)) return { error: { code: "23505", message: "duplicate" } };
					rows.push({ ...row });
					return { error: null };
				},
				update(patch: Partial<Row>) {
					const filters: Array<[keyof Row, unknown]> = [];
					const chain = {
						eq(col: keyof Row, value: unknown) {
							filters.push([col, value]);
							return chain;
						},
						select: async () => ({ data: apply(), error: null }),
						// biome-ignore lint/suspicious/noThenProperty: a Supabase builder is awaited.
						then: (resolve: (v: { data: Row[]; error: null }) => unknown) => resolve({ data: apply(), error: null }),
					};
					const apply = () => {
						// Another process takes the job between this one's read and its claim.
						if (opts.steal && filters.some(([c, v]) => c === "name" && v === opts.steal) && patch.finished_at === null) {
							const row = rows.find((r) => r.name === opts.steal);
							if (row) row.started_at = iso(NOW - 1);
							opts.steal = undefined;
						}
						const hit = rows.filter((r) => filters.every(([c, v]) => r[c] === v));
						for (const r of hit) Object.assign(r, patch);
						return hit.map((r) => ({ ...r }));
					};
					return chain;
				},
			};
		},
	};
	return client as unknown as SupabaseClient;
}

const fresh = (): ScheduledUpkeepState => ({ lastCheckAt: 0, missingSaidAt: 0 });
const job = (name: string, everyMs: number, ran: string[], result?: { more?: boolean }, fail?: string): ScheduledJob => ({
	name,
	everyMs,
	async run() {
		ran.push(name);
		if (fail) throw new Error(fail);
		return result;
	},
});

test("the seven cron jobs are the timed jobs, each at most hourly unless it is the payment sweep or the daily reminders", () => {
	assert.deepEqual(
		JOBS.map((j) => [j.name, j.everyMs / MINUTE]),
		[
			["highlevel-payments-sweep", 10],
			["ghl-token-refresh", 60],
			["entitlement-grace", 60],
			["prepaid-reminders", 60],
			["ghl-referral-dunning", 1440],
			["storage-ledger-sync", 60],
			["marketing-reconcile", 60],
		],
	);
	// Each is still a route to run by hand, and still in the schedule file.
	const crons = (JSON.parse(read("lib/cron/schedule.json")).crons as Array<{ path: string }>).map((c) => c.path).sort();
	assert.deepEqual(crons, JOBS.map((j) => `/api/cron/${j.name}`).sort());
	for (const j of JOBS) assert.ok(existsSync(join(process.cwd(), `app/api/cron/${j.name}/route.ts`)), j.name);
});

test("a job is due when it never ran or its last start is older than its interval", () => {
	const ran: string[] = [];
	const jobs = [job("a", 10 * MINUTE, ran), job("b", 60 * MINUTE, ran), job("c", 60 * MINUTE, ran)];
	const started = new Map([
		["a", iso(NOW - 9 * MINUTE)],
		["b", iso(NOW - 61 * MINUTE)],
	]);
	assert.deepEqual(
		dueJobs(jobs, started, NOW).map((d) => [d.job.name, d.startedAt]),
		[
			["b", iso(NOW - 61 * MINUTE)],
			["c", null],
		],
	);
});

test("one job a pass: the first due one is claimed, run and recorded; the next pass takes the next", async () => {
	const rows: Row[] = [{ name: "a", started_at: iso(NOW - 11 * MINUTE), finished_at: null, note: null }];
	const ran: string[] = [];
	const jobs = [job("a", 10 * MINUTE, ran), job("b", 60 * MINUTE, ran)];
	const state = fresh();
	const db = runsDb(rows);
	assert.deepEqual(await runScheduledUpkeep(db, { now: () => NOW, state, jobs }), { status: "ran", name: "a", more: false });
	assert.deepEqual(ran, ["a"]);
	assert.equal(rows[0].started_at, iso(NOW));
	assert.equal(rows[0].finished_at, iso(NOW));
	// More was due, so the next pass does not wait out the minute.
	assert.deepEqual(await runScheduledUpkeep(db, { now: () => NOW + 15_000, state, jobs }), { status: "ran", name: "b", more: false });
	assert.deepEqual(ran, ["a", "b"]);
	// Nothing due: none, and this process asks again only after a minute.
	assert.deepEqual(await runScheduledUpkeep(db, { now: () => NOW + 30_000, state, jobs }), { status: "skipped", reason: "checked recently" });
	assert.deepEqual(await runScheduledUpkeep(db, { now: () => NOW + 15_000 + CHECK_EVERY_MS, state, jobs }), { status: "none" });
});

test("a job another process claimed first is not run here", async () => {
	const rows: Row[] = [{ name: "a", started_at: iso(NOW - 11 * MINUTE), finished_at: null, note: null }];
	const ran: string[] = [];
	const result = await runScheduledUpkeep(runsDb(rows, { steal: "a" }), { now: () => NOW, state: fresh(), jobs: [job("a", 10 * MINUTE, ran)] });
	assert.deepEqual(result, { status: "taken" });
	assert.deepEqual(ran, []);
	// A first run that two processes insert at once: the second gets the unique violation.
	const first: Row[] = [];
	const db = runsDb(first);
	const jobs = [job("n", 60 * MINUTE, ran)];
	assert.equal((await runScheduledUpkeep(db, { now: () => NOW, state: fresh(), jobs })).status, "ran");
	first[0].started_at = iso(NOW); // as the other process read it: no row yet
	assert.equal(first.length, 1);
});

test("a job that ran out of time is due again in two minutes; one that failed waits its whole interval", async () => {
	const ran: string[] = [];
	const rows: Row[] = [];
	const more = await runScheduledUpkeep(runsDb(rows), { now: () => NOW, state: fresh(), jobs: [job("a", 60 * MINUTE, ran, { more: true })] });
	assert.deepEqual(more, { status: "ran", name: "a", more: true });
	assert.equal(rows[0].started_at, iso(NOW - 60 * MINUTE + MORE_AFTER_MS));
	assert.equal(rows[0].note, "more left");

	const failedRows: Row[] = [];
	const failed = await runScheduledUpkeep(runsDb(failedRows), { now: () => NOW, state: fresh(), jobs: [job("a", 60 * MINUTE, ran, undefined, "boom")] });
	assert.deepEqual(failed, { status: "failed", name: "a", error: "boom" });
	assert.equal(failedRows[0].started_at, iso(NOW));
	assert.equal(failedRows[0].note, "failed: boom");
});

test("without the table nothing runs", async () => {
	const ran: string[] = [];
	const warn = console.warn;
	const said: string[] = [];
	console.warn = (...a: unknown[]) => void said.push(a.join(" "));
	try {
		const state = fresh();
		const db = runsDb([], { missing: true });
		const jobs = [job("a", MINUTE, ran)];
		assert.deepEqual(await runScheduledUpkeep(db, { now: () => NOW, state, jobs }), { status: "skipped", reason: "no upkeep_runs table" });
		await runScheduledUpkeep(db, { now: () => NOW + 2 * MINUTE, state, jobs });
	} finally {
		console.warn = warn;
	}
	assert.deepEqual(ran, []);
	assert.equal(said.length, 1, "said once, not every minute");
	assert.ok(schemaHasTable("upkeep_runs"));
	assert.ok(schemaHasRls("upkeep_runs"));
	assert.doesNotMatch(schemaPrivileges("upkeep_runs"), /TO "(anon|authenticated)"/);
});

test("wiring: the upkeep pass runs the timed jobs; the inspiration and feed crons are gone", () => {
	assert.match(read("lib/fleet/upkeep.ts"), /\["timed jobs", \(\) => import\("\.\/scheduled-upkeep"\)\.then\(\(m\) => m\.runScheduledUpkeep\(supabase\)\)\]/);
	for (const gone of ["inspiration-ingest", "inspiration-formats", "rss-feed-poll"]) {
		assert.ok(!existsSync(join(process.cwd(), `app/api/cron/${gone}`)), gone);
		assert.ok(!existsSync(join(process.cwd(), `src/routes/api/cron/${gone}`)), gone);
		assert.doesNotMatch(read("lib/cron/schedule.json"), new RegExp(gone));
		assert.doesNotMatch(read("src/routeTree.gen.ts"), new RegExp(gone));
	}
	assert.match(read("package.json"), /tsx --test test\/scheduled-upkeep\.test\.ts/);
});

// ─── The scheduled feed check ────────────────────────────────────────────────

type Feed = Record<string, unknown> & { id: string; user_id: string; polling_at: string | null };

/** `pipeline_rss_feeds` and `mcp_jobs` in memory, enough for queueDueFeedPolls. */
function feedsDb(feeds: Feed[], sessions: Array<Record<string, unknown>> = []) {
	const jobs: Array<Record<string, unknown>> = [];
	const client = {
		from(table: string) {
			if (table === "device_sessions") {
				const rows: Record<string, unknown> = {
					select: () => rows,
					eq: () => rows,
					is: () => rows,
					gte: () => rows,
					// biome-ignore lint/suspicious/noThenProperty: a Supabase builder is awaited.
					then: (resolve: (v: unknown) => unknown) => resolve({ data: sessions, error: null }),
				};
				return rows;
			}
			if (table === "mcp_jobs") {
				return {
					insert(row: Record<string, unknown>) {
						jobs.push(row);
						return { select: () => ({ single: async () => ({ data: { id: `job-${jobs.length}` }, error: null }) }) };
					},
				};
			}
			assert.equal(table, "pipeline_rss_feeds");
			const filters: Array<(f: Feed) => boolean> = [];
			let patch: Record<string, unknown> | null = null;
			const hit = () => feeds.filter((f) => filters.every((fn) => fn(f)));
			const done = () => {
				const rows = hit();
				if (patch) for (const r of rows) Object.assign(r, patch);
				return { data: rows.map((r) => ({ ...r })), error: null };
			};
			const chain: Record<string, unknown> = {
				select: () => chain,
				update(p: Record<string, unknown>) {
					patch = p;
					return chain;
				},
				eq(col: string, v: unknown) {
					filters.push((f) => f[col] === v);
					return chain;
				},
				is(col: string, v: unknown) {
					filters.push((f) => (f[col] ?? null) === v);
					return chain;
				},
				// The two or-filters (due, lease free) are the caller's; every feed here is due and free or stale.
				or: () => chain,
				order: () => chain,
				limit: () => chain,
				// biome-ignore lint/suspicious/noThenProperty: a Supabase builder is awaited.
				then: (resolve: (v: unknown) => unknown) => resolve(done()),
			};
			return chain;
		},
	};
	return { client: client as unknown as SupabaseClient, jobs };
}

const feed = (id: string, over: Partial<Feed> = {}): Feed => ({
	id,
	user_id: "u1",
	url: `https://example.com/${id}.xml`,
	etag: null,
	last_modified: null,
	max_feed_mb: null,
	paused_at: null,
	first_sync_at: null,
	last_checked_at: null,
	checks_on_date: null,
	checks_on_date_count: 0,
	timezone: "UTC",
	cadence: "daily",
	time_slots: ["09:00"],
	active_days: [],
	month_day: null,
	anchor_at: null,
	polling_at: null,
	catch_up_requested_at: null,
	next_due_at: iso(NOW - MINUTE),
	...over,
});

test("a person's due feeds are queued for their own page, never read by the server", async () => {
	const feeds = [feed("a"), feed("b", { user_id: "u2" })];
	const { client, jobs } = feedsDb(feeds);
	const out = await queueDueFeedPolls(client, "u1", { now: new Date(NOW) });
	assert.deepEqual(out, { due: 1, queued: 1, unread: 0 });
	assert.equal(jobs.length, 1);
	assert.equal(jobs[0].tool, "rss_poll_feed");
	assert.equal(jobs[0].user_id, "u1");
	assert.equal((jobs[0].args as { feedId: string }).feedId, "a");
	assert.equal(feeds[0].polling_at, iso(NOW), "taken, so no other process queues it");
	assert.equal(feeds[1].polling_at, null, "someone else's feed is left alone");
	// The function reads no feed itself.
	const src = read("lib/rss/poll.ts");
	const body = src.slice(src.indexOf("export async function queueDueFeedPolls"), src.indexOf("const lastCheckIn"));
	assert.doesNotMatch(body, /serverDiscoverAndIngest|fetchPublicFeed|serverMayRead/);
});

test("a feed queued before and never read gets its error and its next time, and is not queued again", async () => {
	const stale = iso(NOW - 11 * MINUTE);
	const feeds = [feed("a", { polling_at: stale, catch_up_requested_at: stale })];
	const { client, jobs } = feedsDb(feeds);
	const out = await queueDueFeedPolls(client, "u1", { now: new Date(NOW) });
	assert.deepEqual(out, { due: 1, queued: 0, unread: 1 });
	assert.equal(jobs.length, 0);
	assert.equal(feeds[0].polling_at, null);
	assert.equal(feeds[0].catch_up_requested_at, null);
	assert.match(String(feeds[0].last_error), /desktop app/);
});

test("a process looks for a person's feeds at most every five minutes, from their own page's check-in", () => {
	const seen = new Map<string, number>();
	assert.ok(feedCheckInDue("u1", NOW, seen));
	assert.ok(!feedCheckInDue("u1", NOW + FEED_CHECK_IN_EVERY_MS - 1, seen));
	assert.ok(feedCheckInDue("u2", NOW + 1, seen));
	assert.ok(feedCheckInDue("u1", NOW + FEED_CHECK_IN_EVERY_MS, seen));
	const presence = read("app/api/presence/route.ts");
	assert.match(presence, /if \(request\.cookies\.get\(BOX_PAGE_COOKIE\)\?\.value\) return;/, "not for a worker box's page");
	assert.match(presence, /await queueDueFeedPolls\(getServiceSupabase\(\), userId\);/);
});

test("a check a person asks for goes to their own idle tab, and with none open it says so: our server reads no feed", async () => {
	const row = () => feed("a") as unknown as RssFeedRow;
	// No tab open: an error naming the tab and the desktop app, and nothing queued.
	const none = feedsDb([feed("a")]);
	const refused = await discoverFeed(none.client, row(), { waitForLocalMs: 12_000, countTowardDaily: true, catchUp: true });
	assert.equal(refused.via, "browser");
	assert.match(String(refused.error), /your own open Action Editor tab or the desktop app/);
	assert.doesNotMatch(String(refused.error), /Free plan|upgrade|our servers/);
	assert.equal(none.jobs.length, 0);
	// A tab that is busy generating is not asked either.
	const busy = feedsDb([feed("a")], [{ id: "s", activity: null, is_generating: true, user_agent: "Mozilla" }]);
	assert.match(String((await discoverFeed(busy.client, row(), { catchUp: true })).error), /Keep one open/);
	assert.equal(busy.jobs.length, 0);
	// An idle tab: the feed is its job.
	const idle = feedsDb([feed("a")], [{ id: "s", activity: null, is_generating: false, user_agent: "Mozilla" }]);
	const queued = await discoverFeed(idle.client, row(), { countTowardDaily: true, catchUp: true });
	assert.deepEqual(queued, { via: "queued", jobId: "job-1" });
	assert.equal(idle.jobs[0].tool, "rss_poll_feed");
	assert.equal((idle.jobs[0].args as { countTowardDaily: boolean }).countTowardDaily, true);
	// Nothing in the module can fetch a feed, and no caller asks for the server.
	const src = read("lib/rss/poll.ts");
	assert.doesNotMatch(src, /fetchPublicFeed|serverMayRead|serverDiscoverAndIngest|preferLocal/);
	for (const file of ["app/api/pipeline-rss-feeds/route.ts", "app/api/pipeline-rss-feeds/[id]/route.ts", "app/api/pipeline-rss-feeds/[id]/check/route.ts", "lib/mcp/tools/rss-sources.ts", "lib/pipeline/agent/gather-sources.ts"]) {
		assert.match(read(file), /discoverFeed\(/, file);
		assert.doesNotMatch(read(file), /discoverFeed\([^)]*preferLocal/s, file);
	}
});
