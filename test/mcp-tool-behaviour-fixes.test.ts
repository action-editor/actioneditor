/**
 * MCP tool behaviour bugs from the audit at 4d38a152: publish called a failed
 * QC "approved", a failed post "posted" and scheduled the wrong clips; a direct
 * Product Lab share made an editor; an in-scene presenter baked an overlay; an
 * idempotencyKey did nothing on the mesh and AI-content tools; the box
 * scheduler waited on a tab that refuses the render; and AI content took
 * another user's pipeline and avatars. Each test failed before its fix.
 *
 *   pnpm exec tsx --test test/mcp-tool-behaviour-fixes.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { assertAiContentInputsAccess } from "../lib/ai-content/access";
import { ApprovalNeededError } from "../lib/mcp/approval";
import { findReusableJob } from "../lib/mcp/idempotency";
import { heldSessionsByUser, pendingCoverage } from "../lib/mcp/page-runner";
import { guidedTools } from "../lib/mcp/tools/guided";
import { productLabTools } from "../lib/mcp/tools/product-lab";
import { writeCopy } from "../lib/posting/copy";
import { scheduleTools } from "../lib/mcp/tools/schedule";
import { type McpToolContext, McpToolError } from "../lib/mcp/types";
import { presenterModeFor } from "../packages/actioneditor-editor/services/presenter-mode";
import { readSource } from "./helpers/read-source";

// ─── A small in-memory Supabase ──────────────────────────────────────────────

type Row = Record<string, unknown>;

/** eq / in / is / ilike filter; select, update, insert and upsert; everything else is a no-op. */
function fakeSupabase(tables: Record<string, Row[]>) {
	const writes: Array<{ table: string; op: string; row: Row }> = [];
	const cellOf = (row: Row, col: string) => {
		const json = col.match(/^(\w+)->>(\w+)$/);
		if (json) {
			const v = (row[json[1]] as Row | null)?.[json[2]];
			return v == null ? null : String(v);
		}
		return row[col];
	};
	function from(table: string) {
		const filters: Array<(row: Row) => boolean> = [];
		let op: "select" | "update" | "insert" | "upsert" = "select";
		let payload: Row = {};
		let limit = Number.POSITIVE_INFINITY;
		const rows = () => (tables[table] ??= []);
		const run = (): Row[] => {
			if (op === "insert" || op === "upsert") {
				const row = { id: `${table}-${rows().length + 1}`, ...payload };
				rows().push(row);
				writes.push({ table, op, row });
				return [row];
			}
			const hit = rows().filter((r) => filters.every((f) => f(r))).slice(0, limit);
			if (op === "update") {
				for (const r of hit) Object.assign(r, payload);
				for (const r of hit) writes.push({ table, op, row: { ...r } });
			}
			return hit;
		};
		const q: Record<string, unknown> = {};
		const chain = (fn: (...a: never[]) => void) => (...a: never[]) => {
			fn(...a);
			return q;
		};
		Object.assign(q, {
			select: chain(() => {}),
			order: chain(() => {}),
			or: chain(() => {}),
			not: chain(() => {}),
			gte: chain(() => {}),
			limit: chain((n: number) => {
				limit = n;
			}),
			eq: chain((col: string, v: unknown) => filters.push((r) => cellOf(r, col) === v)),
			in: chain((col: string, vs: unknown[]) => filters.push((r) => vs.includes(cellOf(r, col)))),
			is: chain((col: string, v: unknown) => filters.push((r) => (cellOf(r, col) ?? null) === v)),
			ilike: chain((col: string, p: string) =>
				filters.push((r) => String(cellOf(r, col) ?? "").toLowerCase() === p.replace(/\\/g, "").toLowerCase()),
			),
			update: chain((p: Row) => {
				op = "update";
				payload = p;
			}),
			insert: chain((p: Row) => {
				op = "insert";
				payload = p;
			}),
			upsert: chain((p: Row) => {
				op = "upsert";
				payload = p;
			}),
			maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
			single: async () => {
				const r = run()[0];
				return r ? { data: r, error: null } : { data: null, error: { message: "no rows" } };
			},
			// biome-ignore lint/suspicious/noThenProperty: a Supabase query is awaited directly.
			then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
				Promise.resolve({ data: run(), error: null }).then(resolve, reject),
		});
		return q;
	}
	return { client: { from } as unknown as McpToolContext["supabase"], writes, tables };
}

