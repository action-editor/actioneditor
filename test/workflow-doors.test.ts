/**
 * Who may touch a HighLevel workflow step's job, and who may send the stamps such a job carries.
 *
 * The job's row belongs to the location's account, so a tab, a computer and an API key of that account ask
 * for it like for any job of theirs. The stamps in its arguments (`__workflowMachine`, `__workflowKey`,
 * `__workflowSave`) say which machine runs it, whose AI key writes for it and where its files go, and they
 * verify for a day on any call of that account. So the job is shown to, given to and written by the machine
 * its stamp names only, as that machine's session says it (lib/auth/workflow-machine-session.ts), and a stamp
 * that comes in from outside counts for nothing.
 *
 * The routes run as they are, over a database held in memory (helpers/route-call.ts).
 */
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, test } from "node:test";
import { BOX_PAGE_COOKIE, signBoxPageNote } from "../lib/auth/box-session";
import { isHouseMachineId, WORKFLOW_HOUSE, WORKFLOW_MACHINE_ARG, workflowMachineArgs, workflowMachineId, workflowPoolId, workflowSaveArgs } from "../lib/fleet/workflow-stamp";
import { SESSION_COOKIE, signSessionCookie } from "../lib/ghl/sso";
import { WORKFLOW_KEY_ARG, workflowKeyArgs } from "../lib/llm/own-keys/job-tools";
import { hasWorkflowStamp, withoutWorkflowStamps } from "../lib/mcp/workflow-args";
import { type Asked, callRoute, type DbRow, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "workflow-doors-test-secret";
process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-doors-action-secret";
process.env.WORKER_TOKEN_SECRET = "workflow-doors-worker-secret";

const BOB = "22222222-2222-4222-8222-222222222222";
const JOB = "11111111-1111-4111-8111-111111111111";
/** The machines this site runs paid steps on, and one of them. */
const POOL = workflowPoolId("clore", "editor", "company", WORKFLOW_HOUSE);
const MACHINE = `${POOL}-ab12`;
/** Its row: it is on. */
const ON: DbRow = { instance_id: MACHINE, provider: "clore", enabled: true, status: "ready" };
/** The three stamps a step puts on its job, as this server signs them. */
const STAMPS = {
	...workflowMachineArgs(POOL, BOB),
	...workflowKeyArgs({ scope: "company", id: "co1", provider: "anthropic" }, BOB),
	...workflowSaveArgs({ target: "highlevel", scope: "location", id: "loc1", location: "loc1" }, BOB),
} as Record<string, unknown>;

type Caller = { userId?: string; headers?: Record<string, string> };
/** Bob's own browser. */
const TAB: Caller = { userId: BOB };
/** A page a machine opened for Bob: its session says it is a box's, and the note beside it names the machine. */
const pageOn = (instanceId: string): Caller => ({
	headers: { cookie: `${SESSION_COOKIE}=${signSessionCookie(BOB, { fromBox: true, lifetimeSeconds: 3600 })}; ${BOX_PAGE_COOKIE}=${signBoxPageNote({ userId: BOB, instanceId })}` },
});

const at = new Date(Date.now() - 5_000).toISOString();
const job = (over: DbRow = {}): DbRow => ({
	id: JOB, user_id: BOB, tool: "template_render_video", status: "pending", args: {}, attempts: 0, instance_id: null, claimed_by: null,
	progress: null, result: null, error: null, created_at: at, updated_at: at, started_at: null, ...over,
});
/** The writes to the job table among what a route asked. */
const jobWrites = (asked: Asked[]) => asked.filter((a) => a.method !== "GET" && a.url.pathname.endsWith("/mcp_jobs"));

// Work a route leaves running after its reply (src/web/http.ts `after`): over before a test looks.
const afterReply: Array<Promise<unknown>> = [];
(globalThis as Record<symbol, unknown>)[Symbol.for("@vercel/request-context")] = { get: () => ({ waitUntil: (work: Promise<unknown>) => afterReply.push(work) }) };

before(async () => {
	assert.ok(isHouseMachineId(MACHINE), "these are this site's own machines");
	// A list also starts the upkeep pass when one is due, which would touch the rows here: have it over with.
	const { runUpkeepSoon } = await import("../lib/fleet/upkeep");
	restDatabase({});
	runUpkeepSoon();
	await new Promise((done) => setTimeout(done, 500));
});

test("a stamp from outside is dropped at any depth of a call's arguments, and nothing else is", () => {
	const call = { op: "update", args: { prompt: "a", ...STAMPS, scenes: [{ text: "one", __workflowSave: 1 }, { text: "two" }] }, __workflowMachine: "typed", __instanceId: "clore-42" };
	assert.deepEqual(withoutWorkflowStamps(call), {
		op: "update",
		args: { prompt: "a", __workerOnly: true, scenes: [{ text: "one" }, { text: "two" }] },
		__instanceId: "clore-42",
	});
	assert.ok(hasWorkflowStamp(call.args) && hasWorkflowStamp({ __workflowSomethingNew: 1 }));

	const plain = { prompt: "a", list: [1, { b: null }], __sessionId: "s" };
	assert.equal(withoutWorkflowStamps(plain), plain, "arguments without one are the same object");
	assert.equal(hasWorkflowStamp(plain), false);
	for (const nothing of [undefined, null, "text", 7]) {
		assert.equal(withoutWorkflowStamps(nothing), nothing);
		assert.equal(hasWorkflowStamp(nothing), false);
	}
	// A key a request may carry by that name stays a plain key of the copy, and gives it no other prototype.
	const odd = withoutWorkflowStamps(JSON.parse('{"__proto__":{"admin":true},"__workflowKey":1}')) as Record<string, unknown>;
	assert.equal(odd.admin, undefined);
	assert.equal(Object.getPrototypeOf(odd), Object.prototype);
});

/** The first `failing` reads of the job do not come back in time. */
function readsFail(failing: number) {
	const database = globalThis.fetch;
	let reads = 0;
	globalThis.fetch = (async (input: string, init?: RequestInit) =>
		(init?.method ?? "GET") === "GET" && new URL(input).pathname.endsWith("/mcp_jobs") && ++reads <= failing
			? Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 })
			: database(input, init)) as typeof fetch;
}

