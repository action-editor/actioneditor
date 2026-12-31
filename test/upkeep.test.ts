/**
 * The upkeep pass (lib/fleet/upkeep.ts): it charges for the paid workflow runs that finished and sends the
 * contacts that waited for them on, a pass the host cut off holds the next one back for a minute only, and a
 * workflow step's or an AI app's call starts one.
 *
 * The route and the pass run as they are, over tables in memory. HighLevel is played: no network.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { POST } from "../integrations/highlevel-workflows/routes/actions";
import { runUpkeep, runUpkeepSoon, upkeepDue } from "../lib/fleet/upkeep";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { fakeRest } from "./helpers/fake-rest";
import { type FakeTables, fakeTables } from "./helpers/fake-tables";
import { paidRun } from "./helpers/paid-runs-db";
import { callRoute, TEST_SUPABASE_URL } from "./helpers/route-call";

const SECRET = "workflow-secret-for-tests";
Object.assign(process.env, {
	PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL,
	SUPABASE_SERVICE_ROLE_KEY: "service-key-for-tests",
	GHL_SHARED_SECRET: "shared-secret-for-tests",
	GHL_WORKFLOW_ACTION_SECRET: SECRET,
	GHL_CLIENT_ID: "app123-client",
});

/** The database and HighLevel, and what each was asked. */
function play(db: FakeTables) {
	const highLevel: Array<{ path: string; body: Record<string, unknown> }> = [];
	const tables: string[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.origin === TEST_SUPABASE_URL) {
			tables.push(url.pathname.replace("/rest/v1/", ""));
			return fakeRest(db, request);
		}
		assert.equal(url.hostname, "services.leadconnectorhq.com", `unexpected request to ${url.host}`);
		highLevel.push({ path: url.pathname, body: JSON.parse(await request.text()) });
		return Response.json({ success: true, chargeId: "ch1" }, { status: 201 });
	}) as typeof fetch;
	return { highLevel, tables };
}

test("a pass charges for a paid run that finished, and sends the contact that waited for it on", async () => {
	const id = "11111111-1111-4111-8111-111111111111";
	const now = new Date().toISOString();
	const later = new Date(Date.now() + 3_600_000).toISOString();
	const db = fakeTables({
		ghl_connections: [{ id: "conn1", user_id: "u1", company_id: "co1", user_type: "Company", access_token: "agency-token" }],
		ghl_connection_users: [{ connection_id: "conn1", user_id: "u1" }],
		ghl_locations: [{ id: "row1", location_id: "loc1", connection_id: "conn1", user_id: "u1", is_active: true, access_token: "tok", refresh_token: "rt", token_expires_at: later, token_refreshing_until: null, updated_at: now }],
		mcp_jobs: [{ id: "j1", user_id: "u1", tool: "template_render_video", status: "done", args: {}, attempts: 0, result: { url: "https://files.test/a.mp4" }, created_at: now, updated_at: now, started_at: now }],
		ghl_workflow_runs: [{ id: "run1", kind: "action", key: "render_template", status: "paused", location_id: "loc1", job_id: "j1", attempts: 0, extras: { locationId: "loc1" }, result: { charge: id }, created_at: now, updated_at: now }],
		paid_runs: [paidRun({ id, company_id: "co1", location_id: "loc1", action: "render_template", job_id: "j1", unit_micros: 100_000, meter_id: "meter-1234567" })],
	});
	setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
	const { highLevel } = play(db);
	await runUpkeep();
	const charges = highLevel.filter((call) => call.path.endsWith("/billing/charges"));
	assert.deepEqual(charges.map(({ body }) => [body.eventId, body.locationId, body.price, body.units]), [[id, "loc1", 0.1, 1]]);
	assert.deepEqual([db.tables.paid_runs[0].status, db.tables.paid_runs[0].charge_id], ["charged", "ch1"]);
	assert.equal(highLevel.length, 2, "the charge, and the contact");
	assert.equal(db.tables.ghl_workflow_runs[0].status, "done");
});

