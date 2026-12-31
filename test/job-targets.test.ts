/**
 * What a finished job writes besides its own row: a scene's take, a review item's check, an avatar, the next step of a
 * pipeline's looks. The job names those in its arguments, which a page or an AI app can send as well, so each is
 * written only where the job's account may write (lib/mcp/job-targets.ts, `jobMayWriteTake` in lib/storyline/access.ts).
 */
import "./helpers/shared-location";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { LOOK } from "../lib/fleet/job-offer";
import { ASK_AGAIN } from "../lib/supabase/ask-again";
import { callRoute, type DbRow, restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";

process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.GHL_SHARED_SECRET = "job-targets-test-secret";

const ANA = "user-ana";
const BEN = "user-ben";
const JOB = "11111111-1111-4111-8111-111111111111";
const VIDEO = "https://files.test/scene.mp4";
const now = () => new Date().toISOString();
// The host's hold on work that runs after a reply (src/web/http.ts `after`): it is over before a test looks.
const afterReply: Array<Promise<unknown>> = [];
(globalThis as Record<symbol, unknown>)[Symbol.for("@vercel/request-context")] = { get: () => ({ waitUntil: (work: Promise<unknown>) => afterReply.push(work) }) };

type Tables = Record<string, DbRow[]>;
let tables: Tables;
beforeEach(() => {
	ASK_AGAIN.afterMs = [0, 0];
	LOOK.afterMs = 0;
	tables = {
		// Ana's own machine.
		worker_instances: [{ instance_id: "gpu-ana", provider: "own_gpu", dedicated_user_id: ANA, control_token: "tok-ana" }],
		avatar_generations: [
			{ id: "gen-ana", user_id: ANA, storyline_id: null },
			{ id: "gen-ben", user_id: BEN, storyline_id: null },
			{ id: "gen-shared", user_id: BEN, storyline_id: "story-1" },
		],
		avatar_generation_segments: ["ana", "ben", "shared"].map((of) => ({ id: `take-${of}`, generation_id: `gen-${of}`, job_id: null, status: "running", output_url: null })),
		user_storylines: [{ id: "story-1", user_id: BEN }],
		storyline_shares: [{ storyline_id: "story-1", user_id: ANA, role: "editor" }],
		pipeline_configs: [
			{ id: "pipe-ana", user_id: ANA, generation_settings: {} },
			{ id: "pipe-ben", user_id: BEN, generation_settings: {} },
			{ id: "pipe-seen", user_id: BEN, generation_settings: {} },
		],
		pipeline_shares: [{ pipeline_id: "pipe-seen", user_id: ANA, role: "viewer" }],
		pipeline_queue: [
			{ id: "clip-ana", user_id: ANA, pipeline_id: "pipe-ana", qc: null },
			{ id: "clip-ben", user_id: BEN, pipeline_id: "pipe-ben", qc: null },
			{ id: "clip-seen", user_id: BEN, pipeline_id: "pipe-seen", qc: null },
		],
		user_avatars: [
			{ id: "avatar-ana", user_id: ANA, name: "Ana", source_images: [{ url: "https://files.test/ana.jpg" }], appearance_description: null },
			{ id: "avatar-ben", user_id: BEN, name: "Ben", source_images: [{ url: "https://files.test/ben.jpg" }], appearance_description: null },
		],
		avatar_shares: [],
	};
});

/** Ana's machine reports her job finished (or failed). */
async function report(tool: string, args: DbRow, body: DbRow) {
	const { PATCH } = await import("../app/api/worker/jobs/route");
	tables.mcp_jobs = [{ id: JOB, user_id: ANA, tool, status: "running", args: { ...args, __instanceId: "gpu-ana" }, attempts: 0, instance_id: "gpu-ana", claimed_by: "gpu-ana", created_at: now(), updated_at: now(), started_at: now(), progress: null }];
	restDatabase(tables);
	const answer = await callRoute(PATCH, "/api/worker/jobs", { method: "PATCH", headers: { authorization: "Bearer tok-ana" }, body: { jobId: JOB, instance_id: "gpu-ana", ...body } });
	await Promise.all(afterReply.splice(0));
	assert.deepEqual([answer.status, answer.json.skipped ?? false], [200, false], JSON.stringify(answer.json));
}
/** Ana's own page does. */
async function reportFromPage(tool: string, args: DbRow, body: DbRow) {
	const { PATCH } = await import("../app/api/mcp/jobs/route");
	tables.mcp_jobs = [{ id: JOB, user_id: ANA, tool, status: "running", args, attempts: 0, instance_id: null, created_at: now(), updated_at: now(), started_at: now(), progress: null }];
	restDatabase(tables);
	const answer = await callRoute(PATCH, "/api/mcp/jobs", { userId: ANA, method: "PATCH", body: { jobId: JOB, ...body } });
	await Promise.all(afterReply.splice(0));
	assert.equal(answer.status, 200, JSON.stringify(answer.json));
}
const row = (table: string, id: string) => tables[table].find((r) => r.id === id) as DbRow;
const scene = (take: string) => ({ __aiContentSegmentId: take, seed: 7 });

test("a scene a machine made is written on its own account's take, and on one in a storyline shared to edit", async () => {
	for (const [take, written] of [["take-ana", true], ["take-shared", true], ["take-ben", false]] as const) {
		await report("editor_animate_scene", scene(take), { status: "done", result: { url: VIDEO } });
		const { status, output_url } = row("avatar_generation_segments", take);
		assert.deepEqual([status, output_url], written ? ["done", VIDEO] : ["running", null], take);
	}
});

test("the take the site put the job on is written, whoever started it", async () => {
	row("avatar_generation_segments", "take-ben").job_id = JOB;
	await report("editor_animate_scene", scene("take-ben"), { status: "done", result: { url: VIDEO } });
	assert.equal(row("avatar_generation_segments", "take-ben").output_url, VIDEO);
});

test("a job that failed fails no take of another account", async () => {
	for (const [take, status] of [["take-ana", "failed"], ["take-ben", "running"]] as const) {
		await report("editor_animate_scene", scene(take), { status: "error", error: "out of memory" });
		assert.equal(row("avatar_generation_segments", take).status, status, take);
	}
});

test("a check's verdict goes on a video its account may open, from a machine and from a page", async () => {
	const verdict = { status: "done", result: { verdict: { pass: true, issues: [] }, frames: [] } };
	for (const send of [report, reportFromPage]) {
		for (const [clip, written] of [["clip-ana", true], ["clip-seen", true], ["clip-ben", false]] as const) {
			row("pipeline_queue", clip).qc = null;
			await send("queue_qc_render", { queueItemId: clip }, verdict);
			assert.equal(Boolean(row("pipeline_queue", clip).qc), written, `${send.name}: ${clip}`);
		}
	}
});

test("a description is written on the account's own avatar only", async () => {
	const seen = { status: "done", result: { structured: { answer: "A tall person with short grey hair, wearing a blue shirt." } } };
	for (const [avatar, written] of [["avatar-ana", true], ["avatar-ben", false]] as const) {
		await report("media_understand", { mode: "ask", images: ["https://files.test/x.jpg"], __avatarAppearanceFor: avatar }, seen);
		assert.equal(Boolean(row("user_avatars", avatar).appearance_description), written, avatar);
	}
});

test("on a shared pipeline, an avatar one of its editors put there is described in the owner's run, and no other", async () => {
	const { enqueueAvatarLooksInspect } = await import("../lib/avatar/looks");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const settings = { avatars: { avatarIds: ["avatar-ben"] } };
	const ben = (role: string) => ({ pipeline_id: "pipe-ana", user_id: BEN, role });
	const cases: Array<[string, DbRow, DbRow[], boolean]> = [
		["Ben edits it and his avatar is on it", settings, [ben("editor")], true],
		["Ben may only look at it", settings, [ben("viewer")], false],
		["Ben is not on it", settings, [], false],
		["his avatar is not on it", {}, [ben("editor")], false],
	];
	for (const [what, generation_settings, shares, written] of cases) {
		row("pipeline_configs", "pipe-ana").generation_settings = generation_settings;
		tables.pipeline_shares = shares;
		Object.assign(row("user_avatars", "avatar-ben"), { source_images: [{ url: "https://files.test/ben.jpg" }], appearance_description: null });
		tables.mcp_jobs = [];
		restDatabase(tables);
		const then = { step: "appearance", userId: ANA, pipelineId: "pipe-ana", avatarId: "avatar-ben" };
		await enqueueAvatarLooksInspect({ supabase: getServiceSupabase() as never, userId: ANA, avatarId: "avatar-ben", limit: 8, pipelineId: "pipe-ana", after: { __looksThen: then } });
		const [{ __looksThen, ...look }] = tables.mcp_jobs.map((j) => j.args as DbRow);
		assert.deepEqual(__looksThen, then);
		// The tags, from a still that is not the last one; then the description, which names its pipeline in the next step.
		await report("media_understand", look, { status: "done", result: { structured: { answer: '{"top":"shirt","topColor":"blue"}' } } });
		assert.equal((row("user_avatars", "avatar-ben").source_images as DbRow[])[0].top, written ? "shirt" : undefined, `${what}: tags`);
		await report("media_understand", { mode: "ask", images: ["https://files.test/ben.jpg"], __avatarAppearanceFor: "avatar-ben", __looksThen: then }, { status: "done", result: { structured: { answer: "A tall person with short grey hair, wearing a blue shirt." } } });
		assert.equal(Boolean(row("user_avatars", "avatar-ben").appearance_description), written, `${what}: description`);
		assert.equal(tables.mcp_jobs.some((j) => j.id !== JOB), written, `${what}: next step`);
	}
});

test("a check that could not be read is not a no: it is asked again", async () => {
	const failFirst = (table: string) => {
		const answer = globalThis.fetch;
		let left = 1;
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			if (left > 0 && url.includes(`/rest/v1/${table}?`)) {
				left--;
				return Response.json({ message: "upstream connect error" }, { status: 503 });
			}
			return answer(input, init);
		}) as typeof fetch;
	};
	const { jobMayWriteTake } = await import("../lib/storyline/access");
	const { withOwnTargets } = await import("../lib/mcp/job-targets");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	for (const table of ["avatar_generation_segments", "avatar_generations"]) {
		restDatabase(tables);
		failFirst(table);
		assert.equal(await jobMayWriteTake(getServiceSupabase() as never, "take-ana", { userId: ANA }), true, table);
	}
	for (const [table, args] of [["pipeline_queue", { queueItemId: "clip-ana" }], ["user_avatars", { __avatarAppearanceFor: "avatar-ana" }]] as const) {
		restDatabase(tables);
		failFirst(table);
		assert.deepEqual(await withOwnTargets(getServiceSupabase() as never, { id: JOB, userId: ANA, args }), args, table);
	}
});

