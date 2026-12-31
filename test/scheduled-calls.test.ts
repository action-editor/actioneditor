/**
 * Run later: a tool call sent with
 * scheduledFor is kept and made at its time by the sweep, which claims a row
 * once, records the job it started, and marks a row cut off mid-start.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { listToolDescriptors } from "../lib/mcp/registry";
import {
	outcomeOfInvoke,
	parseScheduledFor,
	runDueScheduledCalls,
	runScheduledCall,
	SCHEDULABLE_TOOLS,
	scheduleToolCall,
	SCHEDULED_FOR_ARG,
	takeScheduledFor,
} from "../lib/mcp/scheduled-calls";
import { getTool } from "../lib/mcp/registry";
import {
	cancelScheduledCall,
	editableFields,
	runScheduledCallNow,
	updateScheduledCall,
} from "../lib/mcp/scheduled-calls-edit";
import { linesToList, listToLines } from "../app/(workspace)/workspace/scheduled-call-row";
import type { SupabaseService } from "../lib/mcp/types";
import { validateToolArgs } from "../lib/mcp/validate-args";

const NOW = new Date("2026-12-01T12:00:00Z");

test("scheduledFor needs an offset and a time between a minute and 60 days ahead", () => {
	assert.equal(parseScheduledFor("2026-12-01T15:00:00-05:00", NOW).toISOString(), "2026-12-01T20:00:00.000Z");
	assert.equal(parseScheduledFor("2026-12-02T09:00:00Z", NOW).toISOString(), "2026-12-02T09:00:00.000Z");
	assert.throws(() => parseScheduledFor("2026-12-01T15:00", NOW), /offset/);
	assert.throws(() => parseScheduledFor("tomorrow", NOW), /not a time/);
	assert.throws(() => parseScheduledFor("2026-12-01T12:00:30Z", NOW), /less than a minute/);
	assert.throws(() => parseScheduledFor("2027-03-01T12:00:00Z", NOW), /60 days/);
	assert.throws(() => parseScheduledFor(42, NOW), /ISO 8601/);
});

test("takeScheduledFor splits the time off and leaves the tool's own arguments", () => {
	const { scheduledFor, rest } = takeScheduledFor({ prompt: "a cat", scheduledFor: "x" });
	assert.equal(scheduledFor, "x");
	assert.deepEqual(rest, { prompt: "a cat" });
	const none = takeScheduledFor({ prompt: "a cat" });
	assert.equal(none.scheduledFor, undefined);
});

test("every schedulable tool exists and advertises scheduledFor; others do not", () => {
	for (const name of SCHEDULABLE_TOOLS) assert.ok(getTool(name), `${name} is in the registry`);
	const list = listToolDescriptors({ catalog: "full", includeLivestream: true });
	for (const t of list) {
		const has = Boolean((t.inputSchema.properties as Record<string, unknown> | undefined)?.[SCHEDULED_FOR_ARG]);
		const ownArg = Boolean((getTool(t.name)?.inputSchema.properties as Record<string, unknown> | undefined)?.[SCHEDULED_FOR_ARG]);
		assert.equal(has, SCHEDULABLE_TOOLS.has(t.name) || ownArg, t.name);
		// A tool's own scheduledFor (queue_schedule: when to post) is never taken for Run later.
		if (ownArg) {
			assert.equal(SCHEDULABLE_TOOLS.has(t.name), false, t.name);
			const kept = takeScheduledFor({ id: "q", scheduledFor: "2026-12-02T09:00:00Z" }, getTool(t.name)?.inputSchema);
			assert.equal(kept.scheduledFor, undefined);
			assert.equal(kept.rest.scheduledFor, "2026-12-02T09:00:00Z");
		}
	}
	// An editor tool that edits an open session cannot wait: there is no session later.
	assert.equal(SCHEDULABLE_TOOLS.has("editor_add_text"), false);
	assert.ok(getTool("scheduled_call"));
});

test("an invoke's answer says whether the call started a job, finished, or failed", () => {
	assert.deepEqual(outcomeOfInvoke({ status: 200, body: { result: { status: "running", jobId: "j1" } } }).status, "started");
	assert.equal(outcomeOfInvoke({ status: 200, body: { result: { status: "running", jobId: "j1" } } }).jobId, "j1");
	assert.equal(outcomeOfInvoke({ status: 200, body: { result: { ok: true, ideas: [] } } }).status, "done");
	const failed = outcomeOfInvoke({ status: 200, body: { result: { ok: false, error: "No source" } } });
	assert.equal(failed.status, "error");
	assert.equal(failed.error, "No source");
	assert.equal(outcomeOfInvoke({ status: 400, body: { error: "Invalid arguments" } }).error, "Invalid arguments");
	assert.match(outcomeOfInvoke({ status: 402, body: { upgrade: {} } }).error ?? "", /credits/);
});

/** A small stand-in for the service client: enough of the query builder for the sweep. */
function fakeSupabase(rows: Array<Record<string, unknown>>) {
	const table = rows;
	const builder = (op: "select" | "update", values?: Record<string, unknown>) => {
		const filters: Array<(r: Record<string, unknown>) => boolean> = [];
		let limit = Infinity;
		const run = () => {
			const hit = table.filter((r) => filters.every((f) => f(r)));
			if (op === "update") for (const r of hit) Object.assign(r, values);
			return { data: hit.slice(0, limit).map((r) => ({ ...r })), error: null };
		};
		const b: Record<string, unknown> = {
			eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), b),
			in: (k: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[k])), b),
			maybeSingle: () => Promise.resolve({ data: run().data[0] ?? null, error: null }),
			lt: (k: string, v: string) => (filters.push((r) => String(r[k]) < v), b),
			lte: (k: string, v: string) => (filters.push((r) => String(r[k]) <= v), b),
			order: () => b,
			limit: (n: number) => ((limit = n), b),
			select: () => b,
			then: (resolve: (v: unknown) => void) => resolve(run()),
		};
		return b;
	};
	return {
		from: () => ({
			select: () => builder("select"),
			update: (values: Record<string, unknown>) => builder("update", values),
		}),
	} as unknown as SupabaseService;
}

