/**
 * One posting schedule: a pipeline's Auto
 * post times answer first, the legacy posting_rules rows only while it has
 * none, and saving writes whole-hour slots into agent.posting.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	PostingScheduleError,
	agentSlotsFromRules,
	postingRulesFromAgentPosting,
	postingRulesFromLegacyRow,
	readPostingSchedule,
	savePipelinePostingSchedule,
} from "../lib/social/posting-schedule";

type Rows = Record<string, Record<string, unknown>[]>;

/** Just enough of the Supabase builder for these reads and the one update. */
function fakeSupabase(rows: Rows, writes: Record<string, unknown>[] = []): SupabaseClient {
	const from = (table: string) => {
		const filters: [string, unknown][] = [];
		let update: Record<string, unknown> | null = null;
		const pick = () =>
			(rows[table] ?? []).filter((r) =>
				filters.every(([k, v]) => (v === null ? r[k] == null : r[k] === v)),
			);
		const q = {
			select: () => q,
			update: (u: Record<string, unknown>) => {
				update = u;
				return q;
			},
			eq: (k: string, v: unknown) => {
				filters.push([k, v]);
				return q;
			},
			is: (k: string, v: unknown) => {
				filters.push([k, v]);
				return q;
			},
			order: () => q,
			limit: () => q,
			maybeSingle: async () => ({ data: pick()[0] ?? null, error: null }),
			then: (resolve: (v: { error: null }) => unknown) => {
				if (update) writes.push({ table, ...update });
				return Promise.resolve({ error: null }).then(resolve);
			},
		};
		return q;
	};
	return { from } as unknown as SupabaseClient;
}

test("Auto post times become PostingRules; none means null", () => {
	assert.equal(postingRulesFromAgentPosting({ slots: [] }), null);
	assert.equal(postingRulesFromAgentPosting(undefined), null);
	const rules = postingRulesFromAgentPosting({
		slots: [
			{ hour: 15, minute: 0, claimedAt: "2026-01-01T00:00:00Z" },
			{ hour: 9, minute: 0, claimedAt: "2026-01-01T00:00:00Z" },
		],
		timezone: "Europe/London",
		activeDays: [],
	});
	assert.deepEqual(rules, {
		posts_per_day: 2,
		time_slots: ["09:00", "15:00"],
		timezone: "Europe/London",
		active_days: [0, 1, 2, 3, 4, 5, 6],
	});
});

test("a legacy row keeps its earliest posts_per_day times", () => {
	assert.deepEqual(
		postingRulesFromLegacyRow({
			posts_per_day: 1,
			time_slots: ["15:00", "10:00"],
			timezone: "America/New_York",
			active_days: [1, 2],
		}),
		{ posts_per_day: 1, time_slots: ["10:00"], timezone: "America/New_York", active_days: [1, 2] },
	);
	assert.equal(postingRulesFromLegacyRow({ time_slots: ["10:00"], active_days: [] }), null);
	assert.deepEqual(
		agentSlotsFromRules(
			{ posts_per_day: 2, time_slots: ["10:30", "10:00"], timezone: "UTC", active_days: [1] },
			new Date("2026-11-29T00:00:00Z"),
		).map((s) => s.hour),
		[10],
	);
});

test("the pipeline's Auto post wins over its legacy row", async () => {
	const supabase = fakeSupabase({
		pipeline_configs: [
			{
				id: "p1",
				generation_settings: {
					agent: { posting: { slots: [{ hour: 8, minute: 0 }], timezone: "UTC", activeDays: [1] } },
				},
			},
			{ id: "p2", generation_settings: { agent: { posting: { slots: [] } } } },
		],
		posting_rules: [
			{ user_id: "u", pipeline_id: "p1", posts_per_day: 2, time_slots: ["10:00", "15:00"], timezone: "UTC", active_days: [1] },
			{ user_id: "u", pipeline_id: "p2", posts_per_day: 2, time_slots: ["10:00", "15:00"], timezone: "UTC", active_days: [1] },
		],
	});
	const p1 = await readPostingSchedule(supabase, "u", "p1");
	assert.equal(p1?.source, "pipeline");
	assert.deepEqual(p1?.time_slots, ["08:00"]);
	const p2 = await readPostingSchedule(supabase, "u", "p2");
	assert.equal(p2?.source, "legacy_pipeline");
	assert.deepEqual(p2?.time_slots, ["10:00", "15:00"]);
	assert.equal(await readPostingSchedule(supabase, "other", "p2"), null);
});

test("the owner's default row answers a pipeline with nothing of its own", async () => {
	const supabase = fakeSupabase({
		pipeline_configs: [{ id: "p3", generation_settings: {} }],
		posting_rules: [
			{ user_id: "u", pipeline_id: null, posts_per_day: 1, time_slots: ["12:00"], timezone: "UTC", active_days: [0] },
		],
	});
	const found = await readPostingSchedule(supabase, "u", "p3");
	assert.equal(found?.source, "legacy_default");
	assert.deepEqual(found?.time_slots, ["12:00"]);
});

test("saving writes whole-hour slots into agent.posting and refuses the rest", async () => {
	const writes: Record<string, unknown>[] = [];
	const supabase = fakeSupabase(
		{ pipeline_configs: [{ id: "p1", generation_settings: { name: "kept", agent: {} } }] },
		writes,
	);
	const saved = await savePipelinePostingSchedule(supabase, "p1", {
		timeSlots: ["15:00", "09:00"],
		timezone: "America/Chicago",
		activeDays: [1, 3],
	});
	assert.deepEqual(saved, {
		posts_per_day: 2,
		time_slots: ["09:00", "15:00"],
		timezone: "America/Chicago",
		active_days: [1, 3],
	});
	assert.equal(writes.length, 1);
	const gen = writes[0].generation_settings as { name: string; agent: { posting: { slots: { hour: number }[] } } };
	assert.equal(gen.name, "kept");
	assert.deepEqual(gen.agent.posting.slots.map((s) => s.hour), [9, 15]);

	await assert.rejects(
		savePipelinePostingSchedule(supabase, "p1", { timeSlots: ["09:30"] }),
		(e: unknown) => e instanceof PostingScheduleError && /whole hours/.test(e.message),
	);
	await assert.rejects(
		savePipelinePostingSchedule(supabase, "p1", { timeSlots: ["09:00", "09:00", "10:00"] }).then(() =>
			savePipelinePostingSchedule(supabase, "missing", { timeSlots: ["09:00"] }),
		),
		(e: unknown) => e instanceof PostingScheduleError && e.status === 404,
	);
});
