/**
 * Removing a collaborator by email, user id, share id or invite id, and the
 * database-error mapping every share route and tool uses. A revoke by email
 * used to reach Postgres as `.eq("id", "a@b.com")` on a uuid column and came
 * back to the caller as `invalid input syntax for type uuid` with a 500.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { McpToolError, type McpToolContext, type ToolDef } from "../lib/mcp/types";
import { pipelineTools } from "../lib/mcp/tools/pipelines";
import { OfferInviteError, revokeOfferInvite } from "../lib/product-lab/invite";
import {
	classifyRevokeTarget,
	emailTargetOf,
	invalidShareIdResponse,
	revokeCollaborator,
	SHARE_SPECS,
	shareDbError,
	shareErrorResponse,
} from "../lib/share/revoke";

type Row = Record<string, unknown>;
type PgError = { code: string; message: string };

const UUID_ERROR: PgError = { code: "22P02", message: 'invalid input syntax for type uuid: "ann@x.com"' };

/** In-memory PostgREST double: eq/neq/in/is/ilike filters; delete/update return the rows they touched. */
function fakeDb(tables: Record<string, Row[]>, failOn?: { table: string; op: string; error: PgError }) {
	const ops: Array<{ table: string; op: string }> = [];
	const from = (table: string) => {
		let op = "select";
		let patch: Row | null = null;
		const filters: Array<(r: Row) => boolean> = [];
		let limit = Number.POSITIVE_INFINITY;
		const run = (one: boolean) => {
			ops.push({ table, op });
			if (failOn && failOn.table === table && failOn.op === op) return { data: null, error: failOn.error };
			const rows = (tables[table] ?? []).filter((r) => filters.every((f) => f(r))).slice(0, limit);
			if (op === "delete") tables[table] = (tables[table] ?? []).filter((r) => !rows.includes(r));
			if (op === "update" && patch) for (const r of rows) Object.assign(r, patch);
			return { data: one ? (rows[0] ?? null) : rows, error: null };
		};
		const b: Record<string, unknown> = {};
		const chain = (fn: (...a: unknown[]) => void) => (...a: unknown[]) => {
			fn(...a);
			return b;
		};
		const likeToRe = (pattern: string) =>
			new RegExp(`^${pattern.replace(/\\([\\%_])/g, "$1").replace(/[.*+?^${}()|[\]]/g, "\\$&")}$`, "i");
		Object.assign(b, {
			select: chain(() => {}),
			delete: chain(() => {
				op = "delete";
			}),
			update: chain((p) => {
				op = "update";
				patch = p as Row;
			}),
			eq: chain((c, v) => filters.push((r) => r[c as string] === v)),
			neq: chain((c, v) => filters.push((r) => r[c as string] !== v)),
			in: chain((c, vs) => filters.push((r) => (vs as unknown[]).includes(r[c as string]))),
			is: chain((c, v) => filters.push((r) => (r[c as string] ?? null) === v)),
			ilike: chain((c, p) => filters.push((r) => likeToRe(String(p)).test(String(r[c as string] ?? "")))),
			limit: chain((n) => {
				limit = Number(n);
			}),
			maybeSingle: () => Promise.resolve(run(true)),
			single: () => Promise.resolve(run(true)),
			// biome-ignore lint/suspicious/noThenProperty: PostgREST builders are thenable; the double has to be too.
			then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(run(false)).then(res, rej),
		});
		return b;
	};
	return { client: { from } as never, ops };
}

const ANN = "11111111-1111-4111-8111-111111111111";
const BO = "22222222-2222-4222-8222-222222222222";
const S_ANN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const S_BO = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const INV_CY = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const P1 = "99999999-9999-4999-8999-999999999999";

function tables(): Record<string, Row[]> {
	return {
		users: [
			{ id: ANN, email: "ann@x.com" },
			{ id: BO, email: "bo@x.com" },
			{ id: "owner", email: "owner@x.com" },
		],
		pipeline_configs: [{ id: P1, user_id: "owner", experience_id: "exp_1" }],
		pipeline_shares: [
			{ id: S_ANN, pipeline_id: P1, user_id: ANN, role: "editor" },
			{ id: S_BO, pipeline_id: P1, user_id: BO, role: "viewer" },
		],
		pipeline_invites: [
			{ id: INV_CY, pipeline_id: P1, email: "cy@x.com", role: "editor", revoked_at: null, used_at: null },
		],
		project_members: [
			{ project_id: P1, user_id: "owner", role: "owner" },
			{ project_id: P1, user_id: ANN, role: "viewer" },
		],
		project_invites: [],
	};
}

test("shareDbError: an email in a uuid column is a 400 that says what to pass, never the Postgres text", () => {
	for (const by of ["email", "id", undefined] as const) {
		const out = shareDbError(UUID_ERROR, { entity: "pipeline", by });
		assert.equal(out.status, 400);
		assert.doesNotMatch(out.error, /invalid input syntax|uuid/i);
		assert.match(out.error, /email/);
	}
});