test("the sweep makes due calls once, records the started job, and marks a stuck start", async () => {
	const rows: Array<Record<string, unknown>> = [
		{ id: "due", user_id: "u", tool: "editor_generate_image", args: { prompt: "a" }, status: "scheduled", scheduled_for: "2026-12-01T11:59:00.000Z" },
		{ id: "later", user_id: "u", tool: "editor_generate_image", args: {}, status: "scheduled", scheduled_for: "2026-12-01T13:00:00.000Z" },
		{ id: "stuck", user_id: "u", tool: "generate_run", args: {}, status: "running", scheduled_for: "2026-12-01T10:00:00.000Z", started_at: "2026-12-01T11:00:00.000Z" },
	];
	const calls: string[] = [];
	const out = await runDueScheduledCalls(
		fakeSupabase(rows),
		async (_u, tool, args) => {
			calls.push(`${tool}:${JSON.stringify(args)}`);
			return { status: 200, body: { result: { status: "running", jobId: "job-1" } } };
		},
		NOW,
	);
	assert.equal(out.due, 1);
	assert.deepEqual(calls, ['editor_generate_image:{"prompt":"a"}']);
	const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
	assert.equal(byId.due.status, "started");
	assert.equal(byId.due.job_id, "job-1");
	assert.equal(byId.later.status, "scheduled");
	assert.equal(byId.stuck.status, "error");

	// A second sweep finds nothing due: the row is not made twice.
	const again = await runDueScheduledCalls(fakeSupabase(rows), async () => ({ status: 200, body: {} }), NOW);
	assert.equal(again.due, 0);
});

test("a call that throws when made is recorded as an error, not left running", async () => {
	const rows: Array<Record<string, unknown>> = [
		{ id: "x", user_id: "u", tool: "narrate", args: {}, status: "scheduled", scheduled_for: "2026-12-01T11:00:00.000Z" },
	];
	await runDueScheduledCalls(
		fakeSupabase(rows),
		async () => {
			throw new Error("No device online");
		},
		NOW,
	);
	assert.equal(rows[0].status, "error");
	assert.equal(rows[0].error, "No device online");
});

test("a Storyline's remaining scenes can wait as one call, in the shape the AI video panel sends", () => {
	const tool = getTool("ai_content_generate_scenes");
	assert.ok(tool);
	assert.ok(SCHEDULABLE_TOOLS.has("ai_content_generate_scenes"));
	const scene = (op: string, sortOrder: number) => ({
		op,
		sortOrder,
		motionPrompt: "walks to the window",
		lines: [{ avatarId: "a1", script: "Hello there", voiceId: "v1" }],
		script: "Hello there",
		speakerAvatarId: "a1",
		avatars: [{ avatarId: "a1", imageUrl: "https://x/a.png" }],
		durationSec: 3,
		// "" is text-to-video on the first scene, not a missing value.
		startFrameUrl: "",
		storylineId: "s1",
		storylineSceneId: `sc${sortOrder}`,
		quality: "standard",
	});
	const ok = validateToolArgs(tool, {
		pipelineId: "p1",
		objects: [],
		scenes: [scene("first", 0), scene("expand", 1), scene("regenerate", 2)],
	});
	assert.equal(ok.ok, true, ok.ok ? "" : ok.problems.join("; "));
	const missing = validateToolArgs(tool, { scenes: [{ op: "expand", sortOrder: 1 }] });
	assert.equal(missing.ok, false);
	assert.equal(validateToolArgs(tool, { scenes: [] }).ok, false);
});

