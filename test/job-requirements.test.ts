import assert from "node:assert/strict";
import { test } from "node:test";
import { schemaFunction, schemaRows } from "./helpers/schema-sql";
import { fleetFeatureForJob } from "../lib/job/requirements";
import { MCP_JOB_TOOL_LABELS } from "../lib/mcp/job-labels";
import { FEATURES } from "../lib/plan/grants";

test("every labelled job tool maps to a paid feature on the fleet", () => {
	for (const tool of Object.keys(MCP_JOB_TOOL_LABELS)) {
		assert.ok(FEATURES.includes(fleetFeatureForJob(tool)), tool);
	}
});

test("Comfy, Blender and room bakes need the ComfyUI plan", () => {
	for (const tool of [
		"editor_compose_image",
		"editor_animate_image",
		"editor_animate_scene",
		"editor_generate_mesh",
		"editor_generate_product_mesh",
		"editor_upscale_video",
		"editor_interview",
		"set_generate_room",
		"object_bake_blender",
		"object_edit_mesh",
	]) {
		assert.equal(fleetFeatureForJob(tool), "comfy", tool);
	}
});

test("image generation is Comfy only when it runs on Comfy", () => {
	assert.equal(fleetFeatureForJob("editor_generate_image", { provider: "comfy" }), "comfy");
	assert.equal(fleetFeatureForJob("editor_generate_image", { provider: "chrome" }), "cloud_compute");
	assert.equal(fleetFeatureForJob("editor_generate_image"), "cloud_compute");
});

test("transcription, vision, renders, cloud editing and the director are cloud compute", () => {
	for (const tool of [
		"source_transcribe",
		"project_transcribe",
		"source_index_vision",
		"source_search_vision",
		"media_understand",
		"queue_qc_render",
		"director_ask",
		"generate_run",
		"template_render_video",
		"editor_export_video",
		"editor_add_text",
		"editor_begin",
		"generate_social_meta",
		"clip_generate_ideas",
		"editor_generate_portrait",
	]) {
		assert.equal(fleetFeatureForJob(tool), "cloud_compute", tool);
	}
});

test("campaign transcription is cloud transcription, not Content Rewards", () => {
	// Content Rewards is the preloaded catalog, not a fee on campaigns run in the app.
	assert.equal(fleetFeatureForJob("campaign_transcribe"), "cloud_compute");
});

test("ComfyUI jobs spend one generation credit each, explicit or not", async () => {
	const { trialCreditsForJob } = await import("../lib/job/requirements");
	assert.deepEqual(trialCreditsForJob("editor_compose_image", {}, "j1"), [
		{ bucket: "comfy_generation", ref: "job:j1" },
	]);
});

test("transcription and vision spend credits only when someone asked for them", async () => {
	const { trialCreditsForJob } = await import("../lib/job/requirements");
	const file = { provider: "ghl", fileId: "f1" };
	assert.equal(trialCreditsForJob("source_transcribe", file, "j"), null);
	assert.deepEqual(trialCreditsForJob("source_transcribe", { ...file, __trial: true }, "j"), [
		{ bucket: "cloud_transcribe", ref: "ghl:f1" },
	]);
	assert.equal(trialCreditsForJob("source_index_vision", { files: [file] }, "j"), null);
	// Both vision passes over a file name the same credit, so the second is free.
	const vision = trialCreditsForJob("source_index_vision", { files: [file], __trial: true }, "a");
	const segments = trialCreditsForJob("source_index_segments", { files: [file], __trial: true }, "b");
	assert.deepEqual(vision, segments);
	assert.deepEqual(vision, [{ bucket: "vision_index", ref: "ghl:f1" }]);
	assert.equal(
		trialCreditsForJob("source_transcribe", { ...file, __trial: true, __noTrial: true }, "j"),
		null,
	);
});

test("a director turn spends the video's credit, and a revision credit after the first", async () => {
	const { directorTrialCharges, trialCreditsForJob } = await import("../lib/job/requirements");
	assert.deepEqual(directorTrialCharges("t1", 1), [{ bucket: "director_video", ref: "thread:t1" }]);
	assert.deepEqual(directorTrialCharges("t1", 3), [
		{ bucket: "director_video", ref: "thread:t1" },
		{ bucket: "director_revision", ref: "thread:t1:3", scope: "t1" },
	]);
	assert.equal(trialCreditsForJob("director_ask", {}, "j"), null);
	assert.deepEqual(
		trialCreditsForJob("director_ask", { __directorTrial: { threadId: "t1", turn: 2 } }, "j"),
		directorTrialCharges("t1", 2),
	);
});

test("cloud editing and renders have no trial", async () => {
	const { trialCreditsForJob } = await import("../lib/job/requirements");
	for (const tool of ["editor_add_text", "generate_run", "template_render_video", "generate_social_meta"]) {
		assert.equal(trialCreditsForJob(tool, { __trial: true }, "j"), null, tool);
	}
});

test("an agent is told about the credits its tool may spend", async () => {
	const { TRIAL_BUCKET_FEATURE, TRIAL_BUCKETS, trialBucketForTool } = await import("../lib/job/requirements");
	assert.equal(trialBucketForTool("source_transcribe"), "cloud_transcribe");
	assert.equal(trialBucketForTool("source_index_vision"), "vision_index");
	assert.equal(trialBucketForTool("media_understand"), "vision_index");
	assert.equal(trialBucketForTool("editor_compose_image"), "comfy_generation");
	assert.equal(trialBucketForTool("editor_export_video"), null);
	for (const bucket of TRIAL_BUCKETS) assert.ok(TRIAL_BUCKET_FEATURE[bucket], bucket);
});

