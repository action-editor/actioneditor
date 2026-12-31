/**
 * Leases in PATCH /api/worker/jobs (lib/mcp/job-leases.ts,
 * job-routing redesign T14, routing design §3.4): the lease flag, the lease
 * columns a holder write adds, renew and finish against a fake rpc() that
 * applies the SQL's owner + epoch rule, and the route's wiring. The RPCs themselves are checked against PostgreSQL
 * in the claim migration's PGlite run; their text by claim-rpc-migration.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	finishFollowUpColumns,
	finishHolderState,
	finishJobLease,
	finishStateReply,
	holderState,
	isHolderState,
	type JobRpc,
	jobLeasesEnabled,
	LEASE_ROW_COLUMNS,
	leaseBump,
	leaseDurationMs,
	leasedFinishEpoch,
	leaseMsFor,
	leaseStillHeld,
	leaseWriteColumns,
	parseLeaseEpoch,
	parseRelease,
	parseRenew,
	releaseJobLease,
	releaseReply,
	renewJobLease,
	renewReply,
	withLeaseColumns,
	withRowExtras,
} from "../lib/mcp/job-leases";
import { LANE_LEASE_MS, TRANSCRIBE_LEASE_MS } from "../lib/mcp/job-lanes";
import { MCP_JOB_CANCELLED } from "../lib/mcp/job-cancelled";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const ROUTE = "app/api/worker/jobs/route.ts";
const NOW = Date.parse("2026-11-08T17:00:00.000Z");
const ROW_COLUMNS = "user_id, tool, args, progress, started_at, status, instance_id, claimed_by, error";

// ─── Flags ──────────────────────────────────────────────────────────────────

test("the lease flag is off unless set to 1 or true", () => {
	for (const value of [undefined, "", "0", "false", "no", "yes", "2", "on"]) {
		assert.equal(jobLeasesEnabled({ JOB_LEASES: value }), false, String(value));
	}
	for (const value of ["1", "true", " TRUE ", " 1"]) {
		assert.equal(jobLeasesEnabled({ JOB_LEASES: value }), true, value);
	}
	assert.equal(jobLeasesEnabled({}), false);
});

test("with the flags off the route reads and writes exactly what it did", () => {
	assert.equal(withLeaseColumns(ROW_COLUMNS, false), ROW_COLUMNS);
	assert.equal(withLeaseColumns(ROW_COLUMNS, true), `${ROW_COLUMNS}, ${LEASE_ROW_COLUMNS}`);
	const update = { updated_at: "x", status: "running" };
	// The same object, not a copy: the write sends `update` itself.
	assert.equal(withRowExtras(update, {}), update);
	assert.deepEqual(withRowExtras(update, { lease_until: "y" }), { ...update, lease_until: "y" });
	assert.deepEqual(update, { updated_at: "x", status: "running" }, "extras never change update");
	assert.equal(leasedFinishEpoch({ status: "done", leaseEpoch: 3 }, false, "box-a"), null);
});

// ─── Lease columns ──────────────────────────────────────────────────────────

test("a lease is the lane's: the lane column first, else the tool's lane, else the editor lane", () => {
	assert.equal(leaseMsFor({ lane: "transcribe", tool: "editor_generate_image" }), TRANSCRIBE_LEASE_MS);
	assert.equal(leaseMsFor({ lane: "comfy", tool: "source_transcribe" }), LANE_LEASE_MS);
	assert.equal(leaseMsFor({ tool: "source_transcribe" }), TRANSCRIBE_LEASE_MS);
	assert.equal(leaseMsFor({ lane: "not-a-lane", tool: "project_transcribe" }), TRANSCRIBE_LEASE_MS);
	assert.equal(leaseMsFor({ tool: "some_new_tool" }), LANE_LEASE_MS);
	assert.equal(leaseMsFor(null), LANE_LEASE_MS);
	assert.equal(leaseBump({ tool: "source_transcribe" }, NOW), new Date(NOW + 180_000).toISOString());
	assert.equal(leaseBump({ lane: "vision_index" }, NOW), new Date(NOW + 120_000).toISOString());
});

test("only the holder's running write bumps the lease, and only that column", () => {
	const row = { status: "running", tool: "source_transcribe", instance_id: "box-a", lease_owner: "box-a", lease_epoch: 2 };
	assert.deepEqual(leaseWriteColumns({ row, nextStatus: "running", caller: "box-a", now: NOW }), {
		lease_until: new Date(NOW + TRANSCRIBE_LEASE_MS).toISOString(),
	});
	// A progress line without a status keeps the row running: still the holder's beat.
	assert.deepEqual(leaseWriteColumns({ row, nextStatus: undefined, caller: "box-a", now: NOW }), {
		lease_until: new Date(NOW + TRANSCRIBE_LEASE_MS).toISOString(),
	});
	// Anyone else: nothing.
	assert.deepEqual(leaseWriteColumns({ row, nextStatus: "running", caller: "box-b", now: NOW }), {});
	assert.deepEqual(leaseWriteColumns({ row, nextStatus: "running", caller: null, now: NOW }), {});
	assert.deepEqual(leaseWriteColumns({ row: null, nextStatus: "running", caller: "box-a", now: NOW }), {});
	assert.deepEqual(
		leaseWriteColumns({ row: { ...row, status: "paused" }, nextStatus: "running", caller: "box-a", now: NOW }),
		{},
	);
});

test("a v1 claim or adoption takes the lease at the next epoch", () => {
	const pending = { status: "pending", tool: "editor_generate_image", instance_id: null, lease_owner: null, lease_epoch: 4 };
	assert.deepEqual(leaseWriteColumns({ row: pending, nextStatus: "running", caller: "box-a", now: NOW }), {
		lease_until: new Date(NOW + LANE_LEASE_MS).toISOString(),
		lease_owner: "box-a",
		lease_epoch: 5,
	});
	const held = { status: "running", tool: "source_transcribe", instance_id: "box-a", lease_owner: "box-a", lease_epoch: 7 };
	assert.deepEqual(
		leaseWriteColumns({ row: held, nextStatus: "running", caller: "box-b", adoptFrom: "box-a", now: NOW }),
		{ lease_until: new Date(NOW + TRANSCRIBE_LEASE_MS).toISOString(), lease_owner: "box-b", lease_epoch: 8 },
	);
	// adoptFrom must name the holder.
	assert.deepEqual(
		leaseWriteColumns({ row: held, nextStatus: "running", caller: "box-b", adoptFrom: "box-c", now: NOW }),
		{},
	);
	// A row from before the lanes migration has epoch 0 by default; a missing one counts as 0.
	assert.equal(
		leaseWriteColumns({ row: { status: "pending" }, nextStatus: "running", caller: "box-a", now: NOW }).lease_epoch,
		1,
	);
});

test("back to pending clears the lease; a terminal write clears lease_until, as the RPCs do", () => {
	const row = { status: "running", instance_id: "box-a", lease_owner: "box-a", lease_epoch: 3 };
	assert.deepEqual(leaseWriteColumns({ row, nextStatus: "pending", caller: "box-a", now: NOW }), {
		lease_owner: null,
		lease_until: null,
	});
	assert.deepEqual(leaseWriteColumns({ row: { status: "pending" }, nextStatus: "pending", caller: "box-a", now: NOW }), {});
	assert.deepEqual(leaseWriteColumns({ row, nextStatus: "done", caller: "box-a", now: NOW }), { lease_until: null });
	assert.deepEqual(leaseWriteColumns({ row, nextStatus: "error", caller: "box-a", now: NOW }), { lease_until: null });
});

test("an adoption waits while the holder's lease has time left", () => {
	assert.equal(leaseStillHeld({ lease_until: new Date(NOW + 1).toISOString() }, NOW), true);
	assert.equal(leaseStillHeld({ lease_until: new Date(NOW).toISOString() }, NOW), false);
	assert.equal(leaseStillHeld({ lease_until: new Date(NOW - 60_000).toISOString() }, NOW), false);
	assert.equal(leaseStillHeld({ lease_until: null }, NOW), false);
	assert.equal(leaseStillHeld({ lease_until: "not a date" }, NOW), false);
	assert.equal(leaseStillHeld(null, NOW), false);
});

// ─── Epochs and holder state ────────────────────────────────────────────────

test("a lease epoch is a whole number a Postgres integer holds", () => {
	assert.equal(parseLeaseEpoch(0), 0);
	assert.equal(parseLeaseEpoch(12), 12);
	assert.equal(parseLeaseEpoch(2_147_483_647), 2_147_483_647);
	for (const bad of [-1, 1.5, Number.NaN, 2_147_483_648, "3", null, undefined, {}]) {
		assert.equal(parseLeaseEpoch(bad), null, String(bad));
	}
});

test("a done or error write names its epoch to finish through finish_mcp_job, with JOB_LEASES on", () => {
	assert.equal(leasedFinishEpoch({ status: "done", leaseEpoch: 3 }, true, "box-a"), 3);
	assert.equal(leasedFinishEpoch({ status: "error", leaseEpoch: 0 }, true, "box-a"), 0);
	assert.equal(leasedFinishEpoch({ status: "done" }, true, "box-a"), null, "no epoch: today's write");
	assert.equal(leasedFinishEpoch({ status: "running", leaseEpoch: 3 }, true, "box-a"), null);
	assert.equal(leasedFinishEpoch({ status: "done", leaseEpoch: "3" }, true, "box-a"), null);
	assert.equal(leasedFinishEpoch({ status: "done", leaseEpoch: 3 }, true, null), null);
	assert.equal(leasedFinishEpoch({ status: "done", leaseEpoch: 3 }, false, "box-a"), null);
});

test("holder state mirrors public.mcp_job_holder_state", () => {
	const running = { status: "running", lease_owner: "box-a", lease_epoch: 3 };
	assert.equal(holderState(running, "box-a", 3), "ok");
	assert.equal(holderState(running, "box-a", 2), "lost", "a stale epoch");
	assert.equal(holderState(running, "box-b", 3), "lost", "another owner");
	assert.equal(holderState({ status: "pending", lease_owner: null, lease_epoch: 3 }, "box-a", 3), "lost");
	assert.equal(holderState({ status: "error", error: MCP_JOB_CANCELLED }, "box-a", 3), "cancelled");
	assert.equal(holderState({ status: "error", error: "boom" }, "box-a", 3), "error");
	assert.equal(holderState({ status: "done" }, "box-a", 3), "done");
	assert.equal(holderState({ status: "paused" }, "box-a", 3), "paused");
	assert.equal(holderState(null, "box-a", 3), "missing");
	assert.equal(isHolderState("ok"), true);
	assert.equal(isHolderState("released"), false);
});

test("a finishing write goes on only from the holder at its epoch, and done also from paused", () => {
	const running = { status: "running", instance_id: "box-a", lease_owner: "box-a", lease_epoch: 3 };
	assert.equal(finishHolderState(running, "box-a", 3, "done"), "ok");
	assert.equal(finishHolderState(running, "box-a", 2, "done"), "lost");
	assert.equal(finishHolderState(running, "box-b", 3, "error"), "lost");
	// The lease says box-a but another box holds the row (a v1 adoption under JOB_LEASES=0).
	assert.equal(finishHolderState({ ...running, instance_id: "box-c" }, "box-a", 3, "done"), "lost");
	const paused = { ...running, status: "paused" };
	assert.equal(finishHolderState(paused, "box-a", 3, "done"), "ok");
	assert.equal(finishHolderState(paused, "box-a", 3, "error"), "paused");
	assert.equal(finishHolderState({ status: "error", error: MCP_JOB_CANCELLED }, "box-a", 3, "done"), "cancelled");
	assert.equal(finishHolderState({ status: "done" }, "box-a", 3, "done"), "done");
	assert.equal(finishHolderState(null, "box-a", 3, "done"), "missing");
});

test("a finish that lost is a 409; any other refusal is today's skipped reply", () => {
	assert.deepEqual(finishStateReply("lost"), {
		status: 409,
		body: { ok: false, skipped: true, lost: true, state: "lost", error: "another runner holds this job now" },
	});
	assert.deepEqual(finishStateReply("cancelled"), {
		status: 200,
		body: { ok: true, skipped: true, state: "cancelled", cancelled: true },
	});
	assert.deepEqual(finishStateReply("done"), { status: 200, body: { ok: true, skipped: true, state: "done" } });
	assert.deepEqual(finishStateReply("missing"), { status: 200, body: { ok: true, skipped: true, state: "missing" } });
});

test("duration_ms goes to finish_mcp_job as whole milliseconds", () => {
	assert.equal(leaseDurationMs(1234.6), 1235);
	assert.equal(leaseDurationMs(-5), 0);
	assert.equal(leaseDurationMs(1e12), 2_147_483_647);
	assert.equal(leaseDurationMs(Number.NaN), null);
	assert.equal(leaseDurationMs("12"), null);
	assert.equal(leaseDurationMs(undefined), null);
});

// ─── renew and finish against a fake rpc() ──────────────────────────────────

interface FakeJob {
	status: string;
	error?: string | null;
	lease_owner: string | null;
	lease_epoch: number;
	lease_until: string | null;
	result?: unknown;
	progress?: Record<string, unknown> | null;
}

/** renew_mcp_job_lease and finish_mcp_job as the migration writes them, on one row. */
function fakeRpc(job: FakeJob | null): { rpc: JobRpc; calls: Array<{ fn: string; params: Record<string, unknown> }> } {
	const calls: Array<{ fn: string; params: Record<string, unknown> }> = [];
	const stateOf = (owner: unknown, epoch: unknown) =>
		holderState(job, typeof owner === "string" ? owner : null, typeof epoch === "number" ? epoch : -1);
	const rpc: JobRpc = async (fn, params) => {
		calls.push({ fn, params });
		const holds = job != null && job.lease_owner === params.p_owner && job.lease_epoch === params.p_epoch;
		if (fn === "renew_mcp_job_lease") {
			if (job && job.status === "running" && holds) {
				job.lease_until = new Date(NOW + LANE_LEASE_MS).toISOString();
				if (params.p_progress && typeof params.p_progress === "object") {
					job.progress = { ...(job.progress ?? {}), ...(params.p_progress as Record<string, unknown>) };
				}
				return { data: [{ state: "ok", lease_until: job.lease_until }], error: null };
			}
			return { data: [{ state: stateOf(params.p_owner, params.p_epoch), lease_until: null }], error: null };
		}
		if (fn === "finish_mcp_job") {
			const finishable = job != null && (job.status === "running" || (params.p_status === "done" && job.status === "paused"));
			if (job && finishable && holds) {
				job.status = String(params.p_status);
				if (params.p_result != null) job.result = params.p_result;
				job.lease_until = null;
				return { data: "ok", error: null };
			}
			return { data: stateOf(params.p_owner, params.p_epoch), error: null };
		}
		return { data: null, error: { message: `unknown function ${fn}` } };
	};
	return { rpc, calls };
}

