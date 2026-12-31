/**
 * A "Not now" to a model download ends a tab job. Whether the job is then
 * sent to the cloud depends on the plan: only one with cloud processing.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DownloadConsentError } from "../lib/browser-ai/download-consent";
import { declinedDownloadEndsJob, isDeclinedDownloadError, isRetryableBrowserError } from "../lib/mcp/retryable";
import { fakeTables } from "./helpers/fake-tables";
import { restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

const declined = new DownloadConsentError({ label: "SD-Turbo image model", downloadBytes: 2.3 * 1024 ** 3 }, true).message;

test("the relay recognises the sentence a declined download fails with", () => {
	assert.match(declined, /was not downloaded/);
	assert.equal(isDeclinedDownloadError(declined), true);
	assert.equal(isDeclinedDownloadError(`${declined} It has been re-dispatched to the cloud render worker as job x.`), true);
	assert.equal(isDeclinedDownloadError("Could not download the model: Failed to fetch"), false);
	assert.equal(isDeclinedDownloadError(null), false);
	const notAsked = new DownloadConsentError({ label: "SD-Turbo image model", downloadBytes: null }, false).message;
	assert.equal(isDeclinedDownloadError(notAsked), false, "nobody was asked: not a no");
});

test("a no ends the job on a plan without cloud processing and is resent on one with it", async () => {
	assert.equal(isRetryableBrowserError(declined), true, "still a retry for a paid plan");
	assert.equal(await declinedDownloadEndsJob(declined, async () => true), true);
	assert.equal(await declinedDownloadEndsJob(declined, async () => false), false);
	let asked = 0;
	const lacks = async () => {
		asked += 1;
		return true;
	};
	assert.equal(await declinedDownloadEndsJob("Failed to fetch", lacks), false);
	assert.equal(asked, 0, "the plan is read only for a declined download");
});

test("every place that resends a failed tab job asks the rule first", () => {
	for (const file of ["lib/mcp/relay.ts", "lib/mcp/job-staleness.ts"]) {
		assert.match(readFileSync(file, "utf8"), /declinedDownloadEndsJob\(/, file);
	}
	assert.match(readFileSync("app/api/worker/jobs/route.ts", "utf8"), /isDeclinedDownloadError\(msg\)\) return;/);
});

test("the queue's second try asks it too: a no is not sent to the cloud on a plan without cloud processing", async () => {
	process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
	process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
	restDatabase({ users: [{ id: "ana", has_upgraded: false }] });
	const { runFailedJobsAgain } = await import("../lib/mcp/job-staleness");
	const at = new Date().toISOString();
	const failed = (id: string, error: string) => ({ id, user_id: "ana", tool: "editor_generate_image", args: { prompt: "a red door" }, error, attempts: 0, instance_id: null, status: "error", started_at: at, created_at: at, updated_at: at });
	const rows = [failed("said-no", declined), failed("lost-the-network", "Failed to fetch")];
	const db = fakeTables({ mcp_jobs: rows });
	assert.equal((await runFailedJobsAgain(db.client, rows, Date.now())).queued, 1);
	const ofJobs = db.tables.mcp_jobs as Array<{ id: string; args: Record<string, unknown> }>;
	assert.deepEqual(ofJobs.filter((r) => r.args.__retried).map((r) => r.id), ["lost-the-network"]);
});
