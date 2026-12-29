import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaColumn } from "./helpers/schema-sql";
import {
	qcQueueItemId,
	qcRecordFromResult,
	queueQcPassed,
	queueQcSummary,
	saveQueueQcFromJob,
} from "../lib/pipeline/queue-qc";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const NOW = new Date("2026-11-04T00:00:00.000Z");

test("a finished QC result becomes the record on the item: verdict, the frames with findings, where and when", () => {
	const record = qcRecordFromResult(
		{
			ok: true,
			where: "box",
			frames: [
				{ t: 0, issues: [], nsfw: false, imageUrl: "https://cdn/0.jpg" },
				{ t: 3.456, issues: ["t=3.46: text cutoff"], imageUrl: "https://cdn/3.jpg" },
				{ time: 8, nude: { nsfw: true }, issues: [] },
				{ issues: ["no time"] },
			],
			verdict: { pass: false, nsfw: true, kind: null, issues: ["t=3.46: text cutoff"], visionReady: true, onScreenOk: false, beatsChecked: 2 },
		},
		{ jobId: "job-1", now: NOW },
	);
	assert.deepEqual(record, {
		pass: false,
		nsfw: true,
		kind: null,
		issues: ["t=3.46: text cutoff"],
		frames: [
			{ t: 3.46, issues: ["t=3.46: text cutoff"], imageUrl: "https://cdn/3.jpg" },
			{ t: 8, issues: [], nsfw: true },
		],
		visionReady: true,
		onScreenOk: false,
		beatsChecked: 2,
		jobId: "job-1",
		where: "box",
		checkedAt: "2026-11-04T00:00:00.000Z",
	});
	assert.equal(qcRecordFromResult({ ok: false, error: "no video" }, { jobId: "j" }), null, "no verdict, no record");
	assert.equal(qcRecordFromResult({ verdict: { pass: "yes" } }, { jobId: "j" }), null);
	assert.equal(qcRecordFromResult({ verdict: { pass: true } }, { jobId: "j", where: "browser", now: NOW })?.where, "browser");
	assert.equal(qcQueueItemId({ queueItemId: " q1 " }), "q1");
	assert.equal(qcQueueItemId({}), null);
});

test("the row's verdict reads back as pass and a one-line summary", () => {
	assert.equal(queueQcPassed({ pass: true }), true);
	assert.equal(queueQcPassed({ pass: false }), false);
	assert.equal(queueQcPassed(null), false);
	assert.equal(queueQcSummary(null), null);
	assert.equal(queueQcSummary({ pass: true, nsfw: false }), "QC passed");
	assert.equal(queueQcSummary({ pass: true, nsfw: true }), "QC passed (NSFW)");
	assert.equal(queueQcSummary({ pass: false, kind: "nudity", issues: [] }), "QC: nudity");
	assert.equal(queueQcSummary({ pass: false, issues: ["t=3s: text cutoff", "more"] }), "QC failed: t=3s: text cutoff");
	assert.equal(queueQcSummary({ pass: false, issues: [] }), "QC failed");
});