test("renew keeps the holder's lease and passes the RPC its own parameter names", async () => {
	const job: FakeJob = { status: "running", lease_owner: "box-a", lease_epoch: 3, lease_until: null };
	const { rpc, calls } = fakeRpc(job);
	const progress = { progress: 40, phase: "transcribe" };
	const out = await renewJobLease(rpc, { jobId: "j1", owner: "box-a", epoch: 3, progress });
	assert.deepEqual(out, { state: "ok", leaseUntil: new Date(NOW + LANE_LEASE_MS).toISOString() });
	assert.deepEqual(calls, [
		{ fn: "renew_mcp_job_lease", params: { p_job_id: "j1", p_owner: "box-a", p_epoch: 3, p_progress: progress } },
	]);
	assert.deepEqual(job.progress, progress);
	assert.deepEqual(renewReply("ok", "2026-11-08T17:02:00.000Z"), {
		ok: true,
		state: "ok",
		leaseUntil: "2026-11-08T17:02:00.000Z",
	});
});

test("renew with a stale epoch returns lost and writes nothing", async () => {
	const job: FakeJob = { status: "running", lease_owner: "box-a", lease_epoch: 4, lease_until: "2026-11-08T17:00:30.000Z" };
	const { rpc } = fakeRpc(job);
	const out = await renewJobLease(rpc, { jobId: "j1", owner: "box-a", epoch: 3, progress: { progress: 90 } });
	assert.deepEqual(out, { state: "lost", leaseUntil: null });
	assert.equal(job.lease_until, "2026-11-08T17:00:30.000Z");
	assert.equal(job.progress, undefined);
	// Today's loops read `lost` / `cancelled` / `skipped`; the new field is `state`.
	assert.deepEqual(renewReply("lost", null), { ok: true, state: "lost", leaseUntil: null, skipped: true, lost: true });
});