test("the upscale chained after a generation never spends a second credit", async () => {
	const { trialCreditsForJob } = await import("../lib/job/requirements");
	assert.equal(trialCreditsForJob("editor_upscale_video", { video: "https://x/y.mp4", __noTrial: true }, "j"), null);
	assert.deepEqual(trialCreditsForJob("editor_upscale_video", { video: "https://x/y.mp4" }, "j"), [
		{ bucket: "comfy_generation", ref: "job:j" },
	]);
});

test("every cloud task draws from one monthly pool of 30 credits; generation and revisions keep their own caps inside it", async () => {
	const { readFileSync } = await import("node:fs");
	const { TRIAL_POOL, TRIAL_POOL_MONTHLY, TRIAL_BUCKETS, trialCreditsForJob } = await import("../lib/job/requirements");
	const { TRIAL_COPY, trialNoteCopy, formatTrialNote, parseTrialNote } = await import("../lib/plan/upgrade-offers");
	const { GUEST_BENEFITS } = await import("../lib/editor/session");
	for (const bucket of TRIAL_BUCKETS) assert.equal(TRIAL_POOL[bucket], "cloud", bucket);
	assert.equal(TRIAL_POOL_MONTHLY, 30);
	assert.equal(TRIAL_COPY.vision_index, "free cloud credits");
	assert.equal(TRIAL_COPY.comfy_generation, "free generations");
	// A vision ask over MCP is one backend task every time, not once per video.
	assert.deepEqual(trialCreditsForJob("media_understand", { __trial: true, videoUrl: "https://x/v.mp4" }, "j9"), [{ bucket: "vision_index", ref: "job:j9" }]);
	assert.equal(trialCreditsForJob("media_understand", { videoUrl: "https://x/v.mp4" }, "j9"), null, "background work never spends");
	assert.match(schemaRows("trial_pool_limits"), /VALUES\n\t\('cloud', 30\) ON CONFLICT/);
	// Each bucket's own cap (bucket, credit_limit, counted_per, pool, …), all in the cloud pool.
	const limits = [...schemaRows("trial_credit_limits").matchAll(/^\t\('(\w+)', (\d+), '\w+', '(\w+)', /gm)].map((m) => [m[1], Number(m[2]), m[3]]);
	assert.deepEqual(
		limits.sort(),
		TRIAL_BUCKETS.map((bucket) => [bucket, bucket === "comfy_generation" || bucket === "director_revision" ? 5 : 30, "cloud"]).sort(),
	);
	assert.match(schemaFunction("trial_cycle_anchor"), /auth\.users a on a\.id = u\.auth_user_id/, "the cycle anchors on the sign-up time");
	assert.match(schemaFunction("trial_cycle_bounds"), /make_interval\(months => v_months\)/, "month arithmetic from the anchor clamps the day");
	const poolUsed = schemaFunction("trial_pool_used");
	assert.match(poolUsed, /u\.created_at >= \(select cycle_start from public\.trial_cycle_bounds\(p_user_id\)\)/, "only this cycle's rows count");
	assert.match(poolUsed, /count\(distinct \(case when l\.file_credit then '' else u\.bucket end, u\.ref_id\)\)/, "the pool counts tasks");
	// The pool still meters an install with a backend, but the Free plan no longer advertises it (2026-12-11).
	for (const line of GUEST_BENEFITS) assert.doesNotMatch(line, /credit/i, line);
	// The note carries the reset day without a colon, and the copy names it when the month is spent.
	const note = parseTrialNote(formatTrialNote({ bucket: "cloud_transcribe", remaining: 0, limit: 30, resetsAt: "2026-11-14T22:26:23.210Z" }));
	assert.deepEqual(note, { bucket: "cloud_transcribe", remaining: 0, limit: 30, resetsAt: "2026-11-14" });
	const spent = trialNoteCopy(note ?? { bucket: "cloud_transcribe", remaining: 0, limit: 30 });
	assert.equal(spent.title, "That was your last free cloud credit this month.");
	// No plan is on sale (lib/plan/tiers.ts UPGRADE_TIERS): the note says where the work runs instead, never a plan.
	assert.match(spent.body, /^They reset on Nov 14\. No plan with cloud processing is sold on this site\. .*your own device/);
	assert.doesNotMatch(spent.body, /\$\d|unmetered/i);
	assert.equal(trialNoteCopy({ bucket: "vision_index", remaining: 29, limit: 30 }).title, "That used 1 of your 30 free cloud credits this month. 29 left.");
	// Action Editor's tier still says what its holders have, though it is no longer sold.
	assert.match(readFileSync("lib/plan/tiers.ts", "utf8"), /"Unmetered cloud processing: transcription, vision search, director videos, and rendering",\s*"Unmetered AI image, video, and 3D generation",\s*"Pipelines and agents keep running/, "Action Editor's holders keep unmetered cloud processing");
	assert.match(readFileSync("lib/plan/tiers.ts", "utf8"), /export const UPGRADE_TIERS: readonly PlanTier\[\] = \[\];/, "nothing is on sale");
});