// ─── 1. publish ──────────────────────────────────────────────────────────────

async function runPublish(
	args: Record<string, unknown>,
	script: Record<string, (a: Record<string, unknown>) => unknown>,
) {
	const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
	const ctx: McpToolContext = {
		userId: "u1",
		supabase: {} as McpToolContext["supabase"],
		catalog: "guided",
		async invoke(tool, a) {
			calls.push({ tool, args: a });
			return script[tool] ? script[tool](a) : { ok: true };
		},
	};
	const tool = guidedTools.find((t) => t.name === "publish");
	assert.ok(tool?.handler);
	const result = (await tool.handler(args, ctx)) as Record<string, unknown>;
	return { calls, result };
}

test("publish never calls a QC-failed item approved or offers to schedule it", async () => {
	const { result } = await runPublish(
		{ queueItemIds: ["bad"] },
		{ queue_qc_render: () => ({ ok: true, verdict: { pass: false, issues: [{ kind: "black" }] } }) },
	);
	const next = (result.nextStep ?? {}) as Record<string, unknown>;
	assert.equal(result.ok, false);
	assert.doesNotMatch(String(next.label ?? ""), /^Approved/);
	assert.notEqual(next.tool, "queue_schedule");
	assert.doesNotMatch(JSON.stringify(next), /"bad"/, "no step names the failed item");
});

test("publish: the qc:false rerun hint lists only the items still running", async () => {
	// The QC wait polls until its budget runs out: move the clock on each poll.
	const realNow = Date.now;
	let offset = 0;
	Date.now = () => realNow() + offset;
	const { result } = await runPublish(
		{ queueItemIds: ["bad", "slow"] },
		{
			queue_qc_render: (a) =>
				a.queueItemId === "bad"
					? { ok: true, verdict: { pass: false, issues: [{ kind: "nsfw" }] } }
					: { status: "running", jobId: "qc-slow" },
			mcp_job_status: () => {
				offset += 60_000;
				return { done: false, status: "running" };
			},
		},
	).finally(() => {
		Date.now = realNow;
	});
	const remaining = String((result.nextStep as Record<string, unknown>).remaining ?? "");
	assert.match(remaining, /"slow"/);
	assert.doesNotMatch(remaining, /"bad"/, "qc:false would skip QC on the failed item");
});

test("publish: with one approved and one failed, the next step names the approved one", async () => {
	const { result } = await runPublish(
		{ queueItemIds: ["bad", "good"] },
		{
			queue_qc_render: (a) =>
				a.queueItemId === "bad"
					? { ok: true, verdict: { pass: false, issues: [{ kind: "nsfw" }] } }
					: { ok: true, verdict: { pass: true, issues: [] } },
		},
	);
	const next = result.nextStep as { tool: string; args: { id: string } };
	assert.equal(next.tool, "queue_schedule");
	assert.equal(next.args.id, "good");
});

test("publish after:'now' reports a failed post as post_failed, not posted", async () => {
	const { result } = await runPublish(
		{ queueItemIds: ["q1"], after: "now", qc: false },
		{ queue_post_now: () => ({ ok: false, status: "failed", results: [{ accountId: "a", ok: false, error: "token" }] }) },
	);
	const item = (result.items as Array<Record<string, unknown>>)[0];
	assert.equal(item.status, "post_failed");
	assert.equal(result.ok, false);
});