test("a page that says it is on a workflow machine its session does not name is shown nothing and given nothing", async () => {
	const { GET, POST } = await import("../app/api/mcp/jobs/route");
	const rows = () => [job(), job({ id: "22222222-1111-4111-8111-111111111111", args: { templateId: "t", ...STAMPS } })];
	const callers: Array<[string, Caller]> = [
		["the person's own tab", TAB],
		["a page on one of this site's other machines", pageOn("clore-42")],
		["a page on another machine of the same pool", pageOn(`${POOL}-cd34`)],
	];
	for (const [who, caller] of callers) {
		restDatabase({ mcp_jobs: rows() });
		const listed = await callRoute(GET, `/api/mcp/jobs?worker=1&instanceId=${MACHINE}`, caller);
		assert.deepEqual([listed.status, listed.json], [200, { jobs: [] }], who);
		for (const { id } of rows()) {
			const asked = restDatabase({ mcp_jobs: rows() });
			const answer = await callRoute(POST, "/api/mcp/jobs", { ...caller, method: "POST", body: { jobId: id, deviceId: "d1", worker: true, instanceId: MACHINE } });
			assert.deepEqual([answer.status, answer.json], [200, { claimed: false, reason: "workflow-machine" }], who);
			assert.deepEqual(jobWrites(asked), [], who);
		}
	}
	// A tab that says no machine is shown and given its own job. The step's it is not: it never reads the stamps.
	restDatabase({ mcp_jobs: rows() });
	const listed = await callRoute(GET, "/api/mcp/jobs", TAB);
	assert.deepEqual((listed.json.jobs as DbRow[]).map((j) => j.id), [JOB]);
	const claims: unknown[] = [];
	for (const { id } of rows()) {
		restDatabase({ mcp_jobs: rows() });
		const { json } = await callRoute(POST, "/api/mcp/jobs", { ...TAB, method: "POST", body: { jobId: id, deviceId: "d1" } });
		claims.push([json.claimed, json.reason]);
	}
	assert.deepEqual(claims, [[true, undefined], [false, "workflow-machine"]]);
});

test("the claim writes the machine the session names, whatever machine the page says", async () => {
	const { POST } = await import("../app/api/mcp/jobs/route");
	for (const said of [MACHINE, "clore-42", "", undefined]) {
		const tables = { mcp_jobs: [job({ args: { templateId: "t", ...workflowMachineArgs(POOL, BOB) } })], worker_instances: [ON] };
		restDatabase(tables);
		const answer = await callRoute(POST, "/api/mcp/jobs", { ...pageOn(MACHINE), method: "POST", body: { jobId: JOB, deviceId: "d1", worker: true, instanceId: said } });
		assert.equal(answer.json.claimed, true, JSON.stringify(answer.json));
		assert.deepEqual([tables.mcp_jobs[0].status, tables.mcp_jobs[0].instance_id], ["running", MACHINE], `the page says ${said}`);
	}
	// Any other page's machine is written as it says it.
	const tables = { mcp_jobs: [job({ args: { __workerOnly: true } })] };
	restDatabase(tables);
	await callRoute(POST, "/api/mcp/jobs", { ...pageOn("clore-42"), method: "POST", body: { jobId: JOB, deviceId: "d1", worker: true, instanceId: "clore-42" } });
	assert.deepEqual([tables.mcp_jobs[0].status, tables.mcp_jobs[0].instance_id], ["running", "clore-42"]);
});

