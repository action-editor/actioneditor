/**
 * A duplicated pipeline is switched off and carries no memory of the
 * original's runs; its child rows are copied for the copy's id; only the owner
 * can duplicate.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizePipelineAgent } from "../lib/pipeline/agent/settings";
import {
	duplicateGenerationSettings,
	duplicatePipeline,
	groupTemplateIds,
	PipelineDuplicateError,
} from "../lib/pipeline/duplicate";

type Row = Record<string, unknown>;

/** In-memory Supabase double: column lists, eq/gte filters, order + limit, insert with ids. */
function fakeDb(tables: Record<string, Row[]>) {
	let seq = 0;
	const from = (table: string) => {
		const filters: Array<(row: Row) => boolean> = [];
		let op: "select" | "insert" | "update" = "select";
		let payload: Row[] = [];
		let patch: Row = {};
		const orders: Array<{ column: string; ascending: boolean; nullsFirst: boolean }> = [];
		let limit = Number.POSITIVE_INFINITY;
		let columns: string[] | null = null;
		/** Like the real client, a column list returns only those columns. */
		const pick = (row: Row): Row =>
			columns ? Object.fromEntries(columns.filter((c) => c in row).map((c) => [c, row[c]])) : row;
		const run = () => {
			const rows = (tables[table] ??= []);
			if (op === "insert") {
				const made = payload.map((r) => ({ id: `${table}-new-${++seq}`, ...r }));
				rows.push(...made);
				return { data: made.map(pick), error: null };
			}
			const hit = rows.filter((row) => filters.every((f) => f(row)));
			if (op === "update") {
				for (const row of hit) Object.assign(row, patch);
				return { data: hit, error: null };
			}
			// Each .order() is a further sort key, as in PostgREST.
			const sorted = [...hit].sort((a, b) => {
				for (const o of orders) {
					const x = a[o.column];
					const y = b[o.column];
					if (x == null || y == null) {
						if (x == null && y == null) continue;
						return (x == null) === o.nullsFirst ? -1 : 1;
					}
					const d =
						typeof x === "number" && typeof y === "number"
							? x - y
							: String(x).localeCompare(String(y));
					if (d !== 0) return o.ascending ? d : -d;
				}
				return 0;
			});
			return { data: sorted.slice(0, limit).map(pick), error: null };
		};
		const q = {
			select: (list?: string) => {
				columns = list && list !== "*" ? list.split(",").map((c) => c.trim()) : null;
				return q;
			},
			insert: (rows: Row | Row[]) => {
				op = "insert";
				payload = Array.isArray(rows) ? rows : [rows];
				return q;
			},
			update: (next: Row) => {
				op = "update";
				patch = next;
				return q;
			},
			eq: (column: string, value: unknown) => {
				filters.push((row) => row[column] === value);
				return q;
			},
			gte: (column: string, value: unknown) => {
				filters.push((row) => String(row[column]) >= String(value));
				return q;
			},
			order: (column: string, o: { ascending?: boolean; nullsFirst?: boolean } = {}) => {
				const ascending = o.ascending ?? true;
				// PostgREST's default: nulls last ascending, first descending.
				orders.push({ column, ascending, nullsFirst: o.nullsFirst ?? !ascending });
				return q;
			},
			limit: (n: number) => {
				limit = n;
				return q;
			},
			maybeSingle: async () => {
				const r = run();
				return { data: r.data[0] ?? null, error: null };
			},
			single: async () => {
				const r = run();
				return { data: r.data[0] ?? null, error: null };
			},
			// biome-ignore lint/suspicious/noThenProperty: mimics the awaitable Supabase builder
			then: (resolve: (v: { data: Row[]; error: null }) => unknown) => resolve(run()),
		};
		return q;
	};
	return { client: { from } as unknown as SupabaseClient, tables };
}

const NOW = new Date("2026-11-19T12:00:00.000Z");