test("renew tells a holder its job was cancelled, finished, paused or is gone", async () => {
	const cancelled = await renewJobLease(
		fakeRpc({ status: "error", error: MCP_JOB_CANCELLED, lease_owner: "box-a", lease_epoch: 3, lease_until: null }).rpc,
		{ jobId: "j1", owner: "box-a", epoch: 3, progress: null },
	);
	assert.deepEqual(cancelled, { state: "cancelled", leaseUntil: null });
	assert.deepEqual(renewReply("cancelled", null), {
		ok: true,
		state: "cancelled",
		leaseUntil: null,
		skipped: true,
		cancelled: true,
	});
	const paused = await renewJobLease(
		fakeRpc({ status: "paused", lease_owner: "box-a", lease_epoch: 3, lease_until: null }).rpc,
		{ jobId: "j1", owner: "box-a", epoch: 3, progress: null },
	);
	assert.equal("state" in paused && paused.state, "paused");
	const missing = await renewJobLease(fakeRpc(null).rpc, { jobId: "j1", owner: "box-a", epoch: 3, progress: null });
	assert.equal("state" in missing && missing.state, "missing");
});

test("renew reports an RPC failure or a reply without a state as an error", async () => {
	const failing: JobRpc = async () => ({ data: null, error: { message: "boom" } });
	assert.deepEqual(await renewJobLease(failing, { jobId: "j1", owner: "a", epoch: 1, progress: null }), {
		error: "boom",
	});
	const odd: JobRpc = async () => ({ data: [{ state: "released" }], error: null });
	assert.ok("error" in (await renewJobLease(odd, { jobId: "j1", owner: "a", epoch: 1, progress: null })));
	// A single object (not a set) is read the same way.
	const single: JobRpc = async () => ({ data: { state: "ok", lease_until: "t" }, error: null });
	assert.deepEqual(await renewJobLease(single, { jobId: "j1", owner: "a", epoch: 1, progress: null }), {
		state: "ok",
		leaseUntil: "t",
	});
});