test("a workflow machine that is turned off, or that this site no longer knows, is shown and given no job", async () => {
	const { GET, POST } = await import("../app/api/mcp/jobs/route");
	for (const [what, machines, takes] of [
		["on", [ON], true],
		["turned off", [{ ...ON, enabled: false }], false],
		["ended", [{ ...ON, status: "terminated" }], false],
		["unknown", [], false],
	] as Array<[string, DbRow[], boolean]>) {
		const tables = { mcp_jobs: [job({ args: { templateId: "t", ...workflowMachineArgs(POOL, BOB) } })], worker_instances: machines };
		restDatabase(tables);
		const listed = await callRoute(GET, `/api/mcp/jobs?worker=1&instanceId=${MACHINE}`, pageOn(MACHINE));
		assert.deepEqual((listed.json.jobs as DbRow[]).map((j) => j.id), takes ? [JOB] : [], what);
		const answer = await callRoute(POST, "/api/mcp/jobs", { ...pageOn(MACHINE), method: "POST", body: { jobId: JOB, deviceId: "d1", worker: true, instanceId: MACHINE } });
		assert.deepEqual([answer.json.claimed, answer.json.reason, tables.mcp_jobs[0].status], takes ? [true, undefined, "running"] : [false, "workflow-machine", "pending"], what);
	}
});

test("a job that cannot be read is not given to a page: who may take it stands in the row", async () => {
	const { POST } = await import("../app/api/mcp/jobs/route");
	const claim = async (failing: number, args: DbRow) => {
		const tables = { mcp_jobs: [job({ args })] };
		restDatabase(tables);
		readsFail(failing);
		const { status, json } = await callRoute(POST, "/api/mcp/jobs", { ...TAB, method: "POST", body: { jobId: JOB, deviceId: "d1" } });
		assert.equal(status, 200, JSON.stringify(json));
		return [json.claimed, json.reason, tables.mcp_jobs[0].status];
	};
	for (const failing of [0, 1]) {
		assert.deepEqual(await claim(failing, { templateId: "t" }), [true, undefined, "running"], `${failing} reads fail`);
		assert.deepEqual(await claim(failing, { templateId: "t", ...STAMPS }), [false, "workflow-machine", "pending"], `${failing} reads fail`);
	}
	for (const args of [{ templateId: "t" }, { templateId: "t", ...STAMPS }]) assert.deepEqual(await claim(2, args), [false, "unread", "pending"]);
});

test("a machine's finished work is written though the job cannot be read once, and asked for again when it cannot be read twice", async () => {
	const { PATCH } = await import("../app/api/worker/jobs/route");
	const { isUnansweredPatch } = await import("../workers/ai-image-video/src/wake-cadence.mjs");
	const send = async (failing: number, body: DbRow, status = "running") => {
		const tables = {
			worker_instances: [{ instance_id: "clore-42", provider: "clore", dedicated_user_id: null, control_token: "its-token" }],
			mcp_jobs: [job({ tool: "editor_generate_image", status, instance_id: status === "running" ? "clore-42" : null })],
		};
		restDatabase(tables);
		readsFail(failing);
		const answer = await callRoute(PATCH, "/api/worker/jobs?instanceId=clore-42", { method: "PATCH", headers: { authorization: "Bearer its-token" }, body: { jobId: JOB, claimed_by: "clore-42", ...body } });
		await Promise.all(afterReply.splice(0));
		return { answer, row: tables.mcp_jobs[0] };
	};
	const finish = { status: "done", result: { width: 1080 } };
	for (const failing of [0, 1]) {
		const { answer, row } = await send(failing, finish);
		assert.deepEqual([answer.status, row.status, (row.result as DbRow).width], [200, "done", 1080], `${failing} reads fail`);
	}
	const { answer, row } = await send(2, finish);
	assert.deepEqual([answer.status, row.status, isUnansweredPatch(answer.json)], [503, "running", true], "the machine sends it again");
	// A start that cannot be placed stays in the queue, and a check-in comes again in a few seconds.
	for (const status of ["pending", "running"]) {
		const start = await send(2, { status: "running" }, status);
		assert.deepEqual([start.answer.status, start.answer.json.skipped, start.row.status], [200, true, status]);
	}
});

