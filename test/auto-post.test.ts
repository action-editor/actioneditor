/** After videos → Auto-approve (lib/pipeline/agent/auto-post.ts): what is placed, what stays in review, and that it happens once. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadDuplicateTimes, slotsForClips } from "../lib/posting/duplicate-times";
import { type AutoPostActions, autoPostAfterJob } from "../lib/pipeline/agent/auto-post";

type Row = Record<string, unknown>;
const VIDEO = "https://cdn.example.com/v1.mp4";

/** Just enough of the Supabase client for the queries this path makes. */
function fakeDb(tables: Record<string, Row[]>) {
	const from = (name: string) => {
		const filters: Array<(r: Row) => boolean> = [];
		let patch: Row | null = null;
		const run = () => {
			const rows = (tables[name] ?? []).filter((r) => filters.every((f) => f(r)));
			if (patch) for (const r of rows) Object.assign(r, patch);
			return rows;
		};
		const q = {
			select: () => q,
			order: () => q,
			limit: () => q,
			update: (p: Row) => {
				patch = p;
				return q;
			},
			eq: (k: string, v: unknown) => {
				filters.push((r) => r[k] === v);
				return q;
			},
			in: (k: string, vs: unknown[]) => {
				filters.push((r) => vs.includes(r[k]));
				return q;
			},
			not: () => q,
			is: (k: string, v: unknown) => {
				filters.push((r) => (r[k] ?? null) === v);
				return q;
			},
			contains: (k: string, v: Row) => {
				filters.push((r) => Object.entries(v).every(([a, b]) => (r[k] as Row)?.[a] === b));
				return q;
			},
			maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: the Supabase query builder is awaited like this
			then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: run(), error: null }).then(ok),
		};
		return q;
	};
	return { from } as never;
}

function setup(change: { posting?: Row; agent?: Row; item?: Row; profiles?: Row[]; copy?: Row; check?: Row } = {}) {
	const publish = (change.posting?.publish as string) ?? "next_slot";
	const tables: Record<string, Row[]> = {
		pipeline_queue: [
			{
				id: "q1",
				user_id: "owner",
				pipeline_id: "p1",
				status: "reviewing",
				trimmed_video_url: VIDEO,
				social_meta: { platforms: [{ platform: "tiktok", description: "Hello" }] },
				qc: { pass: true, jobId: "check" },
				...change.item,
			},
		],
		pipeline_configs: [
			{
				id: "p1",
				generation_settings: {
					publishingProfiles: change.profiles ?? [
						{ scope: "account", accountId: "on", post: true },
						{ scope: "account", accountId: "off", post: false },
					],
					agent: {
						posting: { publish, autoApprove: true, slots: [{ hour: 9 }], activeDays: [1], timezone: "UTC", ...change.posting },
						...change.agent,
					},
				},
			},
		],
		mcp_jobs: [
			{ id: "copy", user_id: "owner", tool: "generate_social_meta", status: "done", args: { queueItemId: "q1" }, ...change.copy },
			{ id: "check", user_id: "owner", tool: "queue_qc_render", status: "done", args: { queueItemId: "q1", videoUrl: VIDEO }, ...change.check },
		],
		posting_rules: [],
		user_social_connections: [
			{ id: "on", platform: "tiktok" },
			{ id: "tiktok2", platform: "tiktok" },
			{ id: "yt", platform: "youtube" },
		],
	};
	const calls: unknown[][] = [];
	const actions: AutoPostActions = {
		postNow: async (...a) => void calls.push(["now", ...a]),
		nextSlot: async (...a) => void calls.push(["slot", ...a]),
		scheduleAt: async (...a) => void calls.push(["at", ...a]),
	};
	const run = (tool = "queue_qc_render") =>
		autoPostAfterJob(fakeDb(tables), { tool, userId: "owner", args: { queueItemId: "q1" } }, actions);
	return { run, calls, item: tables.pipeline_queue[0], tables, db: fakeDb(tables) };
}

test("a clip with its text and a passed check is approved for the Auto post accounts and gets the next free time", async () => {
	for (const last of ["queue_qc_render", "generate_social_meta"]) {
		const s = setup();
		assert.deepEqual(await s.run(last), { status: "placed", how: "next_slot" });
		assert.deepEqual(s.calls, [["slot", "owner", "q1", "p1"]]);
		assert.equal(s.item.status, "approved");
		assert.deepEqual(s.item.selected_account_ids, ["on"]);
	}
});

test("post now and after a delay", async () => {
	const now = setup({ posting: { publish: "post_now" } });
	await now.run();
	assert.deepEqual(now.calls, [["now", "owner", "q1"]]);
	const later = setup({ posting: { publish: "scheduled_for", delayDays: 1, delayHours: 0 } });
	await later.run();
	assert.equal(later.calls[0][0], "at");
	const wait = Date.parse(String(later.calls[0][3])) - Date.now();
	assert.ok(Math.abs(wait - 24 * 3600_000) < 60_000);
});