test("renew's body: an epoch, and progress as a percentage or a blob the row may keep", () => {
	assert.equal(parseRenew(null), null);
	assert.equal(parseRenew({}), null);
	assert.equal(parseRenew({ epoch: "3" }), null);
	assert.deepEqual(parseRenew({ epoch: 3 }), { epoch: 3, progress: null });
	assert.deepEqual(parseRenew({ epoch: 3, progress: 42.4 }), { epoch: 3, progress: { progress: 42 } });
	assert.deepEqual(parseRenew({ epoch: 3, progress: 150 }), { epoch: 3, progress: { progress: 99 } });
	assert.deepEqual(
		parseRenew({ epoch: 3, progress: { progress: 10, phase: "index", at: 5, lease_owner: "x", junk: 1 } }),
		{ epoch: 3, progress: { progress: 10, phase: "index" } },
		"only the fields mergeWorkerJobProgress keeps reach the RPC; never `at` from a worker",
	);
	assert.deepEqual(parseRenew({ epoch: 3, progress: { junk: 1 } }), { epoch: 3, progress: null });
	assert.deepEqual(parseRenew({ epoch: 3, progress: [1, 2] }), { epoch: 3, progress: null });
});

test("finish_mcp_job lands for the holder at its epoch and refuses anyone else", async () => {
	const job: FakeJob = { status: "running", lease_owner: "box-a", lease_epoch: 3, lease_until: "t" };
	const { rpc, calls } = fakeRpc(job);
	const stale = await finishJobLease(rpc, {
		jobId: "j1",
		owner: "box-a",
		epoch: 2,
		status: "done",
		result: { ok: true },
		error: null,
		durationMs: 10,
	});
	assert.deepEqual(stale, { state: "lost" });
	assert.equal(job.status, "running");
	const ok = await finishJobLease(rpc, {
		jobId: "j1",
		owner: "box-a",
		epoch: 3,
		status: "done",
		result: undefined,
		error: null,
		durationMs: null,
	});
	assert.deepEqual(ok, { state: "ok" });
	assert.equal(job.status, "done");
	assert.equal(job.lease_until, null);
	assert.deepEqual(calls[1], {
		fn: "finish_mcp_job",
		params: {
			p_job_id: "j1",
			p_owner: "box-a",
			p_epoch: 3,
			p_status: "done",
			// No result in the body: null, so the RPC keeps the row's.
			p_result: null,
			p_error: null,
			p_duration_ms: null,
		},
	});
	const again = await finishJobLease(rpc, {
		jobId: "j1",
		owner: "box-a",
		epoch: 3,
		status: "error",
		result: null,
		error: "late",
		durationMs: null,
	});
	assert.deepEqual(again, { state: "done" });
	const failing: JobRpc = async () => ({ data: null, error: { message: "nope" } });
	assert.deepEqual(
		await finishJobLease(failing, { jobId: "j1", owner: "a", epoch: 1, status: "done", result: 1, error: null, durationMs: null }),
		{ error: "nope" },
	);
	const odd: JobRpc = async () => ({ data: "released", error: null });
	assert.ok(
		"error" in
			(await finishJobLease(odd, { jobId: "j1", owner: "a", epoch: 1, status: "done", result: 1, error: null, durationMs: null })),
	);
});