test("a job is given back once, and what a machine says about a job that another runs by then changes nothing but finished work", async () => {
	const { PATCH } = await import("../app/api/worker/jobs/route");
	const row = job();
	restDatabase({
		worker_instances: ["42", "43"].map((n) => ({ instance_id: `clore-${n}`, provider: "clore", dedicated_user_id: null, control_token: `token-${n}` })),
		mcp_jobs: [row],
	});
	const write = async (n: string, body: DbRow) => {
		const answer = await callRoute(PATCH, `/api/worker/jobs?instanceId=clore-${n}`, { method: "PATCH", headers: { authorization: `Bearer token-${n}` }, body: { jobId: JOB, instance_id: `clore-${n}`, ...body } });
		await Promise.all(afterReply.splice(0));
		return [answer.status, answer.json.skipped === true, row.status, row.instance_id];
	};
	for (const [tool, giveBack] of [
		["clip_generate_ideas", { release: true, visionJobId: "v1" }],
		["director_ask", { questionYield: true, completions: [{ key: "a", text: "one" }] }],
	] as const) {
		Object.assign(row, job({ tool, status: "running", instance_id: "clore-42", claimed_by: "clore-42" }));
		assert.deepEqual(await write("42", giveBack), [200, false, "pending", null], tool);
		// The answer was lost, so it comes again: while the job waits, and while another machine runs it.
		assert.deepEqual(await write("42", giveBack), [200, true, "pending", null], tool);
		assert.deepEqual(await write("43", { status: "running", claimed_by: "clore-43" }), [200, false, "running", "clore-43"], tool);
		const held = structuredClone(row);
		assert.deepEqual(await write("42", giveBack), [200, true, "running", "clore-43"], tool);
		assert.deepEqual(await write("42", { status: "error", error: "out of memory" }), [200, true, "running", "clore-43"], tool);
		assert.deepEqual(row, held, tool);
		assert.deepEqual((await write("42", { status: "done", result: { ideas: 3 } })).slice(0, 3), [200, false, "done"], tool);
		for (const status of ["done", "error", "paused"]) {
			Object.assign(row, { status, instance_id: "clore-42", claimed_by: "clore-42" });
			assert.deepEqual(await write("42", giveBack), [200, true, status, "clore-42"], tool);
		}
		// Another machine takes it between the look at the job and the write.
		Object.assign(row, job({ tool, status: "running", instance_id: "clore-42", claimed_by: "clore-42" }));
		const rest = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "PATCH" && String(input).includes("/mcp_jobs?")) Object.assign(row, { instance_id: "clore-43", claimed_by: "clore-43" });
			return rest(input, init);
		}) as typeof fetch;
		assert.deepEqual((await write("42", giveBack)).slice(2), ["running", "clore-43"], tool);
		globalThis.fetch = rest;
	}
});

test("a workflow step's job is written by the machine that holds it, and by nobody else", async () => {
	const { PATCH } = await import("../app/api/mcp/jobs/route");
	const write = async (row: DbRow, caller: Caller, body: DbRow) => {
		const tables = { mcp_jobs: [structuredClone(row)] };
		restDatabase(tables);
		const answer = await callRoute(PATCH, "/api/mcp/jobs", { ...caller, method: "PATCH", body: { jobId: JOB, ...body } });
		await Promise.all(afterReply.splice(0));
		assert.equal(answer.status, 200, JSON.stringify(answer.json));
		return { reply: answer.json, row: tables.mcp_jobs[0] };
	};
	const running = { status: "running", started_at: at };
	const held = job({ ...running, instance_id: MACHINE, args: { templateId: "t", ...STAMPS } });
	const rows: Array<[string, DbRow]> = [
		["held by the machine", held],
		["waiting for it", { ...held, status: "pending", instance_id: null }],
		["with the key's stamp alone", { ...held, args: { [WORKFLOW_KEY_ARG]: STAMPS[WORKFLOW_KEY_ARG] } }],
		["with a stamp that does not verify", { ...held, args: { [WORKFLOW_MACHINE_ARG]: "typed" } }],
	];
	const callers: Array<[string, Caller]> = [
		["the person's own tab", TAB],
		["a page on one of this site's other machines", pageOn("clore-42")],
		["a page on another machine of the same pool", pageOn(`${POOL}-cd34`)],
	];
	const bodies: DbRow[] = [
		{ progress: { progress: 99 } },
		{ status: "running" },
		{ status: "done", result: { url: "https://files.test/x.mp4" } },
		{ result: { url: "https://files.test/x.mp4" } },
		{ status: "error", error: "stopped" },
		{ error: "stopped" },
	];
	for (const [what, row] of rows) {
		for (const [who, caller] of callers) {
			for (const body of bodies) {
				const after = await write(row, caller, body);
				const name = `${who}, a job ${what}, ${JSON.stringify(body)}`;
				assert.deepEqual(after.reply, { ok: true, written: false, status: row.status, cancelled: false }, name);
				assert.deepEqual(after.row, row, name);
			}
		}
	}

	const going = await write(held, pageOn(MACHINE), { progress: { progress: 40 } });
	assert.deepEqual([going.reply, going.row.progress], [{ ok: true }, { progress: 40 }]);
	const failed = await write(held, pageOn(MACHINE), { status: "error", error: "no template" });
	assert.deepEqual([failed.row.status, failed.row.error], ["error", "no template"]);

	// The account's other jobs are written as before. One with a save stamp alone is among them: the
	// person's tab downloads the file a step asked for (lib/mcp/source-pull-local.ts).
	const { [WORKFLOW_MACHINE_ARG]: _m, [WORKFLOW_KEY_ARG]: _k, __workerOnly: _w, ...save } = STAMPS;
	const own: Array<[Caller, DbRow]> = [
		[TAB, job(running)],
		[pageOn("clore-42"), job({ ...running, instance_id: "clore-42" })],
		[TAB, job({ ...running, tool: "source_pull_url", args: { url: "https://files.test/a.mp4", __tabOnly: true, ...save } })],
	];
	assert.ok(own[2][1].args && hasWorkflowStamp(own[2][1].args));
	for (const [caller, row] of own) {
		assert.deepEqual((await write(row, caller, { progress: { progress: 40 } })).row.progress, { progress: 40 }, String(row.tool));
		assert.equal((await write(row, caller, { status: "error", error: "no" })).row.status, "error", String(row.tool));
	}
});

