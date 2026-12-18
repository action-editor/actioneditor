/**
 * pipeline_share lists and revokes collaborators from the MCP, owner only;
 * folder_browse pages its listing (limit, cursor → nextCursor, hasMore, total);
 * pipeline_list pages summary rows and reads settings only for the page.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { pageInfo, readPage, slicePage } from "../lib/mcp/paging";
import { filterPipelinesByName, summarizePipeline } from "../lib/mcp/pipeline-list-summary";
import { pipelineTools } from "../lib/mcp/tools/pipelines";
import { sourceTools } from "../lib/mcp/tools/sources";
import { type McpToolContext, McpToolError, type ToolDef } from "../lib/mcp/types";
import { validateToolArgs } from "../lib/mcp/validate-args";

type Row = Record<string, unknown>;
type Call = { table: string; op: string; filters: Array<[string, string, unknown]>; range?: [number, number] };

/** In-memory Supabase double: eq/is filters apply, delete/update remove or match rows and return them. */
function fakeDb(tables: Record<string, Row[]>) {
	const calls: Call[] = [];
	const from = (table: string) => {
		const call: Call = { table, op: "select", filters: [] };
		const matches = () =>
			(tables[table] ?? []).filter((row) =>
				call.filters.every(([op, column, value]) =>
					op === "eq"
						? row[column] === value
						: op === "is"
							? (row[column] ?? null) === value
							: op === "in"
								? (value as unknown[]).includes(row[column])
								: true,
				),
			);
		const result = (one: boolean) => {
			calls.push(call);
			let data = matches();
			const count = data.length;
			if (call.op === "delete") tables[table] = (tables[table] ?? []).filter((r) => !data.includes(r));
			if (call.range) data = data.slice(call.range[0], call.range[1] + 1);
			return { data: one ? (data[0] ?? null) : data, error: null, count };
		};
		const builder: Record<string, unknown> = {};
		const chain =
			(fn: (...a: unknown[]) => void) =>
			(...a: unknown[]) => {
				fn(...a);
				return builder;
			};
		const filter = (op: string) => chain((column, value) => call.filters.push([op, String(column), value]));
		Object.assign(builder, {
			select: chain(() => {}),
			delete: chain(() => {
				call.op = "delete";
			}),
			update: chain(() => {
				call.op = "update";
			}),
			eq: filter("eq"),
			is: filter("is"),
			in: filter("in"),
			or: filter("or"),
			order: chain(() => {}),
			limit: chain(() => {}),
			range: chain((a, b) => {
				call.range = [Number(a), Number(b)];
			}),
			maybeSingle: () => Promise.resolve(result(true)),
			single: () => Promise.resolve(result(true)),
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
			then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
				Promise.resolve(result(false)).then(resolve, reject),
		});
		return builder;
	};
	return { client: { from } as never, calls };
}

const tool = (list: ToolDef[], name: string) => {
	const t = list.find((x) => x.name === name);
	assert.ok(t?.handler, name);
	return t as ToolDef & { handler: NonNullable<ToolDef["handler"]> };
};
const ctxFor = (userId: string, supabase: unknown) => ({ userId, supabase }) as unknown as McpToolContext;

function shareTables(): Record<string, Row[]> {
	return {
		pipeline_configs: [{ id: "p1", user_id: "owner", experience_id: "exp_1" }],
		// Bo is on the owner's team, so the owner may see Bo's address (memberEmailShown).
		teams: [{ id: "t1", owner_user_id: "owner" }],
		team_members: [{ team_id: "t1", user_id: "u-bo" }],
		pipeline_shares: [
			{ id: "s1", pipeline_id: "p1", user_id: "u-ann", role: "editor", via_team: false, created_at: "2026-11-01", user: { name: "Ann", email: "ann@x.com" } },
			{ id: "s2", pipeline_id: "p1", user_id: "u-bo", role: "viewer", via_team: true, created_at: "2026-11-02", user: { name: null, email: "bo@x.com" } },
		],
		pipeline_invites: [
			{ id: "i1", pipeline_id: "p1", role: "viewer", token: "tok1", email: null, created_by: "owner", expires_at: null, created_at: "2026-11-03", used_at: null, revoked_at: null },
			{ id: "i2", pipeline_id: "p1", role: "editor", token: "tok2", email: "cy@x.com", created_by: "owner", expires_at: null, created_at: "2026-11-04", used_at: null, revoked_at: null },
		],
	};
}

test("readPage clamps limit and reads cursor or offset", () => {
	assert.deepEqual(readPage({}, 50, 200), { limit: 50, offset: 0 });
	assert.deepEqual(readPage({ limit: 999, cursor: "100" }, 50, 200), { limit: 200, offset: 100 });
	assert.deepEqual(readPage({ limit: -3, offset: 7 }, 50, 200), { limit: 50, offset: 7 });
	assert.deepEqual(readPage({ cursor: "junk" }, 50, 200), { limit: 50, offset: 0 });
});