test("publish after:'now' keeps going when queue_post_now throws", async () => {
	const { result } = await runPublish(
		{ queueItemIds: ["q1", "q2"], after: "now", qc: false },
		{
			queue_post_now: (a) => {
				if (a.id === "q1") throw new Error("no accounts");
				return { ok: true, status: "posted", results: [] };
			},
		},
	);
	const items = result.items as Array<Record<string, unknown>>;
	assert.deepEqual(
		items.map((i) => i.status),
		["post_failed", "posted"],
	);
	assert.equal(result.ok, false);
});

test("publish leaves a clip nobody approved in review, and with the user's yes it goes on with the text they saw", async () => {
	const held = (a: Record<string, unknown>) => {
		if (a.userApproved !== true && a.id !== "free") throw new ApprovalNeededError(String(a.id), "After videos is Leave in review");
		return { item: { id: a.id, status: "approved" } };
	};
	const script = { queue_qc_render: () => ({ ok: true, verdict: { pass: true, issues: [] } }), queue_approve: held };
	const { calls, result } = await runPublish({ queueItemIds: ["q1", "free", "q2"], accountIds: ["yt"], pipelineId: "p1" }, script);
	const items = result.items as Array<{ queueItemId: string; status: string; why?: string; socialMeta?: unknown }>;
	assert.deepEqual(items.map((i) => [i.queueItemId, i.status]), [["q1", "needs_approval"], ["free", "approved"], ["q2", "needs_approval"]]);
	assert.deepEqual([items[0].why, Boolean(items[0].socialMeta)], ["After videos is Leave in review", true], "its check and text are done");
	assert.equal(result.ok, true, "waiting for the user is no failure");
	assert.ok(calls.every((c) => c.args.userApproved === undefined));

	// The next step is a question, with no tool to follow without its answer.
	const next = result.nextStep as { tool?: string; askUser?: string; alternatives: Array<{ tool: string; args: Record<string, unknown> }> };
	assert.equal(next.tool, undefined);
	assert.match(String(next.askUser), /approve/);
	assert.deepEqual(next.alternatives.map((a) => a.tool), ["publish"]);
	const { args } = next.alternatives[0];
	assert.deepEqual(args, { queueItemIds: ["q1", "q2"], userApproved: true, qc: false, after: "review", pipelineId: "p1", accountIds: ["yt"] });

	const saved: Record<string, unknown> = { q1: writeCopy({}, { general: { caption: "What they said yes to" } }), q2: writeCopy({}, { general: { title: "Clip 3" } }) };
	const yes = await runPublish(args, { ...script, queue_get_social_meta: (a) => ({ id: a.id, socialMeta: saved[String(a.id)] }) });
	assert.deepEqual((yes.result.items as Array<{ status: string }>).map((i) => i.status), ["approved", "approved"]);
	assert.deepEqual(yes.calls.filter((c) => c.tool === "generate_social_meta").map((c) => c.args.queueItemId), ["q2"], "only the clip that has no text gets one");
	assert.deepEqual(yes.calls.filter((c) => c.tool === "queue_approve").map((c) => c.args), ["q1", "q2"].map((id) => ({ id, accountIds: ["yt"], userApproved: true })));

	for (const after of ["now", "auto"]) {
		const asked = await runPublish({ queueItemIds: ["q1"], after, pipelineId: "p1", qc: false }, script);
		assert.equal(asked.result.ok, false, "it was to go out, and did not");
		assert.ok(!asked.calls.some((c) => c.tool === "queue_post_now" || c.tool === "queue_auto_schedule"));
		assert.equal((asked.result.nextStep as { alternatives: Array<{ args: { after: string } }> }).alternatives[0].args.after, after);
	}
});