test("a page's finish is written though the row cannot be read, unless the job is a workflow step's", async () => {
	const { PATCH } = await import("../app/api/mcp/jobs/route");
	let writes = 0;
	/** One finish the page sends. The first `failing` reads of the row do not come back in time. */
	const finish = async (failing: number, row: DbRow, caller: Caller) => {
		const tables = { mcp_jobs: [structuredClone(row)] };
		restDatabase(tables);
		const database = globalThis.fetch;
		let reads = 0;
		writes = 0;
		globalThis.fetch = (async (input: string, init?: RequestInit) => {
			const url = new URL(input);
			if (url.pathname.endsWith("/mcp_jobs")) {
				if (init?.method === "PATCH") writes += 1;
				if (init?.method === "GET" && ++reads <= failing) return Response.json({ code: "57014", message: "canceling statement due to statement timeout" }, { status: 500 });
				// The write's own conditions on the arguments, which restDatabase does not read: it finds no row then.
				const refused = [...url.searchParams].some(([path, is]) => path.startsWith("args->>") && is === "is.null" && (row.args as DbRow)[path.slice("args->>".length)] !== undefined);
				if (refused) url.searchParams.set("id", "eq.none");
			}
			return database(url, init);
		}) as typeof fetch;
		const { status, json } = await callRoute(PATCH, "/api/mcp/jobs", { ...caller, method: "PATCH", body: { jobId: JOB, status: "done", result: { url: "https://files.test/x.mp4" } } });
		await Promise.all(afterReply.splice(0));
		return [status, tables.mcp_jobs[0].status, tables.mcp_jobs[0].result, json.written ?? null];
	};
	const kept = [200, "done", { url: "https://files.test/x.mp4" }, null];
	/** Not theirs to write, or nobody could say so yet: the page sends a finish again after a 503. */
	const notKept = (failing: number) => (failing < 2 ? [200, "running", null, false] : [503, "running", null, null]);
	const running = job({ status: "running", started_at: at });
	const { [WORKFLOW_MACHINE_ARG]: machineStamp, [WORKFLOW_KEY_ARG]: keyStamp, __workerOnly: _w, ...save } = STAMPS;
	const step = { ...running, instance_id: MACHINE, args: { templateId: "t", ...workflowMachineArgs(POOL, BOB) } };
	for (const failing of [0, 1, 2]) {
		const when = `${failing} reads fail`;
		assert.deepEqual(await finish(failing, running, TAB), kept, when);
		assert.deepEqual(await finish(failing, { ...running, instance_id: "clore-42" }, pageOn("clore-42")), kept, when);
		assert.deepEqual(await finish(failing, { ...running, tool: "source_pull_url", args: { url: "https://files.test/a.mp4", __tabOnly: true, ...save } }, TAB), kept, `${when}: a file the person's tab downloads for a step`);
		for (const args of [STAMPS, { [WORKFLOW_MACHINE_ARG]: machineStamp }, { [WORKFLOW_KEY_ARG]: keyStamp }]) {
			for (const caller of [TAB, pageOn("clore-42")]) assert.deepEqual(await finish(failing, { ...step, args }, caller), notKept(failing), `${when}: ${Object.keys(args)}`);
		}
	}
	// The machine that holds the step's job: written once the row says so, not on its word alone.
	assert.deepEqual(await finish(1, step, pageOn(MACHINE)), kept);
	assert.deepEqual(await finish(2, step, pageOn(MACHINE)), notKept(2));
	// Sent again after it landed: it is told so, and nothing is done a second time.
	const over = { ...running, status: "done", result: { url: "https://files.test/first.mp4" } };
	assert.deepEqual([...(await finish(0, over, TAB)), writes], [200, "done", over.result, false, 0]);
});