test("shareDbError maps the Postgres codes a share hits to a status and a sentence about the share", () => {
	const cases: Array<[PgError, number, RegExp]> = [
		[{ code: "22P02", message: 'invalid input value for enum pipeline_role: "admin"' }, 400, /role/],
		[{ code: "23505", message: 'duplicate key value violates unique constraint "avatar_shares_avatar_id_user_id_key"' }, 409, /already has access to this pipeline/],
		[{ code: "23503", message: "insert or update violates foreign key constraint" }, 404, /no longer exists/],
		[{ code: "42501", message: "permission denied for table pipeline_shares" }, 403, /permission/],
		[{ code: "", message: 'new row violates row-level security policy for table "pipeline_shares"' }, 403, /permission/],
		[{ code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" }, 404, /No collaborator/],
		[{ code: "57014", message: "canceling statement due to statement timeout" }, 503, /Try again/],
		[{ code: "XX000", message: "something internal and scary" }, 500, /Could not update sharing on this pipeline/],
	];
	for (const [err, status, re] of cases) {
		const out = shareDbError(err, { entity: "pipeline" });
		assert.equal(out.status, status, err.message);
		assert.match(out.error, re, err.message);
		assert.ok(!out.error.includes(err.message), `raw text leaked: ${err.message}`);
	}
	assert.equal(shareDbError(null, { entity: "set" }).status, 500);
});

test("shareErrorResponse is a JSON Response with the mapped status", async () => {
	const res = shareErrorResponse(UUID_ERROR, "voice");
	assert.equal(res.status, 400);
	const body = (await res.json()) as { error: string };
	assert.doesNotMatch(body.error, /invalid input syntax/);
});

test("classifyRevokeTarget, emailTargetOf and invalidShareIdResponse", async () => {
	assert.deepEqual(classifyRevokeTarget("  Ann@X.com "), { kind: "email", email: "ann@x.com" });
	assert.deepEqual(classifyRevokeTarget("user_abc123"), { kind: "id", id: "user_abc123" });
	assert.deepEqual(classifyRevokeTarget("@ann"), { kind: "handle", handle: "ann" });
	assert.deepEqual(classifyRevokeTarget(S_ANN), { kind: "id", id: S_ANN });
	assert.deepEqual(classifyRevokeTarget(""), { kind: "empty" });
	assert.deepEqual(classifyRevokeTarget(undefined), { kind: "empty" });
	assert.equal(emailTargetOf(null, S_ANN, "Bo@x.com"), "bo@x.com");
	assert.equal(emailTargetOf(null, S_ANN), null);
	assert.equal(invalidShareIdResponse(S_ANN, "pipeline"), null);
	assert.equal(invalidShareIdResponse(null, "pipeline"), null);
	const bad = invalidShareIdResponse("not-a-uuid", "pipeline");
	assert.equal(bad?.status, 400);
	assert.match(((await bad?.json()) as { error: string }).error, /pass email and the pipeline id/);
});

test("revokeCollaborator by email removes that person's share and returns the role it had", async () => {
	const t = tables();
	const db = fakeDb(t);
	const out = await revokeCollaborator(db.client, SHARE_SPECS.pipeline, P1, "ANN@x.com");
	assert.ok(out.ok);
	assert.equal(out.matchedBy, "email");
	assert.deepEqual(out.removedShares, [{ id: S_ANN, userId: ANN, role: "editor" }]);
	assert.deepEqual(t.pipeline_shares.map((s) => s.id), [S_BO]);
});

test("revokeCollaborator by email revokes a pending invite sent to that address", async () => {
	const t = tables();
	const out = await revokeCollaborator(fakeDb(t).client, SHARE_SPECS.pipeline, P1, "cy@x.com");
	assert.ok(out.ok);
	assert.deepEqual(out.removedShares, []);
	assert.deepEqual(out.revokedInvites.map((i) => i.id), [INV_CY]);
	assert.ok(t.pipeline_invites[0].revoked_at);
});

test("revokeCollaborator: an email with no share or invite is a 404 naming the email and the pipeline", async () => {
	const t = tables();
	const out = await revokeCollaborator(fakeDb(t).client, SHARE_SPECS.pipeline, P1, "nobody@x.com");
	assert.deepEqual(out, { ok: false, status: 404, error: "No collaborator with that email on this pipeline." });
	// A user who exists but has no share here is the same 404, and nothing is deleted.
	t.pipeline_shares = t.pipeline_shares.filter((s) => s.user_id !== BO);
	const again = await revokeCollaborator(fakeDb(t).client, SHARE_SPECS.pipeline, P1, "bo@x.com");
	assert.equal(again.ok, false);
	assert.equal(t.pipeline_shares.length, 1);
});

test("revokeCollaborator: the email's `_` is not a LIKE wildcard", async () => {
	const t = tables();
	(t.users as Row[]).push({ id: "jo", email: "joXn@x.com" });
	t.pipeline_shares.push({ id: "s-jo", pipeline_id: P1, user_id: "jo", role: "viewer" });
	const out = await revokeCollaborator(fakeDb(t).client, SHARE_SPECS.pipeline, P1, "jo_n@x.com");
	assert.equal(out.ok, false);
	assert.ok(t.pipeline_shares.some((s) => s.id === "s-jo"));
});

test("revokeCollaborator by share id, user id and invite id", async () => {
	let t = tables();
	let out = await revokeCollaborator(fakeDb(t).client, SHARE_SPECS.pipeline, P1, S_BO);
	assert.ok(out.ok && out.matchedBy === "shareId");
	t = tables();
	out = await revokeCollaborator(fakeDb(t).client, SHARE_SPECS.pipeline, P1, BO);
	assert.ok(out.ok && out.matchedBy === "userId");
	assert.deepEqual(out.ok && out.removedShares, [{ id: S_BO, userId: BO, role: "viewer" }]);
	t = tables();
	out = await revokeCollaborator(fakeDb(t).client, SHARE_SPECS.pipeline, P1, INV_CY);
	assert.ok(out.ok && out.matchedBy === "inviteId");
	const miss = await revokeCollaborator(fakeDb(tables()).client, SHARE_SPECS.pipeline, P1, "33333333-3333-4333-8333-333333333333");
	assert.deepEqual(miss, { ok: false, status: 404, error: "No collaborator or open invite with that id on this pipeline." });
});

test("revokeCollaborator: an @handle or nothing is a 400 that says what to pass", async () => {
	for (const target of ["@ann", "", undefined]) {
		const out = await revokeCollaborator(fakeDb(tables()).client, SHARE_SPECS.pipeline, P1, target);
		assert.equal(out.ok, false);
		assert.equal(!out.ok && out.status, 400);
		assert.match(!out.ok ? out.error : "", /email/);
	}
});

test("revokeCollaborator turns a database error into a readable failure", async () => {
	const db = fakeDb(tables(), { table: "pipeline_shares", op: "delete", error: UUID_ERROR });
	const out = await revokeCollaborator(db.client, SHARE_SPECS.pipeline, P1, "not-a-uuid");
	assert.equal(out.ok, false);
	assert.equal(!out.ok && out.status, 400);
	assert.doesNotMatch(!out.ok ? out.error : "", /invalid input syntax/);
	const down = fakeDb(tables(), { table: "users", op: "select", error: { code: "XX000", message: "boom" } });
	const failed = await revokeCollaborator(down.client, SHARE_SPECS.pipeline, P1, "ann@x.com");
	assert.deepEqual(failed, { ok: false, status: 500, error: "Could not update sharing on this pipeline. Try again." });
});

const tool = (list: ToolDef[], name: string) => {
	const t = list.find((x) => x.name === name);
	assert.ok(t?.handler, name);
	return t as ToolDef & { handler: NonNullable<ToolDef["handler"]> };
};
const ctxFor = (userId: string, supabase: unknown) => ({ userId, supabase }) as unknown as McpToolContext;

test("pipeline_share removeShareId accepts an email and 404s with a clear message for a stranger", async () => {
	const t = tables();
	const share = tool(pipelineTools, "pipeline_share");
	const out = (await share.handler({ pipelineId: P1, removeShareId: "ann@x.com" }, ctxFor("owner", fakeDb(t).client))) as {
		ok: boolean;
		removedShares: Array<{ userId: string; role: string }>;
	};
	assert.equal(out.ok, true);
	assert.deepEqual(out.removedShares.map((s) => [s.userId, s.role]), [[ANN, "editor"]]);
	await assert.rejects(
		() => share.handler({ pipelineId: P1, removeEmail: "zed@x.com" }, ctxFor("owner", fakeDb(t).client)),
		(e: unknown) =>
			e instanceof McpToolError && e.status === 404 && e.message === "No collaborator with that email on this pipeline.",
	);
});

test("pipeline_share: a raw uuid error from the database comes back as a 400 sentence", async () => {
	const db = fakeDb(tables(), { table: "pipeline_invites", op: "update", error: UUID_ERROR });
	await assert.rejects(
		() => tool(pipelineTools, "pipeline_share").handler({ pipelineId: P1, revokeInviteId: "bad" }, ctxFor("owner", db.client)),
		(e: unknown) => e instanceof McpToolError && e.status === 400 && !/invalid input syntax/.test(e.message),
	);
});

test("revokeOfferInvite: a bad id is a 400 sentence and a used or missing invite is a 404", async () => {
	const bad = fakeDb({ product_lab_offer_invites: [] }, { table: "product_lab_offer_invites", op: "update", error: UUID_ERROR });
	await assert.rejects(
		() => revokeOfferInvite(bad.client, "o1", "ann@x.com"),
		(e: unknown) => e instanceof OfferInviteError && e.status === 400 && !/invalid input syntax/.test(e.message),
	);
	await assert.rejects(
		() => revokeOfferInvite(fakeDb({ product_lab_offer_invites: [] }).client, "o1", INV_CY),
		(e: unknown) => e instanceof OfferInviteError && e.status === 404,
	);
});