test("publish where nothing can write: a clip with its caption goes on, one with a working title only stays in review", async () => {
	const saved: Record<string, unknown> = {
		written: writeCopy({}, { general: { title: "A title", caption: "Its own caption", hashtags: ["one"] } }),
		untouched: writeCopy({}, { general: { title: "Clip 3" } }),
	};
	const { calls, result } = await runPublish(
		{ queueItemIds: ["untouched", "written"], qc: false },
		{
			generate_social_meta: () => {
				throw new McpToolError("Nothing that can write this is on.", 503);
			},
			queue_get_social_meta: (a) => ({ id: a.id, socialMeta: saved[String(a.id)] }),
		},
	);
	const items = result.items as Array<{ queueItemId: string; status: string; error?: string }>;
	assert.deepEqual(items.map((i) => [i.queueItemId, i.status]), [["untouched", "no_text"], ["written", "approved"]]);
	assert.match(String(items[0].error), /Nothing that can write/);
	assert.deepEqual(calls.filter((c) => c.tool === "queue_approve").map((c) => c.args.id), ["written"], "a clip without text is never approved");
	assert.equal(result.ok, false);

	// Alone, the next step says how to give it one.
	const alone = await runPublish(
		{ queueItemIds: ["untouched"], qc: false },
		{
			generate_social_meta: () => {
				throw new McpToolError("Nothing that can write this is on.", 503);
			},
			queue_get_social_meta: () => ({ socialMeta: null }),
		},
	);
	const next = alone.result.nextStep as { tool: string; args: { id: string } };
	assert.deepEqual([next.tool, next.args.id], ["queue_set_social_meta", "untouched"]);

	// Any other failure still stops the call.
	await assert.rejects(
		runPublish({ queueItemIds: ["written"], qc: false }, {
			generate_social_meta: () => {
				throw new McpToolError("The database is away", 500);
			},
		}),
		/database is away/,
	);
});

test("publish after:'auto' schedules exactly the approved ids it was given", async () => {
	const { calls } = await runPublish(
		{ queueItemIds: ["bad", "good"], after: "auto", pipelineId: "p1" },
		{
			queue_qc_render: (a) =>
				a.queueItemId === "bad"
					? { ok: true, verdict: { pass: false, issues: [{ kind: "nsfw" }] } }
					: { ok: true, verdict: { pass: true, issues: [] } },
		},
	);
	const auto = calls.find((c) => c.tool === "queue_auto_schedule");
	assert.ok(auto);
	assert.deepEqual(auto.args.ids, ["good"]);
});

test("queue_auto_schedule with ids schedules only those, not the oldest approved", async () => {
	const fake = fakeSupabase({
		pipeline_configs: [{ id: "p1", user_id: "u1" }],
		pipeline_queue: [
			{ id: "old", user_id: "u1", pipeline_id: "p1", status: "approved", selected_account_ids: [] },
			{ id: "new", user_id: "u1", pipeline_id: "p1", status: "approved", selected_account_ids: [] },
		],
	});
	const tool = scheduleTools.find((t) => t.name === "queue_auto_schedule");
	assert.ok(tool?.handler);
	const out = (await tool.handler(
		{ pipelineId: "p1", ids: ["new"], limit: 1 },
		{ userId: "u1", supabase: fake.client },
	)) as { scheduled: Array<{ id: string }> };
	assert.deepEqual(
		out.scheduled.map((s) => s.id),
		["new"],
	);
	assert.equal(fake.tables.pipeline_queue.find((r) => r.id === "old")?.status, "approved");
});

// ─── 2. product_lab_share ────────────────────────────────────────────────────

async function share(args: Record<string, unknown>) {
	const fake = fakeSupabase({
		product_lab_offers: [{ id: "o1", user_id: "u1" }],
		users: [{ id: "u2", email: "a@b.com" }],
	});
	const tool = productLabTools.find((t) => t.name === "product_lab_share");
	assert.ok(tool?.handler);
	await tool.handler({ offerId: "o1", ...args }, { userId: "u1", supabase: fake.client });
	return fake.writes;
}

test("product_lab_share to a person with no role makes them a viewer", async () => {
	const writes = await share({ userIdentifier: "a@b.com" });
	const row = writes.find((w) => w.table === "product_lab_offer_shares");
	assert.equal(row?.row.role, "viewer");
});