test("a pipeline's run that ends is followed by the text and the check of its videos, a workflow step's by no job of its own", async () => {
	const { PATCH: fromPage } = await import("../app/api/mcp/jobs/route");
	const { PATCH: fromMachine } = await import("../app/api/worker/jobs/route");
	const videoUrl = "https://files.test/1.mp4";
	/** The tools of the jobs there are besides the run, once its page or its machine's program has said that it is done. */
	const after = async (who: "page" | "machine", on: string, args: DbRow) => {
		const tables: Record<string, DbRow[]> = {
			mcp_jobs: [job({ tool: "generate_run", status: "running", instance_id: on, claimed_by: on, started_at: at, args: { pipelineId: "p1", mode: "all", ...args } })],
			pipeline_configs: [{ id: "p1", user_id: BOB, generation_settings: {} }],
			pipeline_queue: [{ id: "q1", user_id: BOB, pipeline_id: "p1", status: "reviewing", trimmed_video_url: videoUrl }],
			worker_instances: [{ ...ON, instance_id: on, dedicated_user_id: null, control_token: "its-token" }],
		};
		restDatabase(tables);
		const body = { jobId: JOB, status: "done", result: { videos: [{ title: "Row 1", queueItemId: "q1", videoUrl }], errors: [] } };
		const answer =
			who === "page"
				? await callRoute(fromPage, "/api/mcp/jobs", { ...pageOn(on), method: "PATCH", body })
				: await callRoute(fromMachine, `/api/worker/jobs?instanceId=${on}`, { method: "PATCH", headers: { authorization: "Bearer its-token" }, body: { ...body, instance_id: on, claimed_by: on } });
		await Promise.all(afterReply.splice(0));
		assert.deepEqual([answer.status, tables.mcp_jobs[0].status], [200, "done"], `${who} ${JSON.stringify(answer.json)}`);
		return tables.mcp_jobs.slice(1).map((made) => made.tool);
	};
	for (const who of ["page", "machine"] as const) {
		assert.deepEqual(await after(who, "clore-42", {}), ["generate_social_meta", "queue_qc_render"], who);
		assert.deepEqual(await after(who, MACHINE, STAMPS), [], who);
	}
});

test("the owner can still cancel a workflow step's job, and its machine hears it", async () => {
	const { DELETE } = await import("../app/api/mcp/jobs/[jobId]/route");
	const { PATCH } = await import("../app/api/mcp/jobs/route");
	const tables = { mcp_jobs: [job({ status: "running", instance_id: MACHINE, args: { templateId: "t", ...STAMPS } })] };
	restDatabase(tables);
	const answer = await callRoute(DELETE, `/api/mcp/jobs/${JOB}`, { ...TAB, method: "DELETE", params: { jobId: JOB } });
	assert.deepEqual([answer.status, answer.json.jobIds], [200, [JOB]]);
	assert.equal(tables.mcp_jobs[0].status, "error");
	const beat = await callRoute(PATCH, "/api/mcp/jobs", { ...pageOn(MACHINE), method: "PATCH", body: { jobId: JOB, progress: { progress: 50 } } });
	assert.deepEqual(beat.json, { ok: true, written: false, status: "error", cancelled: true });
});

test("the jobs a machine adds under a job carry that job's stamps, whatever stamps the machine sends", async () => {
	const { PATCH } = await import("../app/api/worker/jobs/route");
	const other = workflowMachineArgs(workflowPoolId("clore", "media", "company", "co2"), BOB) as Record<string, unknown>;
	const add = async (instanceId: string, args: DbRow, sent: DbRow) => {
		const asked = restDatabase({
			worker_instances: [{ instance_id: instanceId, provider: "clore", dedicated_user_id: null, control_token: "its-token" }],
			mcp_jobs: [job({ tool: "talking_scene", status: "running", instance_id: instanceId, args })],
		});
		const answer = await callRoute(PATCH, `/api/worker/jobs?instanceId=${instanceId}`, {
			method: "PATCH",
			headers: { authorization: "Bearer its-token" },
			body: { jobId: JOB, status: "running", claimed_by: instanceId, spawn: [{ __line: { index: 1 }, ...sent }] },
		});
		assert.equal(answer.status, 200, JSON.stringify(answer.json));
		return (asked.find((a) => a.method === "POST" && a.url.pathname.endsWith("/mcp_jobs"))?.body as unknown as DbRow[] | undefined)?.map((r) => r.args);
	};
	const added = { __line: { index: 1 }, __parentJobId: JOB, __comfyJob: true, __workerOnly: true };
	assert.deepEqual(await add(MACHINE, STAMPS, {}), [{ ...added, ...STAMPS }], "left out");
	assert.deepEqual(await add(MACHINE, STAMPS, other), [{ ...added, ...STAMPS }], "another machine's");
	assert.deepEqual(await add("clore-42", {}, STAMPS), [added], "on a job that has none");
});