const SETTINGS = {
	agent: {
		enabled: true,
		publish: "next_slot",
		autoApprove: true,
		timezone: "America/New_York",
		slots: [{ hour: 9, minute: 0, claimedAt: "2026-01-01T00:00:00.000Z" }],
		lastWakeAt: "2026-11-18T09:00:00.000Z",
		lastPhase: "plan",
		queuedSlot: { key: "x" },
		workGraph: { nodes: [1] },
		plannedItemIds: ["q1"],
		posting: {
			enabled: true,
			publish: "next_slot",
			autoApprove: true,
			slots: [{ hour: 15, minute: 0, claimedAt: "2026-01-01T00:00:00.000Z" }],
			lastWakeAt: "2026-11-18T15:00:00.000Z",
			queuedSlot: { key: "y" },
			accountIds: ["acct1"],
		},
	},
	socialPlan: { slug: "my-plan", title: "Plan", board: { cards: [1], pipelineLinks: ["a"] } },
	bulkGenerate: {
		selectedGroupId: "g1",
		groups: [
			{
				id: "g1",
				name: "Main",
				templatesByRatio: { "9:16": "t1", "16:9": "t2" },
				ingestToken: "secret",
				mergeData: {
					rows: [{ id: "r1", values: { a: "1" }, templatesByRatio: { "9:16": "fork1" } }],
				},
				mergeImports: [
					{
						id: "imp",
						data: {
							rows: [{ id: "r1", values: { a: "1" }, templatesByRatio: { "9:16": "fork1" } }],
						},
					},
				],
			},
		],
	},
	selectedFiles: {
		"__shared_storage__::f1": { fileId: "f1", provider: "SharedStorage", sourceId: "__shared_storage__" },
		"rss:feed1::i1": { fileId: "i1", provider: "Rss", sourceId: "rss:feed1" },
		"website:s1::p1": { fileId: "p1", provider: "Website", sourceId: "website:s1" },
	},
	brandGuide: { voice: "plain" },
	avatars: { avatarIds: ["av1"] },
};

test("the copy is off and remembers nothing of the original's runs", () => {
	const before = structuredClone(SETTINGS);
	const { settings, was, droppedFeedFiles } = duplicateGenerationSettings(SETTINGS, NOW);
	assert.deepEqual(SETTINGS, before, "the original settings are not touched");
	assert.deepEqual(was, { autoGeneration: true, afterVideos: "next_slot" });

	const agent = normalizePipelineAgent(settings.agent);
	assert.equal(agent.enabled, false);
	assert.equal(agent.posting.enabled, false);
	assert.equal(agent.posting.publish, "review");
	assert.equal(agent.autoApprove, false);
	assert.equal(agent.lastWakeAt, null);
	assert.equal(agent.queuedSlot, null);
	assert.equal(agent.posting.queuedSlot, null);
	assert.deepEqual(agent.plannedItemIds, []);
	// Times are kept; the claim is new, so the copy queues behind older pipelines.
	assert.deepEqual(
		agent.slots.map((s) => [s.hour, s.minute, s.claimedAt]),
		[[9, 0, NOW.toISOString()]],
	);
	assert.deepEqual(
		agent.posting.slots.map((s) => [s.hour, s.claimedAt]),
		[[15, NOW.toISOString()]],
	);
	assert.deepEqual(agent.posting.accountIds, ["acct1"]);

	const raw = settings.agent as Row;
	assert.equal("workGraph" in raw, false);

	const plan = settings.socialPlan as { slug: string; board: { cards: number[]; pipelineLinks: unknown[] } };
	assert.equal(plan.slug, "");
	assert.deepEqual(plan.board, { cards: [1], pipelineLinks: [] });

	assert.equal(droppedFeedFiles, 2);
	assert.deepEqual(Object.keys(settings.selectedFiles as Row), ["__shared_storage__::f1"]);
	assert.deepEqual(settings.brandGuide, { voice: "plain" });
	assert.deepEqual(settings.avatars, { avatarIds: ["av1"] });
});