test("product_lab_share to an unknown email with no role invites a viewer", async () => {
	const writes = await share({ userIdentifier: "new@b.com" });
	const row = writes.find((w) => w.table === "product_lab_offer_invites");
	assert.equal(row?.row.email, "new@b.com");
	assert.equal(row?.row.role, "viewer");
});

test("product_lab_share link invites stay editor by default, and an explicit role wins", async () => {
	const link = await share({ link: true });
	assert.equal(link.find((w) => w.table === "product_lab_offer_invites")?.row.role, "editor");
	const editor = await share({ userIdentifier: "a@b.com", role: "editor" });
	assert.equal(editor.find((w) => w.table === "product_lab_offer_shares")?.row.role, "editor");
});

// ─── 3. editor_add_presenter mode ────────────────────────────────────────────

test("an in-scene presenter defaults to avatar mode", () => {
	assert.equal(presenterModeFor({ placement: "in-scene", script: "Hi", voiceId: "af_heart" }), "avatar");
	assert.equal(presenterModeFor({ objectClipId: "clip-1", start: 5.4, script: "Fair enough." }), "avatar");
	assert.equal(presenterModeFor({ script: "Hi" }), "talking-object");
	assert.equal(presenterModeFor({ mode: "avatar", script: "Hi" }), "avatar");
	assert.equal(presenterModeFor({ mode: "talking-object", placement: "in-scene" }), "talking-object");
});

test("editor_add_presenter takes its mode from presenterModeFor", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /const mode = presenterModeFor\(args\);/);
	assert.doesNotMatch(ops, /str\(args\.mode, "talking-object"\)/);
});

// ─── 4. idempotencyKey on server tools that queue another tool ───────────────

function jobsTable(rows: Row[]) {
	return fakeSupabase({
		mcp_jobs: rows.map((r) => ({ user_id: "u1", created_at: new Date().toISOString(), ...r })),
		avatar_generation_segments: [{ id: "seg-1", generation_id: "gen-1" }],
	});
}

test("object_generate_mesh and avatar_generate_mesh find the TRELLIS job their key started", async () => {
	const fake = jobsTable([
		{ id: "j1", tool: "editor_generate_product_mesh", status: "running", args: { idempotencyKey: "k1", objectId: "obj-1" } },
		{ id: "j2", tool: "editor_generate_mesh", status: "done", result: { glbUrl: "https://x/a.glb" }, args: { idempotencyKey: "k2", avatarId: "av-1" } },
	]);
	const obj = await findReusableJob(fake.client, "u1", "object_generate_mesh", "k1");
	assert.equal(obj?.jobId, "j1");
	assert.equal((obj as unknown as Record<string, unknown> | null)?.objectId, "obj-1");
	const av = await findReusableJob(fake.client, "u1", "avatar_generate_mesh", "k2");
	assert.equal(av?.jobId, "j2");
	assert.equal((av as unknown as Record<string, unknown> | null)?.avatarId, "av-1");
	assert.equal(await findReusableJob(fake.client, "u1", "object_generate_mesh", "other"), null);
});

test("pipeline_generate_ai_content and avatar_expand_clip find the Wan job their key started, with its generation", async () => {
	const fake = jobsTable([
		{ id: "j3", tool: "editor_animate_scene", status: "running", args: { idempotencyKey: "k3", __aiContentSegmentId: "seg-1" } },
	]);
	for (const tool of ["pipeline_generate_ai_content", "avatar_expand_clip", "avatar_regenerate_segment"]) {
		const reused = (await findReusableJob(fake.client, "u1", tool, "k3")) as Record<string, unknown> | null;
		assert.equal(reused?.jobId, "j3", tool);
		assert.equal(reused?.generationId, "gen-1", tool);
		assert.equal(reused?.segmentId, "seg-1", tool);
	}
});

