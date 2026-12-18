/**
 * Access-control fixes of 2026-12-08: template ids on pipelines, ingest tokens
 * for viewers, email disclosure in share lookups, and the route guards that
 * are only checkable by reading the source.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { withoutIngestTokens } from "../lib/bulk-generate/merge-ingest";
import { emailVisibleIds, searchShareablePeople, typedThisEmail } from "../lib/experience/member-search";
import { templateRefAllowed } from "../lib/pipeline/template-refs";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

const ME = "00000000-0000-4000-8000-000000000001";
const OWNER = "00000000-0000-4000-8000-000000000002";
const STRANGER = "00000000-0000-4000-8000-000000000003";

test("a pipeline may name built-ins, the caller's templates, and the owner's templates already on it", () => {
	const ctx = { userId: ME, pipelineOwnerId: OWNER, pipelineId: "p1" };
	const row = (user_id: string | null, extra: { is_builtin?: boolean; pipeline_id?: string | null } = {}) => ({
		id: "t",
		user_id,
		is_builtin: extra.is_builtin ?? false,
		pipeline_id: extra.pipeline_id ?? null,
	});
	assert.equal(templateRefAllowed(row(STRANGER, { is_builtin: true }), ctx), true);
	assert.equal(templateRefAllowed(row(ME), ctx), true);
	assert.equal(templateRefAllowed(row(OWNER, { pipeline_id: "p1" }), ctx), true);
	// The owner's template from another pipeline, or a stranger's, is refused.
	assert.equal(templateRefAllowed(row(OWNER, { pipeline_id: "p2" }), ctx), false);
	assert.equal(templateRefAllowed(row(STRANGER, { pipeline_id: "p1" }), ctx), false);
	// A new pipeline has no id yet: nothing of the owner's rides along.
	assert.equal(templateRefAllowed(row(OWNER, { pipeline_id: "p1" }), { ...ctx, pipelineId: null }), false);
});

test("ingest tokens are removed from the root and every group, nothing else", () => {
	const gen = {
		subtitles: { on: true },
		bulkGenerate: {
			ingestToken: "root",
			groups: [{ id: "g1", ingestToken: "a", name: "One" }, { id: "g2", name: "Two" }],
		},
	};
	const out = withoutIngestTokens(gen) as typeof gen;
	assert.equal(JSON.stringify(out).includes("ingestToken"), false);
	assert.deepEqual(out.bulkGenerate.groups, [{ id: "g1", name: "One" }, { id: "g2", name: "Two" }]);
	assert.deepEqual(out.subtitles, { on: true });
	// The stored object is not changed.
	assert.equal(gen.bulkGenerate.groups[0].ingestToken, "a");
	assert.equal(withoutIngestTokens(null), null);
});

test("an email counts as typed only when the whole address was typed", () => {
	assert.equal(typedThisEmail("Sam@Example.test", "sam@example.test"), true);
	assert.equal(typedThisEmail(STRANGER, "sam@example.test"), false);
	assert.equal(typedThisEmail("Sam", "sam@example.test"), false);
	assert.equal(typedThisEmail("sam@example.test", null), false);
});

type Row = Record<string, unknown>;
const SHARED_WITH = "00000000-0000-4000-8000-000000000004";
const SHARED_BY = "00000000-0000-4000-8000-000000000005";
const TEAMMATE = "00000000-0000-4000-8000-000000000006";
const TABLES: Record<string, Row[]> = {
	users: [
		{ id: ME, name: "Me", email: "me@example.test" },
		{ id: TEAMMATE, name: "Tessa Teammate", email: "tessa@example.test" },
		{ id: SHARED_WITH, name: "Sam Shared", email: "sam@example.test" },
		{ id: SHARED_BY, name: "Olive Sharer", email: "olive@example.test" },
		{ id: STRANGER, name: "Stan Stranger", email: "stan@example.test" },
	],
	teams: [{ id: "team-1", owner_user_id: ME }],
	team_members: [
		{ team_id: "team-1", user_id: ME },
		{ team_id: "team-1", user_id: TEAMMATE },
	],
	// The caller shared with SHARED_WITH (one-sided); SHARED_BY shared with the caller.
	pipeline_shares: [{ user_id: SHARED_WITH, added_by: ME }],
	media_shares: [{ user_id: ME, added_by: SHARED_BY }],
	product_lab_offer_shares: [],
	inspiration_library_shares: [],
};

function fakeDb(): SupabaseClient {
	const from = (table: string) => {
		let rows = [...(TABLES[table] ?? [])];
		const q = {
			select: () => q,
			eq: (col: string, v: unknown) => {
				rows = rows.filter((r) => r[col] === v);
				return q;
			},
			in: (col: string, vs: unknown[]) => {
				rows = rows.filter((r) => vs.includes(r[col]));
				return q;
			},
			ilike: (col: string, pattern: string) => {
				const want = pattern.replace(/\\([\\%_])/g, "$1").toLowerCase();
				rows = rows.filter((r) => String(r[col] ?? "").toLowerCase() === want);
				return q;
			},
			or: (expr: string) => {
				const conds = expr.split(",").map((c) => c.split(".eq."));
				rows = rows.filter((r) => conds.some(([col, v]) => r[col] === v));
				return q;
			},
			limit: () => q,
			maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
			// biome-ignore lint/suspicious/noThenProperty: mimics the awaitable query builder
			then: (resolve: (v: { data: Row[]; error: null }) => void) => resolve({ data: rows, error: null }),
		};
		return q;
	};
	return { from } as unknown as SupabaseClient;
}

test("emails are visible for the team and for people who shared with the caller, not for a share the caller made", async () => {
	const ids = await emailVisibleIds(fakeDb(), ME);
	assert.deepEqual([...ids].sort(), [TEAMMATE, SHARED_BY].sort());
});

test("an account id or a name does not turn into an address", async () => {
	const byId = await searchShareablePeople(fakeDb(), ME, STRANGER);
	assert.deepEqual(byId, [{ id: STRANGER, name: "Stan Stranger", username: null, email: null }]);
	// Shared with by the caller: listed by name, address hidden.
	const sam = await searchShareablePeople(fakeDb(), ME, "sam");
	assert.deepEqual(sam.map((h) => [h.id, h.email]), [[SHARED_WITH, null]]);
	// Nor found by part of that hidden address.
	assert.deepEqual(await searchShareablePeople(fakeDb(), ME, "sam@exa"), []);
	// Teammates and people who shared with the caller keep their address.
	assert.equal((await searchShareablePeople(fakeDb(), ME, TEAMMATE))[0]?.email, "tessa@example.test");
	assert.equal((await searchShareablePeople(fakeDb(), ME, "olive"))[0]?.email, "olive@example.test");
	// A typed address is shown back.
	assert.equal((await searchShareablePeople(fakeDb(), ME, "stan@example.test"))[0]?.email, "stan@example.test");
});

test("share routes decide email visibility before the new share exists", () => {
	for (const route of [
		"app/api/pipeline-configs/shares/route.ts",
		"app/api/social-connections/shares/route.ts",
		"app/api/media/shares/route.ts",
	]) {
		const src = read(route);
		assert.ok(!src.includes("user_email: userRow?.email ?? null"), route);
		assert.ok(!src.includes("user_email: u?.email ?? null"), route);
		const settled = src.indexOf("const emailOf = await memberEmailShown(supabase, userId);\n\t");
		assert.ok(settled > 0 && settled < src.lastIndexOf("resolveUserIdentifier(supabase"), route);
	}
});

test("ratio adapt checks the source and only overwrites writable, non-built-in targets", () => {
	const src = read("lib/template/components/adapt-ratio.ts");
	assert.match(src, /userCanSeeTemplate\(supabase, opts\.userId, tpl, source\.templateId\)/);
	assert.match(src, /\.eq\("id", target\.existingId\)\s*\.eq\("user_id", owner\)\s*\.eq\("is_builtin", false\)/);
	assert.match(read("app/api/pipeline-configs/route.ts"), /foreignTemplateIds\(supabase/);
});

test("public plan routes: own templates only, attach needs the owner, edit only for who can open it", () => {
	const list = read("app/api/plan/templates/route.ts");
	assert.match(list, /if \(!userId\) return Response\.json\(\[\]\)/);
	assert.match(list, /\.eq\("user_id", userId\)/);
	const plan = read("app/api/plan/[planId]/route.ts");
	assert.match(plan, /\.eq\("id", body\.shotstack_template_id\)\s*\.eq\("user_id", userId\)/);
	assert.match(read("lib/social/promotion-plan.ts"), /plan\.shotstack_template_id && canOpenTemplate/);
});

test("UGC writes need a session, and an existing creator", () => {
	const src = read("app/api/ugc/[ugcId]/route.ts");
	assert.match(src, /Sign in to create this plan/);
	assert.match(src, /Sign in to edit this plan/);
	assert.match(src, /plan\.createdBy && plan\.createdBy !== userId/);
	assert.match(src, /MAX_UGC_DATA_CHARS/);
});

test("saving a social version needs a session the plan recognises and a size cap", () => {
	const route = read("app/api/social/[socialId]/route.ts");
	assert.match(route, /op === "saveVersion"\) \{\s*\/\/[^\n]*\n\s*if \(!userId\)/);
	const lib = read("lib/social/board-actions.ts");
	assert.match(lib, /canSaveSocialVersion\(\{/);
	assert.match(lib, /MAX_SOCIAL_EDIT_CHARS/);
});

test("queue rows move only to a pipeline the caller edits; offload args are whitelisted", () => {
	const queue = read("app/api/pipeline-queue/route.ts");
	assert.match(queue, /assertPipelineAccess\(supabase, update\.pipeline_id, userId, "editor"\)/);
	const offload = read("app/api/social-meta/offload/route.ts");
	assert.ok(!offload.includes("...body"));
	assert.match(offload, /SOCIAL_META_ARG_KEYS/);
});

test("storage ledger: owner-scoped lookups and no takeover of another account's row", () => {
	assert.match(read("app/api/media/file/[fileId]/route.ts"), /\.eq\("ghl_media_id", file\.file_id\)\s*\.eq\("user_id", file\.owner_id\)/);
	assert.match(read("app/api/editor/record-direct-upload/route.ts"), /ledgerHeldByAnother\(userId, url, mediaId\)/);
	assert.match(read("lib/media/access.ts"), /ownersById\.get\(id\)\?\.has\(row\.user_id as string\)/);
});

test("a team invite is claimed before the member is added, and given back if that fails", () => {
	const src = read("lib/team/seats.ts");
	const accept = src.slice(src.indexOf("export async function acceptTeamInvite"));
	const claim = accept.indexOf('.is("used_at", null)');
	const insert = accept.indexOf('from("team_members").insert(');
	assert.ok(claim > 0 && insert > claim);
	assert.match(src, /update\(\{ used_at: null, used_by: null \}\)/);
});