test("no next step is queued for another person, or on a pipeline the account may not change", async () => {
	const next = async (then: DbRow) => {
		await report("media_understand", { mode: "ask", images: ["https://files.test/x.jpg"], __looksThen: { step: "appearance", ...then } }, { status: "done", result: {} });
		return tables.mcp_jobs.filter((j) => j.id !== JOB).map((j) => j.user_id);
	};
	assert.deepEqual(await next({ userId: ANA, pipelineId: "pipe-ana", avatarId: "avatar-ana" }), [ANA], "her own");
	assert.deepEqual(await next({ userId: BEN, pipelineId: "pipe-ben", avatarId: "avatar-ben" }), [], "in another person's name");
	assert.deepEqual(await next({ userId: ANA, pipelineId: "pipe-ben", avatarId: "avatar-ana" }), [], "on another person's pipeline");
	assert.deepEqual(await next({ userId: ANA, pipelineId: "pipe-seen", avatarId: "avatar-ana" }), [], "on one she may only look at");
});

test("clip ideas and stills are saved on a pipeline the account may change", async () => {
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const { applyClipIdeasFromJob } = await import("../lib/pipeline/agent/apply-clip-ideas");
	const { applyStillsFromJob } = await import("../lib/pipeline/agent/apply-stills");
	const group = { id: "g1", name: "Slides", componentScenes: [{ id: "s1", values: {}, expand: { plannedSlides: [{ heading: "A door" }] }, motion: {} }] };
	for (const p of tables.pipeline_configs) p.generation_settings = { bulkGenerate: { groups: [group] } };
	restDatabase(tables);
	const supabase = getServiceSupabase() as never;
	const from = (pipelineId: string) => ({
		supabase,
		userId: ANA,
		args: { pipelineId, groupId: "g1", provider: "HighLevel", fileId: "f1" },
		result: { ideas: [{ title: "A door", start_sec: 0, end_sec: 12, text: "It opens" }], url: "https://files.test/still.jpg" },
	});
	for (const [pipeline, saved] of [["pipe-ana", true], ["pipe-ben", false], ["pipe-seen", false]] as const) {
		const before = JSON.stringify(row("pipeline_configs", pipeline));
		assert.equal((await applyStillsFromJob(from(pipeline))).applied, saved, pipeline);
		assert.equal((await applyClipIdeasFromJob(from(pipeline))).applied, saved, pipeline);
		assert.equal(JSON.stringify(row("pipeline_configs", pipeline)) !== before, saved, pipeline);
	}
});