test("a quick check says what it did not look at, and never releases a post by itself", async () => {
	const { qcResultPassed } = await import("../lib/pipeline/agent/harvest");
	const result = { ok: true, where: "browser", frames: [], verdict: { pass: true, nsfw: false, issues: [], visionReady: false, quick: true } };
	const record = qcRecordFromResult(result, { jobId: "job-2", now: NOW });
	assert.equal(record?.quick, true);
	assert.equal(record?.visionReady, false);
	assert.equal("quick" in (qcRecordFromResult({ verdict: { pass: true } }, { jobId: "j", now: NOW }) ?? {}), false, "a full check carries no mark");
	assert.equal(queueQcSummary(record), "QC passed (layout not checked)");
	assert.equal(queueQcSummary({ ...record, nsfw: true }), "QC passed (NSFW, layout not checked)");
	assert.equal(queueQcSummary({ ...record, pass: false, issues: ["black"] }), "QC failed: black");
	// A person reviews the video: the quick pass is a pass. Nobody looks: it is not.
	assert.equal(queueQcPassed(record), true);
	assert.equal(queueQcPassed(record, true), false);
	assert.equal(queueQcPassed({ pass: true }, true), true);
	assert.equal(qcResultPassed(result), true);
	assert.equal(qcResultPassed(result, true), false);
	assert.equal(qcResultPassed({ verdict: { pass: true } }, true), true);
	const dispatch = read("lib/pipeline/agent/dispatch.ts");
	assert.match(dispatch, /const postsItself = agent\.posting\.publish !== "review";/);
	assert.match(dispatch, /\}, \{ full: postsItself \}\),/, "the check that releases a post looks at the pictures");
	const page = read("packages/actioneditor-editor/services/browser-qc.ts");
	assert.match(page, /const vision = !quick && !nudity && render\.pass && \(await tabRefusal\(\)\) === null;/);
	assert.match(page, /\.\.\.\(quick \? \{ quick: true \} : \{\}\),/);
	// The next step says it too, in the caller's words.
	const { enrichToolResult } = await import("../lib/mcp/workflow");
	const next = (verdict: Record<string, unknown>) =>
		(enrichToolResult("queue_qc_render", { ok: true, queueItemId: "q1", verdict }) as { nextStep: { label: string; tool: string } }).nextStep;
	assert.match(next(result.verdict).label, /the layout was not looked at/);
	assert.equal(next(result.verdict).tool, "generate_social_meta");
	assert.equal(next({ pass: true }).label, "QC passed — generate social copy, then ask the user to approve");
	assert.match(next({ pass: false, quick: true }).label, /^QC failed/);
	// A check asked for by name does not ride on the quick one under way.
	assert.match(read("lib/mcp/tools/queue.ts"), /\.is\(`args->>\$\{QC_QUICK_ARG\}`, null\)/);
});

test("saveQueueQcFromJob updates pipeline_queue.qc for the job's item, and nothing without a verdict", async () => {
	const updates: Array<{ payload: Record<string, unknown>; id: string }> = [];
	const supabase = {
		from: (table: string) => {
			assert.equal(table, "pipeline_queue");
			return {
				update: (payload: Record<string, unknown>) => ({
					eq: async (_col: string, id: string) => {
						updates.push({ payload, id });
						return { error: null };
					},
				}),
			};
		},
	} as never;
	const record = await saveQueueQcFromJob(supabase, {
		id: "job-9",
		args: { queueItemId: "q1", videoUrl: "https://cdn/v.mp4" },
		result: { ok: true, verdict: { pass: true, nsfw: false, issues: [] }, frames: [] },
		where: "browser",
	});
	assert.equal(record?.pass, true);
	assert.equal(updates.length, 1);
	assert.equal(updates[0].id, "q1");
	assert.equal((updates[0].payload.qc as { jobId: string }).jobId, "job-9");
	assert.equal(await saveQueueQcFromJob(supabase, { id: "j", args: { queueItemId: "q1" }, result: { ok: false } }), null);
	assert.equal(await saveQueueQcFromJob(supabase, { id: "j", args: {}, result: { verdict: { pass: true } } }), null, "no item, no write");
	assert.equal(updates.length, 1);
});

test("both job routes write the record when a QC job finishes, the agent and the listing read the row, the rail shows it", () => {
	const worker = read("app/api/worker/jobs/route.ts");
	assert.match(worker, /body\.status === "done" && row\?\.tool === "queue_qc_render"/);
	assert.match(worker, /saveQueueQcFromJob\(supabase, \{\s*id: body\.jobId,[\s\S]*?where: "box",/);
	const tab = read("app/api/mcp/jobs/route.ts");
	assert.match(tab, /if \(job\?\.tool === "queue_qc_render"\) \{[\s\S]*?saveQueueQcFromJob\(supabase, \{\s*id: String\(body\.jobId\),[\s\S]*?where: "browser",/);
	const dispatch = read("lib/pipeline/agent/dispatch.ts");
	assert.match(dispatch, /\.select\("id, status, social_meta, trimmed_video_url, qc"\)/);
	assert.match(dispatch, /queueQcPassed\(item\.qc, postsItself\) \|\|\s*\(qcJobs \?\? \[\]\)\.some\(/, "the row first, the job table as the fallback");
	assert.equal((dispatch.match(/qcPassed\(item\)/g) ?? []).length, 2, "the same rule at both gates");
	assert.match(read("lib/mcp/tools/queue.ts"), /social_meta, qc, created_at/, "queue_list returns the verdict");
	const rail = read("packages/actioneditor-editor/editor/ReviewQueueRail.tsx");
	assert.match(rail, /const qc = queueQcSummary\(item\.qc\);/);
	assert.equal(schemaColumn("pipeline_queue", "qc"), '"qc" "jsonb"');
});
