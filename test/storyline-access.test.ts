import assert from "node:assert/strict";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	StorylineAccessError,
	assertStorylineAccess,
	canEditStoryline,
	getStorylineMembership,
	storylineRoleSatisfies,
} from "../lib/storyline/access";
import { storylineTools } from "../lib/mcp/tools/storylines";
import { createStoryline, forkStoryline, listStorylinesForUser, replaceStorylineScenes } from "../lib/storyline";
import { fakeTables } from "./helpers/fake-tables";
import { schemaColumn, schemaHasRls, schemaTableStatements } from "./helpers/schema-sql";

test("owner and editor can edit; use-only cannot", () => {
	assert.equal(storylineRoleSatisfies("owner", "editor"), true);
	assert.equal(storylineRoleSatisfies("editor", "editor"), true);
	assert.equal(storylineRoleSatisfies("user", "editor"), false);
	assert.equal(canEditStoryline("user"), false);
	assert.equal(canEditStoryline("editor"), true);
});

type Row = Record<string, unknown>;

function makeBuilder(rows: Row[]) {
	let filtered = rows.slice();
	const builder: Record<string, unknown> = {};
	const ret = (): typeof builder => builder;
	builder.select = ret;
	builder.eq = (col: string, val: unknown) => {
		filtered = filtered.filter((r) => r[col] === val);
		return builder;
	};
	builder.maybeSingle = async () => ({ data: filtered[0] ?? null, error: null });
	return builder;
}

function makeSupabase(state: Record<string, { rows: Row[] }>) {
	return {
		from(table: string) {
			const t = state[table];
			if (!t) throw new Error(`Unknown table ${table}`);
			return makeBuilder(t.rows);
		},
	} as unknown as Parameters<typeof getStorylineMembership>[0];
}

const STORYLINE_ID = "bbbbbbbb-0000-0000-0000-000000000001";
const OWNER_ID = "11111111-1111-1111-1111-111111111111";
const EDITOR_ID = "22222222-2222-2222-2222-222222222222";
const USER_ID = "33333333-3333-3333-3333-333333333333";
const STRANGER_ID = "44444444-4444-4444-4444-444444444444";

const storylineRow = {
	id: STORYLINE_ID,
	user_id: OWNER_ID,
	name: "Street",
	layout: "shared_scene",
	selected_avatars: {},
	selected_objects: {},
	forked_from_storyline_id: null,
	created_at: "2026-08-20T00:00:00Z",
	updated_at: "2026-08-20T00:00:00Z",
};

function supabase() {
	return makeSupabase({
		user_storylines: { rows: [storylineRow] },
		storyline_shares: {
			rows: [
				{ storyline_id: STORYLINE_ID, user_id: EDITOR_ID, role: "editor" },
				{ storyline_id: STORYLINE_ID, user_id: USER_ID, role: "user" },
			],
		},
	});
}

test("membership: owner, editor, use-only, stranger", async () => {
	const db = supabase();
	assert.equal((await getStorylineMembership(db, STORYLINE_ID, OWNER_ID))?.role, "owner");
	assert.equal((await getStorylineMembership(db, STORYLINE_ID, EDITOR_ID))?.role, "editor");
	assert.equal((await getStorylineMembership(db, STORYLINE_ID, USER_ID))?.role, "user");
	assert.equal(await getStorylineMembership(db, STORYLINE_ID, STRANGER_ID), null);
});

test("edit requires editor; stranger is 404", async () => {
	const db = supabase();
	await assertStorylineAccess(db, STORYLINE_ID, OWNER_ID, "editor");
	await assertStorylineAccess(db, STORYLINE_ID, EDITOR_ID, "editor");
	await assert.rejects(
		() => assertStorylineAccess(db, STORYLINE_ID, USER_ID, "editor"),
		(e: unknown) => e instanceof StorylineAccessError && e.status === 403,
	);
	await assert.rejects(
		() => assertStorylineAccess(db, STORYLINE_ID, STRANGER_ID, "user"),
		(e: unknown) => e instanceof StorylineAccessError && e.status === 404,
	);
});