test("From images can wait: the panel's compose body passes ai_content_compose_still's checks", () => {
	const tool = getTool("ai_content_compose_still");
	assert.ok(tool);
	assert.ok(SCHEDULABLE_TOOLS.has("ai_content_compose_still"));
	const ok = validateToolArgs(tool, {
		prompt: "the person from Picture 1 holding the bottle from Picture 2",
		images: ["https://x/1.png", "https://x/2.png"],
		keepScene: true,
		targetWidth: 1024,
		targetHeight: 1024,
		saveTo: { provider: "SharedStorage", folderId: "f1" },
	});
	assert.equal(ok.ok, true, ok.ok ? "" : ok.problems.join("; "));
	assert.equal(validateToolArgs(tool, { prompt: "x", images: [] }).ok, false);
});

test("a paused call is passed over by the sweep and keeps its time", async () => {
	const rows: Array<Record<string, unknown>> = [
		{ id: "held", user_id: "u", tool: "narrate", args: {}, status: "paused", scheduled_for: "2026-12-01T11:00:00.000Z" },
	];
	const out = await runDueScheduledCalls(fakeSupabase(rows), async () => ({ status: 200, body: {} }), NOW);
	assert.equal(out.due, 0);
	assert.equal(rows[0].status, "paused");
	assert.equal(rows[0].scheduled_for, "2026-12-01T11:00:00.000Z");
});

test("pause holds a waiting call; resume needs a time that is still ahead", async () => {
	const ahead = new Date(Date.now() + 3 * 3_600_000).toISOString();
	const past = new Date(Date.now() - 3_600_000).toISOString();
	const rows: Array<Record<string, unknown>> = [
		{ id: "a", user_id: "u", tool: "narrate", args: { text: "hi" }, status: "scheduled", scheduled_for: ahead },
		{ id: "b", user_id: "u", tool: "narrate", args: { text: "hi" }, status: "paused", scheduled_for: past },
		{ id: "c", user_id: "u", tool: "narrate", args: { text: "hi" }, status: "started", scheduled_for: past },
	];
	const db = fakeSupabase(rows);
	assert.equal((await updateScheduledCall(db, "u", "a", { paused: true })).status, "paused");
	assert.equal(rows[0].scheduled_for, ahead, "its time is kept");
	assert.equal((await updateScheduledCall(db, "u", "a", { paused: false })).status, "scheduled");

	// Its time passed while it was paused: resuming would start it at once, so it asks for a time.
	await assert.rejects(updateScheduledCall(db, "u", "b", { paused: false }), /time passed/);
	assert.equal(rows[1].status, "paused");
	const resumed = await updateScheduledCall(db, "u", "b", { paused: false, scheduledFor: ahead });
	assert.equal(resumed.status, "scheduled");
	assert.equal(rows[1].scheduled_for, ahead);

	// A paused call can still be moved while it stays paused, and cancelled.
	await updateScheduledCall(db, "u", "a", { paused: true });
	const later = new Date(Date.now() + 5 * 3_600_000).toISOString();
	assert.equal((await updateScheduledCall(db, "u", "a", { scheduledFor: later })).status, "paused");
	await cancelScheduledCall(db, "u", "a");
	assert.equal(rows[0].status, "cancelled");

	// One that already started cannot be paused.
	await assert.rejects(updateScheduledCall(db, "u", "c", { paused: true }), /already started/);
});

test("Run now makes a paused call", async () => {
	const rows: Array<Record<string, unknown>> = [
		{ id: "p", user_id: "u", tool: "narrate", args: { text: "hi" }, status: "paused", scheduled_for: "2026-12-01T11:00:00.000Z" },
	];
	const ran = await runScheduledCallNow(fakeSupabase(rows), "u", "p", async () => ({
		status: 200,
		body: { result: { status: "running", jobId: "job-9" } },
	}));
	assert.equal(ran.status, "started");
	assert.equal(ran.jobId, "job-9");
});

test("Details can edit every argument: lists one per line, other lists and objects as JSON", () => {
	const still = Object.fromEntries(editableFields("ai_content_compose_still", getTool).map((f) => [f.key, f]));
	assert.equal(still.prompt.type, "text");
	assert.equal(still.images.type, "list");
	assert.equal(still.images.itemType, "string");
	assert.equal(still.saveTo.type, "json");
	assert.equal(still.keepScene.type, "boolean");
	const scenes = Object.fromEntries(editableFields("ai_content_generate_scenes", getTool).map((f) => [f.key, f]));
	assert.equal(scenes.scenes.type, "json");
	// The time is changed with Change time, never as a field.
	for (const name of SCHEDULABLE_TOOLS) {
		assert.ok(!editableFields(name, getTool).some((f) => f.key === SCHEDULED_FOR_ARG), name);
	}

	assert.equal(listToLines(["a", "b"]), "a\nb");
	assert.deepEqual(linesToList(" a \n\n b "), ["a", "b"]);
	assert.deepEqual(linesToList("1\n2.5", "number"), [1, 2.5]);
	assert.equal(linesToList("1\nx", "number"), null);
});

