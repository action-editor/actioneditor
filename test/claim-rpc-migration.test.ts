/**
 * The claim RPC (claim_mcp_jobs_v2 and the functions beside it in
 * supabase/schema.sql), read as text: row locks that skip, every
 * function kept from the API roles with its search_path pinned, and the
 * lists and numbers it shares with the TypeScript (lanes, leases, adoption
 * windows, text tools) in step. What the SQL does to rows is proven against
 * PostgreSQL separately.
 *
 * claim_mcp_jobs_v2 has no one-render-per-user rule (owner decision
 * 2026-11-08).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { CLAIM_V2_MAX_LIMIT, claimParamsFor, claimPeekSize } from "../lib/fleet/claim-v2";
import { QWEN38_TEXT_TOOLS } from "../lib/fleet/features";
import { isSaladTranscribeTool, TRANSCRIBE_ORPHAN_AFTER_MS } from "../lib/fleet/transcribe-replica";
import type { MachineView } from "../lib/fleet/types";
import { isSaladVisionTool, VISION_ORPHAN_AFTER_MS } from "../lib/fleet/vision-replica";
import { MCP_JOB_CANCELLED } from "../lib/mcp/job-cancelled";
import { LANE_LEASE_MS, LANE_TOOLS, LANES, laneLeaseMs, TRANSCRIBE_LEASE_MS } from "../lib/mcp/job-lanes";
import { SCHEMA_STATEMENTS, schemaFunction, schemaPrivileges } from "./helpers/schema-sql";

const NAMES = [
	"claim_mcp_jobs_v2",
	"finish_mcp_job",
	"mcp_job_adopt_quiet_ms",
	"mcp_job_holder_state",
	"mcp_job_lease_ms",
	"release_mcp_job",
	"renew_mcp_job_lease",
];

interface Fn {
	name: string;
	/** `"public"."name"("p_a" "text", …)`, as the grants name it: every parameter, no defaults. */
	signature: string;
	params: Array<{ name: string; type: string }>;
	/** From RETURNS to the body: what it returns, its language and its settings. */
	header: string;
	/** The body, without its comments. */
	body: string;
}

