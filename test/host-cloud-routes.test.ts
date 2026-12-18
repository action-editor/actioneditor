import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { schemaColumn, schemaHasRls, schemaHasTable, schemaIndex, schemaTableStatements } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(p, "utf8");

/** The body of `export async function NAME` / `async function NAME` up to the next top-level function. */
function fn(src: string, name: string): string {
	const start = src.search(new RegExp(`(?:export )?async function ${name}\\b`));
	assert.ok(start >= 0, `${name} not found`);
	const rest = src.slice(start + 1);
	const next = rest.search(/\n(?:export )?(?:async )?function /);
	return next < 0 ? src.slice(start) : src.slice(start, start + 1 + next);
}

function before(body: string, first: string, second: string, what: string) {
	const a = body.indexOf(first);
	const b = body.indexOf(second);
	assert.ok(a >= 0, `${what}: ${first} missing`);
	assert.ok(b >= 0, `${what}: ${second} missing`);
	assert.ok(a < b, `${what}: ${first} must come before ${second}`);
}

test("source-transcribe/offload POST: the gate runs before the cookie, the plan gate and any dispatch", () => {
	const src = read("app/api/source-transcribe/offload/route.ts");
	const post = fn(src, "POST");
	before(post, "authorizeHostCloud(", "getInternalUser()", "POST");
	before(post, "authorizeHostCloud(", "featureGateForRequest(", "POST");
	before(post, "authorizeHostCloud(", "dispatchBrowserJob(", "POST");
	assert.match(post, /if \(wp\) return wp\.ok \? postForHost\(request, wp\) : hostCloudResponse\(wp\);/);

	const wp = fn(src, "postForHost");
	before(wp, "hostSourceUrl(", "dispatchBrowserJob(", "postForHost");
	before(wp, "wp.tagArgs(", "dispatchBrowserJob(", "postForHost");
	before(wp, "dispatchBrowserJob(", "wp.record(", "postForHost");
	assert.match(wp, /userId: wp\.billingUserId/);
	assert.match(wp, /provider: HOST_TRANSCRIBE_PROVIDER/);
	assert.match(wp, /preferContainer: true,[\s\S]{0,300}__workerOnly: true/);
	assert.match(wp, /finally \{\s*if \(!recorded\) await wp\.release\(\);\s*\}/);
	// Nothing from the body names one of the account's pipelines or files.
	assert.doesNotMatch(wp, /experienceId|pipelineId|body\.provider|external_media_transcripts/);
});

test("source-transcribe/offload GET: a session reads only its own job and its own transcript", () => {
	const src = read("app/api/source-transcribe/offload/route.ts");
	const get = fn(src, "GET");
	before(get, "hostSessionForRead(", "getInternalUser()", "GET");
	const wp = fn(src, "getForHost");
	assert.match(wp, /readHostJobFollowingRetries</);
	assert.doesNotMatch(wp, /readJobFollowingRetries</);
	before(wp, "isOwnHostTranscript(", "readHostTranscript(", "getForHost");
});

test("mcp/jobs/[jobId]: the session is checked before the cookie; reads and cancels are scoped to the session's jobs", () => {
	const src = read("app/api/mcp/jobs/[jobId]/route.ts");
	const get = fn(src, "GET");
	before(get, "hostSessionForRead(", "cookies()", "GET");
	assert.match(get, /wp\s*\?\s*(?:await )?readHostJobFollowingRetries<JobRow>\(supabase, jobId, wp\.session, columns\)\s*:\s*(?:await )?readJobFollowingRetries<JobRow>\(supabase, jobId, userId, columns\)/);

	const del = fn(src, "DELETE");
	before(del, "hostSessionForRead(", "cookies()", "DELETE");
	before(del, "hostJobVisible(", "deleteOwnedMcpJobs(", "DELETE");
	assert.match(del, /const cascade = !wp && /);
});

test("the cloud gate refuses past the cap before the plan gate, and reserves before granting", () => {
	const src = read("integrations/hosts/cloud-gate.ts");
	const gate = fn(src, "authorizeHostCloud");
	assert.match(gate, /if \(!carriesHostSession\(request\)\) return null;/);
	before(gate, "carriesHostSession(request)", "verifiedSession(", "gate");
	before(gate, "usage.sumCredits(key)", "planGate", "gate");
	before(gate, "planGate", "usage.insert(", "gate");
	assert.ok(gate.indexOf("carriesHostSession(request)") < gate.indexOf("await "), "no await before the header check");
});

test("the session route reads the ledger and falls back to the stub only for a missing table", () => {
	const src = read("integrations/hosts/routes/session.ts");
	assert.match(src, /readHostUsage\(/);
	assert.match(src, /err instanceof HostUsageUnavailableError && err\.missing/);
	assert.match(src, /usageSource = "stub"/);
});

test("mcp_jobs carries the host's tag, filled from args.__host, and host_usage is locked down", () => {
	const jobs = schemaTableStatements("mcp_jobs");
	assert.doesNotMatch(jobs, /idx_mcp_jobs_wp_site/);
	assert.equal(schemaColumn("mcp_jobs", "host_connection_id"), '"host_connection_id" "uuid"');
	assert.equal(schemaColumn("mcp_jobs", "host_user_id"), '"host_user_id" "text"');
	assert.match(schemaIndex("idx_mcp_jobs_host"), /WHERE \("host_connection_id" IS NOT NULL\)/);
	assert.match(jobs, /CREATE OR REPLACE TRIGGER "mcp_jobs_fill_host_tag" BEFORE INSERT ON "public"\."mcp_jobs" FOR EACH ROW WHEN \(\("new"\."args" \? '__host'::"text"\)\)/);
	assert.ok(schemaHasTable("host_usage"));
	assert.ok(schemaHasRls("host_usage"));
});