test("after a leased finish the route writes only the columns finish_mcp_job does not", () => {
	assert.deepEqual(
		finishFollowUpColumns({
			updated_at: "t",
			status: "done",
			result: { big: true },
			error: "e",
			duration_ms: 5,
			finished_at: "t",
			lease_until: null,
			work_units: 3,
			concurrency_at_start: 2,
			claimed_by: "box-a",
			instance_id: "box-a",
			progress: { progress: 99 },
			result_ref: "ref",
			skipped: undefined,
		}),
		{
			work_units: 3,
			concurrency_at_start: 2,
			claimed_by: "box-a",
			instance_id: "box-a",
			progress: { progress: 99 },
			result_ref: "ref",
		},
	);
	assert.deepEqual(finishFollowUpColumns({ updated_at: "t", status: "done", finished_at: "t" }), {});
});

// ─── The route ──────────────────────────────────────────────────────────────

test("the jobs route answers renew before it builds any write", () => {
	const src = read(ROUTE);
	const renew = src.indexOf("if (body.renew !== undefined) {");
	assert.ok(renew > 0);
	assert.ok(renew < src.indexOf("const update: Record<string, unknown> = { updated_at: nowIso };"));
	// The owner is the machine that authenticated, never a body-named instance (worker-auth.ts).
	assert.match(src, /return renewLease\(body\.jobId, caller, body\.renew\);/);
	assert.match(src, /const caller = who\.instanceId;/);
	assert.match(src, /renewJobLease\(jobRpc\(supabase\), \{/);
	assert.match(src, /return Response\.json\(renewReply\(renewed\.state, renewed\.leaseUntil\)\);/);
});

test("the jobs route reads the lease columns only with JOB_LEASES on and keeps today's write filter", () => {
	const src = read(ROUTE);
	assert.ok(src.includes(`const JOB_ROW_COLUMNS = "${ROW_COLUMNS}";`));
	assert.ok(src.includes(".select(withLeaseColumns(JOB_ROW_COLUMNS, leases) as typeof JOB_ROW_COLUMNS)"));
	assert.ok(src.includes('.in("status", finishedWhilePaused ? ["paused"] : gate.statuses);'));
	assert.ok(src.includes(".update(fields)"));
	assert.ok(src.includes("const fields = withRowExtras(update, {"));
	assert.match(src, /if \(leases && body\.adoptFrom\) write = write\.or\(`lease_until\.is\.null,lease_until\.lt\.\$\{nowIso\}`\);/);
	assert.match(src, /\.\.\.\(leases && finishEpoch == null\s*\? leaseWriteColumns\(/);
});

test("the lease checks run before the holder gate and every domain write", () => {
	const src = read(ROUTE);
	const adoptWait = src.indexOf("leaseStillHeld(row, Date.now())");
	const finishCheck = src.indexOf("const state = finishHolderState(row, caller, finishEpoch, body.status);");
	const gate = src.indexOf("const gate = workerJobWriteGate({");
	assert.ok(adoptWait > 0 && finishCheck > adoptWait && gate > finishCheck);
	for (const domain of [
		"await persistTranscribeJob(supabase, {",
		"update.result = await finalizeGeneratedMediaResult({",
		"await persistVisionIndexChunk({",
		"await syncDomainOnJobEnd(",
	]) {
		const at = src.indexOf(domain);
		assert.ok(at > gate, domain);
	}
});

test("a renew's progress goes to the RPC as parsed, with the step stamp, and the row write adds only lease and result columns", () => {
	const src = read(ROUTE);
	assert.match(src, /let progress = renew\.progress;\s*if \(progress\) \{/);
	assert.match(src, /const fields = withRowExtras\(update, \{\s*\.\.\.\(leases && finishEpoch == null/);
});

test("a leased finish goes through finish_mcp_job and answers a lost one with 409", () => {
	const src = read(ROUTE);
	assert.match(src, /const finished = await finishJobLease\(jobRpc\(supabase\), \{/);
	assert.match(src, /if \("error" in finished \|\| finished\.state !== "ok"\) await discardJobResult\(supabase, stored\?\.ref\);/);
	assert.match(src, /const reply = finishStateReply\(finished\.state\);\s*return Response\.json\(reply\.body, \{ status: reply\.status \}\);/);
	assert.match(src, /const rest = finishFollowUpColumns\(fields\);/);
});

test("a release object goes to release_mcp_job; release: true keeps the clip-idea branch", async () => {
	assert.equal(parseRelease(true), null);
	assert.equal(parseRelease({}), null);
	assert.deepEqual(parseRelease({ epoch: 3 }), { epoch: 3, notBeforeMs: 0, argsPatch: null });
	assert.deepEqual(parseRelease({ epoch: 3, notBeforeMs: 15_000.4, argsPatch: { __x: 1 } }), {
		epoch: 3,
		notBeforeMs: 15_000,
		argsPatch: { __x: 1 },
	});
	// A machine cannot take a HighLevel workflow's stamps off the job it gives back, nor put others on it.
	assert.deepEqual(parseRelease({ epoch: 3, argsPatch: { __x: 1, __workflowMachine: null, __workflowKey: "typed" } })?.argsPatch, { __x: 1 });
	const calls: Array<[string, Record<string, unknown>]> = [];
	const rpc = async (fn: string, params: Record<string, unknown>) => {
		calls.push([fn, params]);
		return { data: "released", error: null };
	};
	const out = await releaseJobLease(rpc, { jobId: "j", owner: "salad-1", epoch: 3, notBeforeMs: 15_000, argsPatch: null });
	assert.deepEqual(out, { state: "released" });
	assert.deepEqual(calls, [
		["release_mcp_job", { p_job_id: "j", p_owner: "salad-1", p_epoch: 3, p_not_before_ms: 15_000, p_args_patch: null }],
	]);
	assert.deepEqual(releaseReply("released"), { ok: true, state: "released", released: true });
	assert.deepEqual(releaseReply("lost"), { ok: true, state: "lost", skipped: true, lost: true });
	const route = readFileSync(join(process.cwd(), "app/api/worker/jobs/route.ts"), "utf8");
	assert.match(route, /if \(body\.release && typeof body\.release === "object"\) \{\n\t\treturn releaseLease\(/);
	assert.match(route, /if \(body\.release === true\) \{/);
});