test("both jobs finishing at once place the clip once", async () => {
	const s = setup();
	await Promise.all([s.run("queue_qc_render"), s.run("generate_social_meta")]);
	assert.equal(s.calls.length, 1);
});

test("everything else stays in review", async () => {
	const cases: Record<string, Parameters<typeof setup>[0]> = {
		"Leave in review": { posting: { publish: "review" } },
		"auto-approve off": { posting: { autoApprove: false } },
		"Auto post paused": { agent: { pausedWakes: { post: true } } },
		"no account with Auto post on": { profiles: [{ scope: "account", accountId: "off", post: false }] },
		"no posting times": { posting: { slots: [] } },
		"the text is still being written, though a title is there": { copy: { status: "running" } },
		"the text failed": { copy: { status: "error" } },
		"no text": { item: { social_meta: {} } },
		"text written with too little to go on": { item: { social_meta: { platforms: [{ platform: "tiktok", description: "Hello" }], low_confidence: true } } },
		"a video that goes on where its footage was over": { item: { social_meta: { platforms: [{ platform: "tiktok", description: "Hello" }], render_check: { pass: true, footageGaps: [{ fromSec: 3, toSec: 6 }] } } } },
		"the check failed": { item: { qc: { pass: false, jobId: "check" } } },
		"only the quick check, which looks at no picture": { item: { qc: { pass: true, quick: true, jobId: "check" } } },
		"no check yet": { item: { qc: null } },
		"a newer check is still running": { check: { status: "running" } },
		"the check was of an earlier render": { item: { trimmed_video_url: "https://cdn.example.com/v2.mp4" } },
		"a person rejected it": { item: { status: "rejected" } },
	};
	for (const [name, change] of Object.entries(cases)) {
		const s = setup(change);
		const before = s.item.status;
		const out = await s.run();
		assert.notEqual(out.status, "placed", name);
		assert.equal(s.calls.length, 0, name);
		assert.equal(s.item.status, before, name);
	}
});

test("other jobs do not touch the queue", async () => {
	const s = setup();
	assert.deepEqual(await s.run("generate_run"), { status: "ignored" });
	assert.equal(s.item.status, "reviewing");
});

test("both job routes call it after the check's verdict is saved", () => {
	for (const p of ["app/api/mcp/jobs/route.ts", "app/api/worker/jobs/route.ts"]) {
		const src = readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
		assert.ok(src.indexOf("await saveQueueQcFromJob(") > 0, p);
		assert.ok(src.indexOf("await autoPostAfterJobSafely(") > src.indexOf("await saveQueueQcFromJob("), p);
	}
});

test("the same video does not take a time it already has on that platform; other times and platforms are free", async () => {
	const rules = { posts_per_day: 2, time_slots: ["09:00", "15:00"], timezone: "UTC", active_days: [0, 1, 2, 3, 4, 5, 6] };
	const [first, second] = slotsForClips(rules, [], ["a", "b"], new Map());
	assert.ok(first && second);
	const s = setup();
	const copy = (id: string, account: string, url = VIDEO) => ({
		id,
		user_id: "owner",
		pipeline_id: "p2",
		status: "scheduled",
		trimmed_video_url: url,
		selected_account_ids: [account],
		scheduled_for: first.toISOString(),
	});
	const clip = { id: "q1", trimmed_video_url: VIDEO, selected_account_ids: ["on"] };
	const slotWith = async (other: Row) => {
		s.tables.pipeline_queue = [other];
		const times = await loadDuplicateTimes(s.db, "owner", [clip]);
		return slotsForClips(rules, [], ["q1"], times)[0]?.toISOString();
	};
	assert.equal(await slotWith(copy("c", "tiktok2")), second.toISOString(), "same platform: the next time");
	assert.equal(await slotWith(copy("c", "yt")), first.toISOString(), "another platform: the same time is fine");
	assert.equal(await slotWith(copy("c", "tiktok2", "https://cdn.example.com/other.mp4")), first.toISOString(), "another video");

	// The time a copy could not use stays free for the next clip.
	const spread = slotsForClips(rules, [], ["q1", "b"], new Map([["q1", [first.toISOString()]]]));
	assert.deepEqual(spread.map((d) => d?.toISOString()), [second.toISOString(), first.toISOString()]);
});

test("post now leaves a copy in review when the same video just went to that platform", async () => {
	for (const [account, placed] of [["tiktok2", false], ["yt", true]] as const) {
		const s = setup({ posting: { publish: "post_now" } });
		s.tables.pipeline_queue.push({
			id: "c", user_id: "owner", status: "posted", trimmed_video_url: VIDEO, selected_account_ids: [account], updated_at: new Date().toISOString(),
		});
		assert.equal((await s.run()).status === "placed", placed, account);
	}
});