test("groups keep their templates; row forks and the ingest URL stay behind", () => {
	const { settings } = duplicateGenerationSettings(SETTINGS, NOW);
	const group = (settings.bulkGenerate as { groups: Row[] }).groups[0]!;
	assert.deepEqual(group.templatesByRatio, { "9:16": "t1", "16:9": "t2" });
	assert.equal("ingestToken" in group, false);
	const rows = (group.mergeData as { rows: Row[] }).rows;
	assert.deepEqual(rows, [{ id: "r1", values: { a: "1" } }]);
	const imported = ((group.mergeImports as Row[])[0]!.data as { rows: Row[] }).rows;
	assert.deepEqual(imported, [{ id: "r1", values: { a: "1" } }]);
	assert.deepEqual(groupTemplateIds(settings).sort(), ["t1", "t2"]);
});

test("empty settings duplicate to an off pipeline", () => {
	const { settings, was } = duplicateGenerationSettings(null, NOW);
	assert.deepEqual(was, { autoGeneration: false, afterVideos: "review" });
	assert.equal(normalizePipelineAgent(settings.agent).enabled, false);
	assert.equal("selectedFiles" in settings, false);
	assert.equal("bulkGenerate" in settings, false);
});

function seeded() {
	return fakeDb({
		pipeline_configs: [
			{
				id: "p1",
				name: "Daily clips",
				user_id: "owner",
				generation_settings: SETTINGS,
				sort_order: 4,
			},
		],
		pipeline_shares: [{ pipeline_id: "p1", user_id: "friend", role: "editor" }],
		pipeline_queue: [{ id: "q1", pipeline_id: "p1" }],
		posting_rules: [
			{
				id: "pr1",
				pipeline_id: "p1",
				user_id: "owner",
				posts_per_day: 3,
				time_slots: ["10:00"],
				timezone: "UTC",
				active_days: [1],
				updated_at: "2026-11-01T00:00:00.000Z",
			},
			// The same owner and pipeline saved under another install, earlier.
			{
				id: "pr0",
				pipeline_id: "p1",
				user_id: "owner",
				posts_per_day: 1,
				time_slots: ["08:00"],
				timezone: "UTC",
				active_days: [2],
				updated_at: "2026-10-01T00:00:00.000Z",
			},
		],
		storyline_pipeline_links: [{ storyline_id: "s1", pipeline_id: "p1" }],
		pipeline_avatar_calendars: [
			{ id: "c1", pipeline_id: "p1", avatar_id: "av1", day: "2026-11-01", hours: [] },
			{ id: "c2", pipeline_id: "p1", avatar_id: "av1", day: "2026-11-20", hours: [] },
		],
		pipeline_rss_feeds: [
			{
				id: "feed1",
				pipeline_id: "p1",
				url: "https://example.com/feed",
				title: "Feed",
				cadence: "daily",
				history_limit: 3,
				paused_at: null,
				next_due_at: "2026-11-19T13:00:00.000Z",
				etag: "abc",
			},
		],
		pipeline_website_sources: [
			{ id: "s1", pipeline_id: "p1", url: "https://example.com", title: "Site", mode: "pages" },
		],
		pipeline_website_pages: [
			{ id: "pg1", source_id: "s1", url: "https://example.com/a", status: "ingested" },
		],
	});
}