function parse(name: string): Fn {
	const sql = schemaFunction(name);
	const m = /^CREATE OR REPLACE FUNCTION "public"\."\w+"\((.*?)\) (RETURNS [\s\S]*?)\n {4}AS (\$\w*\$)\n([\s\S]*)\3;$/.exec(sql);
	assert.ok(m, `${name} is one function, in the shape the schema file writes`);
	const params = [...(m[1] ?? "").matchAll(/(?:^|, )"(\w+)" (.+?)(?= DEFAULT |, "|$)/g)].map((x) => ({ name: x[1] ?? "", type: x[2] ?? "" }));
	return {
		name,
		signature: `"public"."${name}"(${params.map((x) => `"${x.name}" ${x.type}`).join(", ")})`,
		params,
		header: m[2] ?? "",
		body: (m[4] ?? "").replace(/--[^\n]*/g, ""),
	};
}

const FNS = NAMES.map(parse);
const fn = (name: string): Fn => {
	const found = FNS.find((f) => f.name === name);
	assert.ok(found, `${name} is defined`);
	return found;
};

function textArray(name: string, source: string = fn("claim_mcp_jobs_v2").body): string[] {
	const m = source.match(new RegExp(`${name} constant text\\[\\] := array\\[([\\s\\S]*?)\\];`));
	assert.ok(m, `${name} is declared`);
	return [...(m[1] ?? "").matchAll(/'([^']+)'/g)].map((x) => x[1] ?? "");
}

test("the claim, renew, release and finish functions are all here, each defined once", () => {
	for (const f of FNS) {
		const defined = SCHEMA_STATEMENTS.filter((s) => s.startsWith(`CREATE OR REPLACE FUNCTION "public"."${f.name}"(`));
		assert.equal(defined.length, 1, `${f.name}: one definition, no overload`);
	}
});

test("rows are locked with FOR UPDATE ... SKIP LOCKED, and nothing else is locked", () => {
	const claim = fn("claim_mcp_jobs_v2");
	assert.match(claim.body, /for update of j skip locked/);
	assert.equal((claim.body.match(/for update of j skip locked/g) ?? []).length, 1, "one locking statement, re-checking the rule");
	// The per-user render lock went with the render rule (owner decision 2026-11-08).
	assert.doesNotMatch(claim.body, /advisory/, "no advisory lock of any kind");
	assert.match(claim.header, /\n {4}LANGUAGE "plpgsql"\n/, "volatile (no STABLE or IMMUTABLE): each statement sees the rows committed before it");
	assert.match(claim.body, /clock_timestamp\(\)/);
});

test("every function: search_path pinned, invoker, execute kept from the API roles and granted to service_role", () => {
	for (const f of FNS) {
		assert.doesNotMatch(f.header, /SECURITY DEFINER/, `${f.name} runs as its caller`);
		assert.match(f.header, /\n {4}SET "search_path" TO ''$/, `${f.name} pins search_path`);
		assert.deepEqual(
			schemaPrivileges(f.name).split("\n"),
			[`REVOKE ALL ON FUNCTION ${f.signature} FROM PUBLIC;`, `GRANT ALL ON FUNCTION ${f.signature} TO "service_role";`],
			`${f.name}: PUBLIC revoked, the service role granted, nobody else named`,
		);
		// Every table it names is schema-qualified.
		assert.doesNotMatch(f.body, /\b(from|update|join|into)\s+mcp_jobs\b/, f.name);
	}
});

test("the lease per lane matches laneLeaseMs", () => {
	const lease = fn("mcp_job_lease_ms");
	const m = lease.body.match(/when p_lane = '(\w+)' then (\d+) else (\d+) end/);
	assert.ok(m, "a transcribe lease and one for every other lane");
	const sqlLease = (lane: string) => (lane === m[1] ? Number(m[2]) : Number(m[3]));
	for (const lane of LANES) assert.equal(sqlLease(lane), laneLeaseMs(lane), lane);
	assert.equal(Number(m[2]), TRANSCRIBE_LEASE_MS);
	assert.equal(Number(m[3]), LANE_LEASE_MS);
	assert.match(fn("renew_mcp_job_lease").body, /public\.mcp_job_lease_ms\(j\.lane\)/);
	assert.match(fn("claim_mcp_jobs_v2").body, /public\.mcp_job_lease_ms\(/);
});

test("adoption: the Salad replicas' lanes, after the orphan windows the pending route uses", () => {
	const lanes = textArray("v_adopt_lanes");
	assert.deepEqual(lanes, ["transcribe", "vision_llm", "vision_index", "speakers"]);
	for (const lane of LANES) {
		const salad = LANE_TOOLS[lane].some((tool) => isSaladTranscribeTool(tool) || isSaladVisionTool(tool));
		if (salad) assert.ok(lanes.includes(lane), `${lane} holds a Salad job and is adoptable`);
	}
	const quiet = fn("mcp_job_adopt_quiet_ms").body;
	assert.match(quiet, new RegExp(`when p_lane = 'transcribe' then ${TRANSCRIBE_ORPHAN_AFTER_MS}\\b`));
	assert.match(quiet, new RegExp(`when p_lane in \\('vision_llm', 'vision_index', 'speakers'\\) then ${VISION_ORPHAN_AFTER_MS}\\b`));
	const claim = fn("claim_mcp_jobs_v2").body;
	assert.match(claim, /j\.lane = any\(v_adopt_lanes\)/);
	assert.match(claim, /p_adopt/);
	assert.match(claim, /lease_until is null or j\.lease_until < v_now/);
	assert.match(claim, /public\.mcp_job_adopt_quiet_ms\(j\.lane\)/);
});

test("the text tool list matches the TypeScript", () => {
	// account_clip_ideas was removed on 2026-12-02 (its table dropped, no job
	// queued since 2026-10-20). The claim RPC was left as it is rather than
	// rewritten for one name that can match no row.
	const RETIRED = ["account_clip_ideas"];
	assert.deepEqual([...textArray("v_text_tools")].sort(), [...QWEN38_TEXT_TOOLS, ...RETIRED].sort());
});

test("no one-render-per-user rule in v2: no render list, no render check, no per-user lock", () => {
	const claim = fn("claim_mcp_jobs_v2");
	assert.doesNotMatch(claim.body, /v_render_tools|render/, "no render list and no render check");
	for (const tool of LANE_TOOLS.render) assert.ok(!claim.body.includes(`'${tool}'`), `${tool} is not named`);
	// Not one per-user exists() check is left: the only subquery is the vision wait.
	assert.deepEqual(
		[...claim.body.matchAll(/exists \(\s*select 1 from public\.mcp_jobs (\w+)/g)].map((m) => m[1]),
		["w", "w"],
	);
});

test("a cancelled job reads as cancelled to its holder", () => {
	assert.match(fn("mcp_job_holder_state").body, new RegExp(`p_error = '${MCP_JOB_CANCELLED}' then 'cancelled'`));
	for (const state of ["missing", "cancelled", "ok", "lost"]) {
		assert.match(fn("mcp_job_holder_state").body, new RegExp(`'${state}'`));
	}
	assert.match(fn("release_mcp_job").body, /return 'released';/);
	assert.match(fn("finish_mcp_job").body, /status must be done or error/);
});

test("the wrapper's parameters and the reply columns are the function's", () => {
	const claim = fn("claim_mcp_jobs_v2");
	const names = new Set(claim.params.map((p) => p.name));
	const box = {
		instanceId: "b",
		provider: "clore",
		imageFamily: "ai-image-video",
		imageTag: "ai-image-video",
		lastSeenAt: 0,
		status: "ready",
		enabled: true,
	} as MachineView;
	const sent = { ...claimParamsFor(box, [box], "clore_comfy", ["comfy"], 1, 0), p_peek: true, p_exclude_ids: null, p_job_ids: null };
	for (const key of Object.keys(sent)) assert.ok(names.has(key), `claim_mcp_jobs_v2 takes ${key}`);
	const release = new Set(fn("release_mcp_job").params.map((p) => p.name));
	for (const key of ["p_job_id", "p_owner", "p_epoch", "p_not_before_ms"]) assert.ok(release.has(key), `release_mcp_job takes ${key}`);
	const columns = claim.header.match(/^RETURNS TABLE\((.*)\)\n {4}LANGUAGE /)?.[1] ?? "";
	assert.deepEqual(
		[...columns.matchAll(/(?:^|, )"(\w+)" /g)].map((c) => c[1]),
		[
			"job_id",
			"user_id",
			"tool",
			"args",
			"lane",
			"priority",
			"prev_status",
			"created_at",
			"updated_at",
			"queue_position",
			"adopted",
			"adopted_from",
			"lease_epoch",
			"lease_until",
			"progress",
			"result",
		],
	);
	// The peek size and the limit the wrapper assumes.
	assert.match(claim.body, /v_limit constant integer := least\(greatest\(coalesce\(p_limit, 1\), 1\), 50\);/);
	assert.match(claim.body, /least\(greatest\(8 \* least\(greatest\(coalesce\(p_limit, 1\), 1\), 50\), 64\), 200\)/);
	assert.ok(CLAIM_V2_MAX_LIMIT <= 50);
	assert.equal(claimPeekSize(1), 64);
	assert.equal(claimPeekSize(10), 80);
});