test("a step answered at once: the server that answered sends its contact on a moment after its reply, or the next pass does", async (t) => {
	const linked = (runs: Array<Record<string, unknown>> = []) =>
		fakeTables({
			ghl_connections: [{ id: "conn1", user_id: "u1", company_id: "co1", user_type: "Company", access_token: "agency-token" }],
			ghl_connection_users: [{ connection_id: "conn1", user_id: "u1" }],
			ghl_locations: [{ id: "row1", location_id: "loc1", connection_id: "conn1", user_id: "u1", is_active: true, access_token: "tok", refresh_token: "rt", token_expires_at: "2999-01-01T00:00:00Z", token_refreshing_until: null, updated_at: new Date().toISOString() }],
			ghl_workflow_runs: runs,
		});
	setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
	const extras = { locationId: "loc1", workflowId: "wf1", contactId: "c1", stepId: "s1" };
	const data = { templateId: "t1", branches: [{ id: "uuid-limit", name: "Limit reached" }] };
	const db = linked();
	const { highLevel } = play(db);
	// What the server goes on with after its reply (src/server.ts).
	const afterReply: Array<Promise<unknown>> = [];
	const scope = Symbol.for("@vercel/request-context");
	const globals = globalThis as Record<symbol, unknown>;
	globals[scope] = { get: () => ({ waitUntil: (work: Promise<unknown>) => void afterReply.push(work) }) };
	t.after(() => void delete globals[scope]);
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
	let says: string | null = null;
	const answering = async (request: Parameters<typeof POST>[0]) => {
		const res = await POST(request);
		says = res.headers.get("x-ae-sends-on");
		return res;
	};
	const { json } = await callRoute(answering, "/api/highlevel-workflows/actions?action=render_template", { method: "POST", headers: { "x-ae-workflow-secret": SECRET }, body: { data, extras } });
	assert.deepEqual([json.branchId, db.tables.ghl_workflow_runs.map((r) => r.status), highLevel.length], ["uuid-limit", ["limit"], 0]);
	assert.equal(says, "1", "a site that passed the call to this one does not do it too");
	for (let ms = 0; ms < 5_200; ms += 100) {
		t.mock.timers.tick(100);
		await new Promise((done) => setImmediate(done));
	}
	await Promise.all(afterReply);
	assert.deepEqual(highLevel.map(({ body }) => [body.success, body.extras, (body.executionResponse as { reason: string }).reason]), [[true, { ...extras, branchId: "uuid-limit" }, json.reason]]);
	assert.equal(db.tables.ghl_workflow_runs[0].resume_at, null);
	t.mock.timers.reset();

	// That server stopped before: its row is still there.
	const left = linked([{ id: "run1", kind: "action", key: "render_template", status: "limit", error: "No.", location_id: "loc1", job_id: null, attempts: 0, extras, result: { data, fields: {} }, resume_at: new Date(Date.now() - 1_000).toISOString() }]);
	const next = play(left);
	await runUpkeep();
	assert.deepEqual([next.highLevel.length, left.tables.ghl_workflow_runs[0].resume_at], [1, null]);
});

test("a pass the host cut off holds the next one back for a minute, and not for good", async () => {
	let asked = 0;
	globalThis.fetch = (() => {
		asked += 1;
		return new Promise(() => {});
	}) as never;
	const start = 1_000_000;
	/** Whether a call at this moment starts a pass. */
	const starts = async (at: number) => {
		const before = asked;
		runUpkeepSoon(at);
		await new Promise((done) => setTimeout(done, 20));
		return asked > before;
	};
	assert.deepEqual([await starts(start), await starts(start + 15_000), await starts(start + 59_000), await starts(start + 61_000), await starts(start + 77_000)], [true, false, false, true, false]);
	// The server's clock was a day ahead and is put right: the pass that was cut off is not waited for until tomorrow.
	assert.deepEqual([await starts(start - 86_400_000), await starts(start - 86_390_000)], [true, false]);
	// The same after a pass that ended.
	assert.deepEqual([upkeepDue(1_000, 86_400_000, false), upkeepDue(1_000, 1_000, false)], [true, false]);
});

test("a workflow step's call starts a pass, also on a site with nobody else on it; a call that is not HighLevel's does not", async () => {
	const { tables } = play(fakeTables({}));
	const call = async (secret: string) => {
		tables.length = 0;
		const { status } = await callRoute(POST, "/api/highlevel-workflows/actions?action=nothing_of_ours", { method: "POST", headers: { "x-ae-workflow-secret": secret }, body: {} });
		await new Promise((done) => setTimeout(done, 100));
		return { status, upkeep: tables.includes("mcp_jobs") };
	};
	assert.deepEqual(await call("a guess"), { status: 401, upkeep: false });
	assert.deepEqual(await call(SECRET), { status: 404, upkeep: true });
});

test("an AI app's call starts a pass, as a tab's does; a call that nobody is signed in for does not", async (t) => {
	const { POST: mcp } = await import("../app/api/mcp/route");
	const { tables } = play(fakeTables({ api_keys: [{ id: "key1", user_id: "u1", key_hash: createHash("sha256").update("ec_upkeep").digest("hex"), revoked_at: null }] }));
	// The pass of the test before was a moment ago.
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
	const call = async (key: string) => {
		tables.length = 0;
		const { status } = await callRoute(mcp, "/api/mcp", { method: "POST", headers: { authorization: `Bearer ${key}` }, body: { jsonrpc: "2.0", id: 1, method: "ping" } });
		await new Promise((done) => setTimeout(done, 100));
		return { status, upkeep: tables.includes("mcp_jobs") };
	};
	assert.deepEqual([await call("ec_a-guess"), await call("ec_upkeep")], [{ status: 200, upkeep: false }, { status: 200, upkeep: true }]);
});