test("the key reaches the queued job on every one of those tools", () => {
	const mesh = readFileSync("lib/object/generate-mesh.ts", "utf8");
	// A product's model on a box, the same held for the person's tab (their Hugging Face), and a character's.
	assert.equal(mesh.match(/\.\.\.idempotencyArg\(opts\.idempotencyKey\)/g)?.length, 3, "every mesh dispatch carries it");
	const run = readFileSync("lib/ai-content/run.ts", "utf8");
	assert.match(run, /\.\.\.idempotencyArg\(opts\.idempotencyKey\)/, "dispatchScene carries it");
	assert.equal(run.match(/idempotencyKey: opts\.idempotencyKey/g)?.length, 3, "start, expand and regenerate pass it to dispatchScene");
	const tools = readFileSync("lib/mcp/tools/avatars.ts", "utf8");
	assert.equal(tools.match(/idempotencyKey: idempotencyKeyOf\(args\)/g)?.length, 5, "all five handlers forward the key");
});

// ─── 5. the box scheduler and a tab's held session ───────────────────────────

test("a render is not held back for a tab holding another template's session", () => {
	const now = Date.now();
	const tab = {
		user_id: "u1",
		device_id: "dev-1",
		user_agent: "Mozilla/5.0 (Macintosh)",
		last_seen_at: new Date(now - 1_000).toISOString(),
		connected_at: new Date(now - 60_000).toISOString(),
		capabilities: { sessionSaved: false },
	};
	const held = heldSessionsByUser([
		{ user_id: "u1", device_id: "dev-1", template_id: "other-template" },
		{ user_id: "u2", device_id: "dev-9", template_id: "t9" },
	]);
	assert.deepEqual(held.get("u1"), [{ deviceId: "dev-1", templateId: "other-template" }]);
	const isCovered = pendingCoverage({ rows: [tab] as never, held, now });
	assert.equal(isCovered("u1", "template_render_video", { templateId: "t1" }), false);
	const free = pendingCoverage({ rows: [tab] as never, held: new Map(), now });
	assert.equal(free("u1", "template_render_video", { templateId: "t1" }), true);
});

test("the pending route reads held sessions and passes them", () => {
	const pending = readFileSync("app/api/worker/pending/route.ts", "utf8");
	assert.match(pending, /pendingCoverage\(\{ rows: presenceRows, held: heldByUser, now \}\)/);
	assert.match(pending, /\.from\("editor_sessions"\)[\s\S]{0,120}\.eq\("status", "live"\)/);
});

// ─── Lead: AI content with another user's pipeline or avatars ────────────────

test("AI content refuses another user's pipeline and avatars", async () => {
	const fake = fakeSupabase({
		pipeline_configs: [
			{ id: "mine", user_id: "u1" },
			{ id: "theirs", user_id: "u2" },
			{ id: "shared", user_id: "u2" },
		],
		pipeline_shares: [{ pipeline_id: "shared", user_id: "u1", role: "editor" }],
		user_avatars: [
			{ id: "av-mine", user_id: "u1" },
			{ id: "av-theirs", user_id: "u2" },
		],
		avatar_shares: [],
	});
	const supabase = fake.client as never;
	await assertAiContentInputsAccess(supabase, { userId: "u1", pipelineId: "mine", avatarIds: ["av-mine"] });
	await assertAiContentInputsAccess(supabase, { userId: "u1", pipelineId: "shared", avatarIds: [] });
	await assert.rejects(
		assertAiContentInputsAccess(supabase, { userId: "u1", pipelineId: "theirs", avatarIds: [] }),
		/Pipeline not found/,
	);
	await assert.rejects(
		assertAiContentInputsAccess(supabase, { userId: "u1", pipelineId: null, avatarIds: ["av-mine", "av-theirs"] }),
		/Avatar not found/,
	);
	const run = readFileSync("lib/ai-content/run.ts", "utf8");
	assert.match(run, /await assertAiContentInputsAccess\(supabase, \{/);
});