test("a storyline is pinned only to a pipeline that its maker may edit", async () => {
	const world = () =>
		fakeTables({
			pipeline_configs: [{ id: "p1", user_id: OWNER_ID, generation_settings: {} }],
			pipeline_shares: [
				{ pipeline_id: "p1", user_id: EDITOR_ID, role: "editor" },
				{ pipeline_id: "p1", user_id: USER_ID, role: "viewer" },
			],
			storyline_pipeline_links: [{ storyline_id: "the owner's", pipeline_id: "p1" }],
			user_storylines: [storylineRow],
			storyline_shares: [EDITOR_ID, USER_ID, STRANGER_ID].map((user_id) => ({ storyline_id: STORYLINE_ID, user_id, role: "user" })),
			storyline_scenes: [],
			storyline_outputs: [],
			avatar_generations: [],
		});
	type World = ReturnType<typeof world>;
	const pinned = (db: World) => db.tables.storyline_pipeline_links.map((l) => l.storyline_id);
	const ways = [
		(db: World, userId: string) => createStoryline(db.client, { userId, pipelineId: "p1" }),
		(db: World, userId: string) => forkStoryline(db.client, { userId, storylineId: STORYLINE_ID, pipelineId: "p1" }),
	];
	for (const make of ways) {
		for (const userId of [OWNER_ID, EDITOR_ID]) {
			const db = world();
			assert.deepEqual([(await make(db, userId)).storyline.id], pinned(db), userId);
		}
		for (const userId of [USER_ID, STRANGER_ID]) {
			const db = world();
			const before = structuredClone(db.tables);
			await assert.rejects(make(db, userId), (e: unknown) => e instanceof StorylineAccessError && e.status === 404, userId);
			assert.deepEqual(db.tables, before, "nothing was made or changed");
		}
	}
	// Somebody's old generation on it gets its storyline, and the pipeline keeps the pinned one.
	const db = world();
	db.tables.avatar_generations.push({ id: "g1", user_id: STRANGER_ID, pipeline_id: "p1", storyline_id: null, created_at: "2026-08-20T00:00:00Z" });
	const { storylines } = await listStorylinesForUser(db.client, { userId: STRANGER_ID });
	assert.ok(storylines.some((s) => s.id === db.tables.avatar_generations[0].storyline_id));
	assert.deepEqual(pinned(db), ["the owner's"]);
});

test("every storyline table has row level security and a deny-all policy", () => {
	for (const table of [
		"user_storylines",
		"storyline_scenes",
		"storyline_shares",
		"storyline_invites",
		"storyline_outputs",
		"storyline_pipeline_links",
	]) {
		assert.ok(schemaHasRls(table), `no row level security for ${table}`);
		assert.ok(
			schemaTableStatements(table).includes(
				`CREATE POLICY "${table}_deny_all" ON "public"."${table}" TO "anon", "authenticated" USING (false) WITH CHECK (false);`,
			),
			`no deny-all policy for ${table}`,
		);
	}
	assert.equal(schemaColumn("avatar_generations", "storyline_id"), '"storyline_id" "uuid"');
});

test("storyline_list allows a null pinnedStorylineId", () => {
	// Live audit: output validation rejected pinnedStorylineId: null.
	const list = storylineTools.find((t) => t.name === "storyline_list");
	assert.ok(list);
	const t = (
		list.outputSchema as {
			properties?: { pinnedStorylineId?: { type?: unknown } };
		}
	)?.properties?.pinnedStorylineId?.type;
	assert.ok(
		Array.isArray(t) && t.includes("string") && t.includes("null"),
		"pinnedStorylineId must be string|null",
	);
});

/** Just enough of the query builder for the writes under test. */
function fakeDb(tables: Record<string, Row[]>, failOn?: (table: string, op: string, rows: Row[]) => boolean) {
	const from = (table: string) => {
		const filters: Array<(r: Row) => boolean> = [];
		let op = "select";
		let payload: Row[] = [];
		const q = {
			select: () => q,
			eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
			in: (k: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[k])), q),
			order: () => q,
			limit: () => q,
			insert: (rows: Row | Row[]) => ((op = "insert"), (payload = [rows].flat()), q),
			upsert: (rows: Row[]) => ((op = "upsert"), (payload = rows), q),
			update: (patch: Row) => ((op = "update"), (payload = [patch]), q),
			delete: () => ((op = "delete"), q),
			maybeSingle: () => run().then((r) => ({ ...r, data: (r.data as Row[])[0] ?? null })),
			single: () => run().then((r) => ({ ...r, data: (r.data as Row[])[0] ?? null })),
			// biome-ignore lint/suspicious/noThenProperty: a fake of a thenable query builder
			then: (ok: (v: unknown) => unknown, no?: (e: unknown) => unknown) => run().then(ok, no),
		};
		const run = async (): Promise<{ data: unknown; error: unknown }> => {
			const rows = (tables[table] ??= []);
			const hits = rows.filter((r) => filters.every((f) => f(r)));
			if (op !== "select" && failOn?.(table, op, payload)) {
				return { data: null, error: new Error(`${op} refused`) };
			}
			if (op === "insert") rows.push(...payload);
			if (op === "upsert") {
				for (const row of payload) {
					const hit = rows.find((r) => r.id === row.id);
					if (hit) Object.assign(hit, row);
					else rows.push(row);
				}
			}
			if (op === "update") for (const r of hits) Object.assign(r, payload[0]);
			if (op === "delete") tables[table] = rows.filter((r) => !hits.includes(r));
			return { data: hits, error: null };
		};
		return q;
	};
	return { from } as unknown as SupabaseClient;
}

test("an unknown scene id refuses the whole call before anything is deleted", async () => {
	const tables = {
		user_storylines: [{ id: "s1", user_id: "u1" }] as Row[],
		storyline_scenes: [
			{ id: "keep-1", storyline_id: "s1", sort_order: 0 },
			{ id: "keep-2", storyline_id: "s1", sort_order: 1 },
		] as Row[],
	};
	await assert.rejects(
		replaceStorylineScenes(fakeDb(tables), {
			userId: "u1",
			storylineId: "s1",
			scenes: [{ id: "typo", lines: [], durationSec: 5 } as never],
		}),
		/not on this storyline: typo/,
	);
	assert.equal(tables.storyline_scenes.length, 2, "no scene deleted");
});