test("slicePage returns a page with total, hasMore and nextCursor", () => {
	const rows = Array.from({ length: 5 }, (_, i) => i);
	assert.deepEqual(slicePage(rows, { limit: 2, offset: 0 }), { items: [0, 1], total: 5, hasMore: true, nextCursor: "2" });
	assert.deepEqual(slicePage(rows, { limit: 2, offset: 4 }), { items: [4], total: 5, hasMore: false, nextCursor: null });
	assert.deepEqual(pageInfo({ limit: 2, offset: 2 }, 2, 4), { total: 4, hasMore: false, nextCursor: null });
});

test("pipeline_share list: shares as the share dialog shows them, plus open invites", async () => {
	const db = fakeDb(shareTables());
	const out = (await tool(pipelineTools, "pipeline_share").handler({ pipelineId: "p1", list: true }, ctxFor("owner", db.client))) as {
		shares: Array<Record<string, unknown>>;
		invites: Array<Record<string, unknown>>;
	};
	assert.deepEqual(
		out.shares.map((s) => [s.id, s.name, s.email, s.role, s.viaTeam, s.createdAt]),
		[
			// Ann is no teammate and never shared with the owner: her address is not shown.
			["s1", "Ann", null, "editor", false, "2026-11-01"],
			["s2", "bo@x.com", "bo@x.com", "viewer", true, "2026-11-02"],
		],
	);
	assert.deepEqual(out.invites[0], {
		id: "i1",
		kind: "link",
		email: null,
		role: "viewer",
		createdAt: "2026-11-03",
		expiresAt: null,
		path: "/app/media/pipeline-invite/tok1",
	});
	assert.equal(out.invites[1].kind, "email");
	assert.equal(out.invites[1].path, undefined, "email invites carry no link");
});

test("pipeline_share list and revoke are owner only", async () => {
	const db = fakeDb(shareTables());
	const share = tool(pipelineTools, "pipeline_share");
	for (const args of [{ list: true }, { removeShareId: "s2" }]) {
		await assert.rejects(
			() => share.handler({ pipelineId: "p1", ...args }, ctxFor("u-ann", db.client)),
			(e: unknown) => e instanceof McpToolError && e.status === 403,
		);
	}
	assert.ok(!db.calls.some((c) => c.op === "delete"), "a non-owner deletes nothing");
});

test("pipeline_share removeShareId revokes that share and 404s on a stranger's id", async () => {
	const tables = shareTables();
	const db = fakeDb(tables);
	const share = tool(pipelineTools, "pipeline_share");
	assert.deepEqual(await share.handler({ pipelineId: "p1", removeShareId: "s1" }, ctxFor("owner", db.client)), {
		ok: true,
		removed: true,
		shareId: "s1",
	});
	assert.deepEqual(tables.pipeline_shares.map((s) => s.id), ["s2"]);
	await assert.rejects(
		() => share.handler({ pipelineId: "p1", removeShareId: "s1" }, ctxFor("owner", db.client)),
		(e: unknown) => e instanceof McpToolError && e.status === 404,
	);
});

test("folder_browse accepts paging args", () => {
	const t = tool(sourceTools, "folder_browse");
	const props = (t.inputSchema as { properties: Record<string, unknown> }).properties;
	assert.ok(props.limit && props.cursor, "folder_browse has limit + cursor");
	const checked = validateToolArgs(t, { provider: "project", limit: 10, cursor: "20" });
	assert.ok(checked.ok, "folder_browse accepts paging args");
});

// --- pipeline_list: summary rows + paging (QA 2026-11-09: 387 KB in one reply) ---

const bigSettings = (n: number) => ({
	selectedFiles: Object.fromEntries(Array.from({ length: n }, (_, i) => [`url::${i}`, { name: `file ${i}`, padding: "x".repeat(200) }])),
	agent: { enabled: true, publish: "next_slot", posting: { publish: "next_slot" }, workGraph: { nodes: "y".repeat(2000) } },
	bulkGenerate: {
		selectedGroupId: "g2",
		groups: [
			{ id: "g1", name: "Square", templatesByRatio: { "1:1": "t1" }, mergeData: { rows: Array.from({ length: 50 }, () => ({ TITLE: "z".repeat(80) })) } },
			{ id: "g2", name: "Shorts", templatesByRatio: { "9:16": "t2", "16:9": "t3", "4:5": "" } },
			{ id: "f1", name: "Series", kind: "folder", templatesByRatio: {} },
		],
	},
});