test("run_now from a HighLevel workflow: its signed stamps go on this run only, never into the stored call", async () => {
	const rows: Array<Record<string, unknown>> = [
		{ id: "s1", user_id: "u", tool: "editor_generate_image", args: { prompt: "a" }, status: "scheduled", scheduled_for: "2026-12-01T13:00:00.000Z" },
	];
	const calls: Array<Record<string, unknown>> = [];
	await runScheduledCallNow(
		fakeSupabase(rows),
		"u",
		"s1",
		async (_u, _tool, args) => {
			calls.push(args);
			return { status: 200, body: { result: { status: "running", jobId: "job-1" } } };
		},
		{ __workflowMachine: "stamp" },
	);
	assert.deepEqual(calls, [{ prompt: "a", __workflowMachine: "stamp" }]);
	assert.deepEqual(rows[0].args, { prompt: "a" });

	// The tool hands on only the two workflow stamps (each checked where it is used), nothing else of the caller's.
	const fs = await import("node:fs");
	const src = fs.readFileSync(new URL("../lib/mcp/tools/schedule.ts", import.meta.url), "utf8");
	assert.match(src, /for \(const key of \["__workflowKey", "__workflowMachine", "__workflowSave"\]\) if \(args\[key\] !== undefined\) stamps\[key\] = args\[key\];/);
});

test("a HighLevel workflow's stamp is neither kept with a call nor run from one", async () => {
	const kept: Array<Record<string, unknown>> = [];
	const inserts = {
		from: () => ({
			insert: (row: Record<string, unknown>) => {
				kept.push(row);
				return { select: () => ({ single: async () => ({ data: { id: "s1", scheduled_for: row.scheduled_for }, error: null }) }) };
			},
		}),
	} as unknown as SupabaseService;
	const args = { prompt: "a", __workflowMachine: "copied", scenes: [{ text: "b", __workflowKey: "copied" }] };
	await scheduleToolCall(inserts, { userId: "u", tool: "editor_generate_image", args, at: NOW });
	assert.deepEqual(kept.map((r) => r.args), [{ prompt: "a", scenes: [{ text: "b" }] }]);

	// One that is in a stored call all the same is left out when it runs; the step that runs it brings its own.
	const calls: Array<Record<string, unknown>> = [];
	for (const extraArgs of [undefined, { __workflowMachine: "the step's own" }]) {
		const row = { id: "s1", user_id: "u", tool: "editor_generate_image", args, status: "scheduled", scheduled_for: "2026-12-01T11:00:00.000Z" };
		await runScheduledCall(
			fakeSupabase([row]),
			row,
			async (_u, _tool, sent) => {
				calls.push(sent);
				return { status: 200, body: { result: { status: "running", jobId: "job-1" } } };
			},
			NOW,
			{ extraArgs },
		);
	}
	assert.deepEqual(calls, [
		{ prompt: "a", scenes: [{ text: "b" }] },
		{ prompt: "a", scenes: [{ text: "b" }], __workflowMachine: "the step's own" },
	]);
});

test("a call more than a day late is marked missed, not made; one less late still runs", async () => {
	const rows: Array<Record<string, unknown>> = [
		{ id: "old", user_id: "u", tool: "narrate", args: {}, status: "scheduled", scheduled_for: "2026-11-30T11:59:00.000Z" },
		{ id: "late", user_id: "u", tool: "narrate", args: {}, status: "scheduled", scheduled_for: "2026-11-30T12:01:00.000Z" },
		{ id: "held", user_id: "u", tool: "narrate", args: {}, status: "paused", scheduled_for: "2026-11-01T12:00:00.000Z" },
	];
	let made = 0;
	await runDueScheduledCalls(
		fakeSupabase(rows),
		async () => {
			made += 1;
			return { status: 200, body: { result: { ok: true } } };
		},
		NOW,
	);
	assert.equal(made, 1);
	assert.equal(rows[0].status, "error");
	assert.match(String(rows[0].error), /^Missed/);
	assert.equal(rows[1].status, "done");
	assert.equal(rows[2].status, "paused");
});

test("the upkeep pass makes due calls: there is no cron", async () => {
	const fs = await import("node:fs");
	const src = fs.readFileSync(new URL("../lib/fleet/upkeep.ts", import.meta.url), "utf8");
	assert.match(src, /runDueScheduledCalls\(supabase, runScheduledInUpkeep, new Date\(\), RUN_LATER_PER_PASS\)/);
});
