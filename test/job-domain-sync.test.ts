import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
	jobFilesFromArgs,
	productLabItemPatchOnJobDone,
	syncDomainOnJobEnd,
	transcriptJobEndPatch,
	transcriptJobKey,
	transcriptRowKey,
} from "../lib/mcp/job-domain-sync";
import {
	planStaleTranscriptRows,
	resolveJobChain,
	STALE_TRANSCRIPT_ERROR,
} from "../lib/mcp/domain-stale-sweep";
import { transcriptAttemptsAfterFailure } from "../lib/fleet/transcribe-persist";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
const NOW = "2026-10-25T00:00:00.000Z";

test("job end fails a transcript row and counts the attempt", () => {
	assert.deepEqual(
		transcriptJobEndPatch({
			table: "library_items",
			error: "stalled",
			currentAttempts: 2,
			nowIso: NOW,
		}),
		{
			transcript_status: "failed",
			transcript_error: "stalled",
			transcript_updated_at: NOW,
			transcript_attempts: 3,
		},
	);
	const fresh = transcriptJobEndPatch({
		table: "library_items",
		error: "x",
		currentAttempts: null,
		nowIso: NOW,
	});
	assert.equal(fresh.transcript_attempts, 1);
});

test("a run that ended never goes back to queued: nothing scans for it", () => {
	const src = read("lib/mcp/job-domain-sync.ts");
	assert.doesNotMatch(src, /transcript_status: "queued"/);
	const sweep = read("lib/mcp/domain-stale-sweep.ts");
	// Every table's long-dead `queued` row is ended, not only standalone sources'.
	assert.match(sweep, /\tfilters\.push\(`and\(transcript_status\.eq\.queued,transcript_updated_at\.lt\.\$\{queuedCutoff\}\)`\);/);
	assert.doesNotMatch(sweep, /if \(table === "external_media_transcripts"\) \{\s*const queuedCutoff/);
});

test("job keys and row keys agree for every transcribe tool", () => {
	assert.equal(
		transcriptJobKey("source_transcribe", { provider: "HighLevel", fileId: "f1" }),
		transcriptRowKey("external_media_transcripts", {
			provider: "HighLevel",
			provider_file_id: "f1",
		}),
	);
	assert.equal(
		transcriptJobKey("project_transcribe", { itemId: "i1", projectId: "p1" }),
		transcriptRowKey("library_items", { id: "i1", library_id: "p1" }),
	);
	assert.equal(transcriptJobKey("project_transcribe", { itemId: "i1" }), null);
	assert.equal(transcriptJobKey("generate_run", { itemId: "i1" }), null);
});

test("vision/segment job files parse from args", () => {
	assert.deepEqual(
		jobFilesFromArgs({
			files: [{ provider: "HighLevel", fileId: "a" }, { provider: 1 }, null, "x"],
		}),
		[{ provider: "HighLevel", fileId: "a" }],
	);
	assert.deepEqual(jobFilesFromArgs(null), []);
});

test("Product Lab items finish by job tool and item kind", () => {
	const still = { kept: [{ url: "https://cdn/x.png" }] };
	assert.deepEqual(
		productLabItemPatchOnJobDone({ kind: "images", tool: "editor_generate_image", result: still }),
		{ status: "ready", library_file_id: "https://cdn/x.png" },
	);
	// The i2v still is only the start frame: back to draft holding it.
	assert.deepEqual(
		productLabItemPatchOnJobDone({ kind: "i2v", tool: "editor_generate_image", result: still }),
		{ status: "draft", library_file_id: "https://cdn/x.png" },
	);
	assert.deepEqual(
		productLabItemPatchOnJobDone({ kind: "images", tool: "editor_generate_image", result: {} }),
		{ status: "failed" },
	);
	assert.deepEqual(
		productLabItemPatchOnJobDone({ kind: "slideshow", tool: "generate_run", result: {} }),
		{ status: "ready" },
	);
	assert.equal(
		productLabItemPatchOnJobDone({ kind: "pdf", tool: "source_transcribe", result: {} }),
		null,
	);
});

test("worker failures count once per failure", () => {
	assert.equal(transcriptAttemptsAfterFailure(null), 1);
	assert.equal(
		transcriptAttemptsAfterFailure({ transcript_status: "processing", transcript_attempts: 3 }),
		4,
	);
	assert.equal(
		transcriptAttemptsAfterFailure({ transcript_status: "queued", transcript_attempts: null }),
		1,
	);
	// A repeat report of a failure already recorded does not count again.
	assert.equal(
		transcriptAttemptsAfterFailure({ transcript_status: "failed", transcript_attempts: 3 }),
		undefined,
	);
});

test("stale sweep skips rows a live job holds", () => {
	const live = new Set([
		transcriptRowKey("library_items", { id: "held", library_id: "p" }) as string,
	]);
	const plan = planStaleTranscriptRows({
		table: "library_items",
		rows: [
			{ id: "held", library_id: "p", transcript_status: "processing", transcript_attempts: 0 },
			{ id: "lost", library_id: "p", transcript_status: "processing", transcript_attempts: 4 },
		],
		liveKeys: live,
		nowIso: NOW,
	});
	assert.equal(plan.length, 1);
	assert.deepEqual(plan[0].match, { id: "lost", library_id: "p" });
	assert.equal(plan[0].status, "processing");
	assert.equal(plan[0].patch.transcript_status, "failed");
	assert.equal(plan[0].patch.transcript_attempts, 5);
	assert.equal(plan[0].patch.transcript_error, STALE_TRANSCRIPT_ERROR);
});

test("job chain follows the stale reaper's retry", () => {
	const jobs = new Map([
		["a", { status: "error", tool: "generate_run", args: { __retryJobId: "b" } }],
		["b", { status: "done", tool: "generate_run", args: {}, result: { ok: true } }],
		["c", { status: "error", tool: "generate_run", args: {} }],
		["d", { status: "paused", tool: "generate_run", args: {} }],
	]);
	assert.deepEqual(resolveJobChain("a", jobs), {
		state: "done",
		tool: "generate_run",
		result: { ok: true },
	});
	assert.equal(resolveJobChain("c", jobs).state, "error");
	assert.equal(resolveJobChain("d", jobs).state, "live");
	assert.equal(resolveJobChain("zz", jobs).state, "missing");
});

/** Minimal PostgREST builder fake: records writes, answers reads from `rows`. */
function fakeSupabase(rows: Record<string, Array<Record<string, unknown>>>) {
	const writes: Array<{ table: string; patch: Record<string, unknown>; filters: string[] }> = [];
	const from = (table: string) => {
		let patch: Record<string, unknown> | null = null;
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		const labels: string[] = [];
		const matching = () => (rows[table] ?? []).filter((r) => filters.every((f) => f(r)));
		const run = () => {
			if (patch) {
				const hit = matching();
				for (const r of hit) Object.assign(r, patch);
				writes.push({ table, patch, filters: labels });
				return { data: hit, error: null };
			}
			return { data: matching(), error: null };
		};
		const b: Record<string, unknown> = {
			select: () => b,
			update: (p: Record<string, unknown>) => {
				patch = p;
				return b;
			},
			eq: (k: string, v: unknown) => {
				filters.push((r) => r[k] === v);
				labels.push(`${k}=${String(v)}`);
				return b;
			},
			in: (k: string, vs: unknown[]) => {
				filters.push((r) => vs.includes(r[k]));
				labels.push(`${k} in ${vs.join("|")}`);
				return b;
			},
			or: () => b,
			maybeSingle: async () => {
				const res = run();
				return { data: res.data[0] ?? null, error: null };
			},
			// biome-ignore lint/suspicious/noThenProperty: mimics the thenable query builder
			then: (resolve: (v: unknown) => void) => resolve(run()),
		};
		return b;
	};
	return { client: { from } as unknown as SupabaseClient, writes, rows };
}

test("syncDomainOnJobEnd never overwrites a finished transcript", async () => {
	const fake = fakeSupabase({
		library_items: [
			{ id: "i1", library_id: "p1", transcript_status: "done", transcript_attempts: 0 },
		],
	});
	await syncDomainOnJobEnd(
		fake.client,
		{ id: "j1", tool: "project_transcribe", user_id: "u", args: { itemId: "i1", projectId: "p1" } },
		{ status: "error", error: "stalled" },
	);
	assert.equal(fake.rows.library_items[0].transcript_status, "done");
	assert.ok(!fake.writes.some((w) => w.table === "library_items"));
});

test("syncDomainOnJobEnd fails an in-flight transcript and its job's items", async () => {
	const fake = fakeSupabase({
		library_items: [{ id: "i1", library_id: "p1", transcript_status: "processing", transcript_attempts: 1 }],
		avatar_generation_segments: [{ id: "s1", job_id: "j2", status: "running" }],
		product_lab_stack_items: [{ id: "x", offer_id: "o", job_id: "j2", status: "generating" }],
		product_lab_offers: [],
	});
	await syncDomainOnJobEnd(
		fake.client,
		{ id: "j2", tool: "project_transcribe", user_id: "u", args: { itemId: "i1", projectId: "p1" } },
		{ status: "error", error: "Cancelled by caller" },
	);
	assert.equal(fake.rows.library_items[0].transcript_status, "failed");
	assert.equal(fake.rows.library_items[0].transcript_attempts, 2);
	assert.equal(fake.rows.avatar_generation_segments[0].status, "failed");
	assert.equal(fake.rows.product_lab_stack_items[0].status, "failed");
});

test("every job-ending path goes through syncDomainOnJobEnd", () => {
	const staleness = read("lib/mcp/job-staleness.ts");
	assert.match(staleness, /finishStaleResolution\(supabase, row, redispatch, error\)/);
	assert.match(staleness, /finishStaleResolution\(supabase, row, resubmit, error\)/);
	// Only when no retry was created: a retry keeps the args and syncs itself.
	assert.match(
		staleness,
		/if \(retryJobId\) \{[\s\S]*?\} else \{\s*await syncDomainOnJobEnd\(/,
	);

	assert.match(read("lib/mcp/job-cancel.ts"), /syncDomainOnJobEnd\(/);

	const handoff = read("app/api/transcribe-handoff/route.ts");
	const drop = handoff.slice(handoff.indexOf('action === "drop"'));
	assert.match(drop.slice(0, 1500), /syncDomainOnJobEnd\([\s\S]*error: LOCAL_DROP_ERROR \}/);

	const worker = read("app/api/worker/jobs/route.ts");
	assert.match(worker, /syncDomainOnJobEnd\(/);
	assert.match(worker, /transcriptSynced: isSaladTranscribeTool/);
	assert.match(worker, /syncProductLabOnJobDone\(/);
	assert.doesNotMatch(worker, /markVisionError|markSegmentError\(/);

	assert.match(read("lib/fleet/upkeep.ts"), /sweepStaleDomainRows\(supabase\)/);

	// Pausing keeps the domain row: the job resumes with it.
	assert.doesNotMatch(read("lib/mcp/job-pause.ts"), /syncDomainOnJobEnd/);
});

test("in-tab clip analysis hands a stopped item back to the queue", () => {
	const runner = read("lib/clip/idle-analysis-runner.ts");
	assert.match(
		runner,
		/if \(controller\.signal\.aborted\) \{[\s\S]*?updateItemStatus\(item\.id, "queued"\)/,
	);
});