test("summarizePipeline keeps what picking a pipeline needs", () => {
	const row = { id: "p1", name: "Spring", updated_at: "2026-11-01", created_at: "2026-10-01", shared: false, role: "owner" };
	const s = summarizePipeline(row, bigSettings(3));
	assert.deepEqual(s, {
		id: "p1",
		name: "Spring",
		updated_at: "2026-11-01",
		created_at: "2026-10-01",
		shared: false,
		role: "owner",
		groups: 2,
		templates: 3,
		selectedGroup: { id: "g2", name: "Shorts", ratios: ["9:16", "16:9"] },
		sources: 3,
		afterVideos: "next_slot",
		autoGenerate: true,
	});
	const empty = summarizePipeline({ ...row, id: "p2" }, undefined);
	assert.equal(empty.afterVideos, "review", "no agent settings is Leave in review");
	assert.equal(empty.sources, 0);
	assert.equal(empty.templates, 0);
	assert.equal(empty.autoGenerate, false);
	assert.equal(summarizePipeline(row, { agent: { posting: { publish: "post_now" } } }).afterVideos, "post_now");
	assert.equal(summarizePipeline(row, { selectedFiles: ["a", "b"] }).sources, 2, "legacy array");
	assert.deepEqual(filterPipelinesByName([{ name: "Spring Launch" }, { name: "Tips" }], " spring "), [{ name: "Spring Launch" }]);
	assert.equal(filterPipelinesByName([{ name: "a" }], "").length, 1);
});

function listTables(count: number): Record<string, Row[]> {
	return {
		pipeline_configs: [
			...Array.from({ length: count }, (_, i) => ({
				id: `own${i}`,
				name: i === 3 ? "Podcast Clips" : `Pipeline ${i}`,
				user_id: "me",
				experience_id: "exp_1",
				sort_order: i,
				created_at: "2026-10-01",
				updated_at: "2026-11-01",
				generation_settings: bigSettings(40),
			})),
			{ id: "theirs", name: "Shared Thing", user_id: "other", experience_id: "exp_2", sort_order: 0, generation_settings: {} },
		],
		pipeline_shares: [{ user_id: "me", role: "editor", pipeline: { id: "theirs", experience_id: "exp_2", user_id: "other" } }],
	};
}

test("pipeline_list returns summary rows a page at a time, with total / hasMore / nextCursor", async () => {
	const db = fakeDb(listTables(30));
	const list = tool(pipelineTools, "pipeline_list");
	const ctx = ctxFor("me", db.client);
	type Out = { pipelines: Array<Record<string, unknown>>; total: number; hasMore: boolean; nextCursor: string | null; scope: string };
	const first = (await list.handler({ experienceId: "exp_1" }, ctx)) as Out;
	assert.equal(first.pipelines.length, 25, "default page is 25");
	assert.equal(first.total, 31, "owned plus shared");
	assert.equal(first.hasMore, true);
	assert.equal(first.nextCursor, "25");
	// The reply says how to get the next page (a client may hold an old description).
	assert.equal((first as Out & { nextPage?: string }).nextPage, '6 more: call pipeline_list again with cursor "25".');
	assert.equal(first.pipelines[0].generation_settings, undefined, "no settings by default");
	assert.equal(first.pipelines[0].afterVideos, "next_slot");
	assert.equal(first.pipelines[0].sources, 40);
	const second = (await list.handler({ experienceId: "exp_1", cursor: first.nextCursor }, ctx)) as Out;
	assert.equal(second.pipelines.length, 6);
	assert.equal(second.hasMore, false);
	assert.equal(second.nextCursor, null);
	assert.equal((second as Out & { nextPage?: string }).nextPage, undefined, "no hint on the last page");
	const last = second.pipelines.at(-1) as Record<string, unknown>;
	assert.equal(last.id, "theirs");
	assert.equal(last.shared, true);
	assert.equal(last.role, "editor");

	const settingsReads = db.calls.filter((c) => c.filters.some(([op, col]) => op === "in" && col === "id") && c.table === "pipeline_configs");
	assert.ok(settingsReads.length >= 2, "settings are read per page by id");

	const found = (await list.handler({ experienceId: "exp_1", query: "podcast" }, ctx)) as Out;
	assert.deepEqual(found.pipelines.map((p) => p.name), ["Podcast Clips"]);
	assert.equal(found.total, 1);

	const full = (await list.handler({ experienceId: "exp_1", detail: "full" }, ctx)) as Out;
	assert.equal(full.pipelines.length, 5, "full rows page by 5");
	assert.ok(full.pipelines[0].generation_settings, "full rows carry generation_settings");
	assert.equal(full.nextCursor, "5");

	const summaryBytes = JSON.stringify(first).length;
	const fullBytes = JSON.stringify(
		(await list.handler({ experienceId: "exp_1", detail: "full", limit: 25 }, ctx)) as Out,
	).length;
	assert.ok(summaryBytes * 5 < fullBytes, `summary ${summaryBytes} B vs full ${fullBytes} B`);
});

test("pipeline_list accepts the paging and detail args", () => {
	const def = tool(pipelineTools, "pipeline_list");
	assert.equal(validateToolArgs(def, { limit: 10, cursor: "10", query: "x", detail: "full" }).ok, true);
	assert.match(def.description, /pipeline_get_settings/);
	assert.match(def.description, /nextCursor/);
});