test("a transcription handed to a tab takes no stamp, and a workflow step's is not handed over", async () => {
	const { POST } = await import("../app/api/transcribe-handoff/route");
	const send = (body: DbRow) => callRoute(POST, "/api/transcribe-handoff", { ...TAB, method: "POST", body });
	const file = { url: "https://files.test/a.mp4", fileId: "file-1", provider: "Link" };

	const started: Record<string, DbRow[]> = {};
	restDatabase(started);
	const start = await send({ action: "start", tool: "source_transcribe", args: { ...file, ...STAMPS } });
	assert.equal(start.status, 200, JSON.stringify(start.json));
	assert.deepEqual(started.mcp_jobs.map((r) => r.args), [{ ...file, __workerOnly: true }]);

	const actions: DbRow[] = [{ action: "release" }, { action: "release", afterFailure: true, useTrial: true }, { action: "drop" }, { action: "finish" }, { action: "progress", chunksDone: 1, chunksTotal: 2 }];
	const row = job({ tool: "source_transcribe", status: "running", args: { ...file, ...STAMPS } });
	for (const body of actions) {
		const tables = { mcp_jobs: [structuredClone(row)] };
		const asked = restDatabase(tables);
		const answer = await send({ ...body, jobId: JOB });
		assert.equal(answer.status, 403, String(body.action));
		assert.match(String(answer.json.error), /HighLevel workflow step's.*Nothing was changed/);
		assert.deepEqual([tables.mcp_jobs[0], jobWrites(asked)], [row, []], String(body.action));
	}

	// The tab's own transcription is reported and finished as before.
	const tables = { mcp_jobs: [{ ...structuredClone(row), args: { ...file } }] as DbRow[] };
	restDatabase(tables);
	assert.equal((await send({ action: "progress", jobId: JOB, chunksDone: 1, chunksTotal: 2 })).status, 200);
	assert.equal((tables.mcp_jobs[0].progress as DbRow).chunksDone, 1);
	assert.equal((await send({ action: "finish", jobId: JOB })).status, 200);
	assert.equal(tables.mcp_jobs[0].status, "done");

	// A page on such a machine hands nothing on, its own or anybody's: what it hears belongs to the step it is on.
	for (const body of [{ action: "start", tool: "source_transcribe", args: file }, { action: "release", jobId: JOB, afterFailure: true }]) {
		const there = { mcp_jobs: [{ ...structuredClone(row), args: { ...file } }] as DbRow[] };
		const asked = restDatabase(there);
		const answer = await callRoute(POST, "/api/transcribe-handoff", { ...pageOn(MACHINE), method: "POST", body });
		assert.deepEqual([answer.status, jobWrites(asked), there.mcp_jobs.length], [403, [], 1], body.action);
		assert.match(String(answer.json.error), /^This machine runs HighLevel workflow steps only/);
	}
	const own = { mcp_jobs: [] as DbRow[] };
	restDatabase(own);
	assert.equal((await callRoute(POST, "/api/transcribe-handoff", { ...pageOn(`hfspace-${BOB}`), method: "POST", body: { action: "start", tool: "source_transcribe", args: file } })).status, 200);
	assert.equal(own.mcp_jobs.length, 1, "a page on the person's own machine does as before");
});

test("a transcription finished in a tab is written down though its row could not be read, and no workflow's job with it", async () => {
	const { POST } = await import("../app/api/transcribe-handoff/route");
	const send = (body: DbRow) => callRoute(POST, "/api/transcribe-handoff", { ...TAB, method: "POST", body: { jobId: JOB, ...body } });
	const running = () => ({ mcp_jobs: [job({ tool: "source_transcribe", status: "running", args: { url: "https://files.test/a.mp4" } })] as DbRow[] });
	/** The first reads of the row answer with an error. */
	const unread = (tables: Record<string, DbRow[]>, times: number) => {
		const asked = restDatabase(tables);
		const answer = globalThis.fetch;
		let left = times;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if ((init?.method ?? "GET") === "GET" && left-- > 0) return new Response(JSON.stringify({ message: "canceling statement due to statement timeout" }), { status: 500 });
			return answer(input as RequestInfo, init);
		}) as typeof fetch;
		return asked;
	};
	for (const times of [1, 2]) {
		const tables = running();
		const asked = unread(tables, times);
		assert.equal((await send({ action: "finish" })).status, 200, String(times));
		assert.equal(tables.mcp_jobs[0].status, "done");
		const write = asked.find((a) => a.method === "PATCH");
		const kept = [WORKFLOW_MACHINE_ARG, "__workflowKey"].map((arg) => write?.url.searchParams.get(`args->>${arg}`) ?? null);
		assert.deepEqual(kept, times === 2 ? ["is.null", "is.null"] : [null, null]);
	}
	// Every other report comes again, so it changes nothing meanwhile.
	const tables = running();
	unread(tables, 2);
	assert.equal((await send({ action: "progress", chunksDone: 1, chunksTotal: 2 })).status, 500);
	assert.deepEqual(tables, running());
});