test("duplicatePipeline makes an off copy with its own child rows", async () => {
	const db = seeded();
	const result = await duplicatePipeline(db.client, {
		pipelineId: "p1",
		actorUserId: "owner",
		now: NOW,
	});
	assert.equal(result.pipeline.name, "Daily clips copy");
	assert.deepEqual(result.notes, []);
	assert.deepEqual(result.copied, {
		postingRules: 1,
		storylines: 1,
		calendarDays: 1,
		rssFeeds: 1,
		websites: 1,
		templates: 0,
	});
	assert.equal(result.droppedFeedFiles, 2);

	const newId = result.pipeline.id;
	const copy = db.tables.pipeline_configs!.find((r) => r.id === newId)!;
	assert.equal(copy.user_id, "owner");
	// The copy's legacy column holds the app's one id, never the source row's.
	assert.ok(!("experience_id" in copy), "no experience column is written");
	assert.equal(copy.sort_order, 5);
	assert.equal(normalizePipelineAgent((copy.generation_settings as Row).agent).enabled, false);

	// The original is as it was.
	const original = db.tables.pipeline_configs!.find((r) => r.id === "p1")!;
	assert.equal(normalizePipelineAgent((original.generation_settings as Row).agent).enabled, true);

	// Collaborators and the queue are not copied.
	assert.equal(db.tables.pipeline_shares!.length, 1);
	assert.equal(db.tables.pipeline_queue!.length, 1);

	// One rules row per owner: the newest of the original's two.
	const copiedRules = db.tables.posting_rules!.filter((r) => r.pipeline_id === newId);
	assert.equal(copiedRules.length, 1);
	const rules = copiedRules[0]!;
	assert.equal(rules.posts_per_day, 3);
	assert.ok(!("experience_id" in rules), "no experience column is written");
	assert.ok(db.tables.storyline_pipeline_links!.some((r) => r.pipeline_id === newId));
	assert.deepEqual(
		db.tables.pipeline_avatar_calendars!.filter((r) => r.pipeline_id === newId).map((r) => r.day),
		["2026-11-20"],
	);

	const feed = db.tables.pipeline_rss_feeds!.find((r) => r.pipeline_id === newId)!;
	assert.equal(feed.url, "https://example.com/feed");
	assert.ok(!("experience_id" in feed), "no experience column is written");
	assert.equal(feed.paused_at, NOW.toISOString());
	assert.equal(feed.next_due_at, null);
	assert.equal("etag" in feed, false);

	const site = db.tables.pipeline_website_sources!.find((r) => r.pipeline_id === newId)!;
	assert.ok(!("experience_id" in site), "no experience column is written");
	const pages = db.tables.pipeline_website_pages!.filter((r) => r.source_id === site.id);
	assert.deepEqual(
		pages.map((p) => [p.url, p.status]),
		[["https://example.com/a", "pending"]],
	);
});

test("copyTemplates points the copy at its own templates", async () => {
	const db = seeded();
	const cloned: string[] = [];
	const result = await duplicatePipeline(db.client, {
		pipelineId: "p1",
		actorUserId: "owner",
		name: "Variant B",
		copyTemplates: true,
		now: NOW,
		cloneTemplate: async (userId, templateId, pipelineId) => {
			assert.equal(userId, "owner");
			assert.equal(pipelineId, result_id());
			cloned.push(templateId);
			if (templateId === "t2") throw new Error("gone");
			return `${templateId}-copy`;
		},
	});
	function result_id() {
		return db.tables.pipeline_configs!.find((r) => r.name === "Variant B")!.id as string;
	}
	assert.deepEqual(cloned.sort(), ["t1", "t2"]);
	assert.equal(result.copied.templates, 1);
	assert.equal(result.notes.length, 1);
	assert.match(result.notes[0]!, /t2 \(gone\)/);
	const copy = db.tables.pipeline_configs!.find((r) => r.id === result.pipeline.id)!;
	const group = ((copy.generation_settings as Row).bulkGenerate as { groups: Row[] }).groups[0]!;
	assert.deepEqual(group.templatesByRatio, { "9:16": "t1-copy", "16:9": "t2" });
	// The original still points at its own.
	const original = db.tables.pipeline_configs!.find((r) => r.id === "p1")!;
	const originalGroup = ((original.generation_settings as Row).bulkGenerate as { groups: Row[] }).groups[0]!;
	assert.deepEqual(originalGroup.templatesByRatio, { "9:16": "t1", "16:9": "t2" });
});

test("only the owner can duplicate, and a missing pipeline is a 404", async () => {
	const db = seeded();
	await assert.rejects(
		duplicatePipeline(db.client, { pipelineId: "p1", actorUserId: "friend" }),
		(err: unknown) => err instanceof PipelineDuplicateError && err.status === 403,
	);
	await assert.rejects(
		duplicatePipeline(db.client, { pipelineId: "nope", actorUserId: "owner" }),
		(err: unknown) => err instanceof PipelineDuplicateError && err.status === 404,
	);
	assert.equal(db.tables.pipeline_configs!.length, 1);
});