test("the two routes that run a tool drop a stamp that is sent with it; a workflow step's own call keeps it", async () => {
	const { invokeToolForUser } = await import("../lib/mcp/invoke-core");
	const { POST: invoke } = await import("../app/api/mcp/invoke/route");
	const { POST: mcp } = await import("../app/api/mcp/route");
	const { createHash } = await import("node:crypto");
	const picture = { prompt: "a red cube on a table", ...workflowMachineArgs(workflowPoolId("clore", "media", "company", "co1"), BOB) };
	const world = (): Record<string, DbRow[]> => ({
		mcp_jobs: [],
		api_keys: [{ id: "key1", user_id: BOB, key_hash: createHash("sha256").update("ec_doors").digest("hex"), revoked_at: null }],
		scheduled_tool_calls: [{ id: "later-1", user_id: BOB, tool: "editor_generate_image", args: { prompt: "a red cube on a table" }, status: "scheduled", scheduled_for: new Date(Date.now() + 3_600_000).toISOString(), job_id: null, error: null, result: null }],
	});

	// The step's own call, made in this process: the job waits for the machines the stamp names.
	const stepped = world();
	restDatabase(stepped);
	const out = await invokeToolForUser(BOB, { tool: "editor_generate_image", args: { ...picture } }, { handoff: true, claimTimeoutMs: 0 });
	assert.equal(out.status, 200, JSON.stringify(out.body));
	assert.deepEqual(stepped.mcp_jobs.map((r) => (r.args as DbRow)[WORKFLOW_MACHINE_ARG]), [(picture as DbRow)[WORKFLOW_MACHINE_ARG]]);

	// The same call from outside is the person's own, and nothing of theirs is there to make a picture.
	const { __workflowMachine: stamp } = picture as DbRow;
	const calls: Array<[string, DbRow]> = [
		["editor_generate_image", picture],
		["scheduled_call", { op: "run_now", scheduledId: "later-1", __workflowMachine: stamp }],
	];
	for (const [tool, args] of calls) {
		const direct = world();
		restDatabase(direct);
		const answer = await callRoute(invoke, "/api/mcp/invoke", { ...TAB, method: "POST", body: { tool, args } });
		assert.notEqual(answer.status, 404, JSON.stringify(answer.json));
		assert.deepEqual(direct.mcp_jobs, [], `${tool} by the app's own route`);

		const keyed = world();
		restDatabase(keyed);
		const reply = await callRoute(mcp, "/api/mcp", {
			method: "POST",
			headers: { authorization: "Bearer ec_doors" },
			body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } },
		});
		assert.ok(reply.json.result, JSON.stringify(reply.json));
		assert.deepEqual(keyed.mcp_jobs, [], `${tool} by an AI app's`);
	}
	// Whatever tool is called: the stamps are gone before the tool is looked up.
	const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
	assert.match(read("app/api/mcp/invoke/route.ts"), /invokeToolForUser\(userId, \{ \.\.\.body, args: withoutWorkflowStamps\(body\?\.args\) \}\)/);
	assert.match(read("app/api/mcp/route.ts"), /const rawArgs = withoutWorkflowStamps\(\s*\(msg\.params\?\.arguments as Record<string, unknown>\) \?\? \{\},\s*\);/);
});

test("the Hugging Face studio answers a workflow step only on the machine its stamp names, and never as a paid step", async () => {
	const { POST } = await import("../app/api/compute/huggingface/studio/route");
	const agency = workflowMachineId("company", "co1");
	const ask = async (machine: string, caller: Caller) => {
		restDatabase({});
		const { status, json } = await callRoute(POST, "/api/compute/huggingface/studio", {
			...caller,
			method: "POST",
			body: { op: "inputs", types: ["image/png"], workflow: workflowMachineArgs(machine, BOB)?.[WORKFLOW_MACHINE_ARG] },
		});
		return `${status} ${json.error}`;
	};
	const unconfirmed = "403 This HighLevel workflow step could not be confirmed. Run the step again.";
	assert.equal(await ask(agency, TAB), unconfirmed, "the person's own browser");
	assert.equal(await ask(agency, pageOn("clore-42")), unconfirmed, "one of this site's other machines");
	assert.equal(await ask(agency, pageOn(workflowMachineId("company", "co2"))), unconfirmed, "another agency's machine");
	// The machine itself is let through to its agency's sign-in, which this database does not have.
	assert.match(await ask(agency, pageOn(agency)), /^409 Hugging Face is no longer connected/);
	assert.match(await ask(workflowPoolId("clore", "media", "location", "loc1"), pageOn(`${workflowPoolId("clore", "media", "location", "loc1")}-ab12`)), /^409 /, "a machine of the pool a stamp names");

	const house = workflowMachineId("company", WORKFLOW_HOUSE);
	assert.match(await ask(house, pageOn(house)), /^403 AI images and video cannot run as a paid step\..*Nothing was run\.$/);
	assert.match(await ask(POOL, pageOn(MACHINE)), /^403 AI images and video cannot run as a paid step/);
});
