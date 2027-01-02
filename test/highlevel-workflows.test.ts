/**
 * HighLevel workflow triggers and actions:
 * the catalog, subscriptions, which rows make which events, filters, limits,
 * how an action's form becomes tool calls, and the action handler's answers.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACTIONS, PLATFORM_CHOICES, TRIGGERS } from "../integrations/highlevel-workflows/catalog";
import {

	ActionInputError,
	actionOutput,
	approvalEvent,
	classifyInvoke,
	effectiveLimits,
	feedItemEvent,
	isHighLevelTargetUrl,
	jobEvent,
	limitRefusal,
	matchesFilters,
	monthStart,
	parseActionCall,
	parseSubscriptionChange,
	planEvents,
	planToolSteps,
	type QueueRow,
	queueRowEvents,
	readFileUrl,
	rejectionEvent,
	secretMatches,
	sourceRef,
	storageEvent,
	upcomingEvent,
} from "../integrations/highlevel-workflows/logic";
import { normalizePlatform } from "../lib/posting/types";
import { fakeRest } from "./helpers/fake-rest";
import { fakeTables } from "./helpers/fake-tables";

// Workflow actions sign their job stamps with this (lib/fleet/workflow-stamp.ts).
process.env.GHL_WORKFLOW_ACTION_SECRET ??= "workflow-secret-for-tests";

const SPECIAL_ACTIONS = new Set(["add_source", "generate_clip_ideas", "post_video", "account_status"]);

test("catalog: 11 triggers and 11 actions, unique keys, filters name sample fields", () => {
	assert.equal(TRIGGERS.length, 11);
	assert.equal(ACTIONS.length, 11);
	assert.equal(new Set(TRIGGERS.map((t) => t.key)).size, 11);
	assert.equal(new Set(ACTIONS.map((a) => a.key)).size, 11);
	for (const t of TRIGGERS) {
		assert.equal(t.sample.event, t.key, `${t.key} sample event`);
		for (const f of t.filters) assert.ok(f.field in t.sample, `${t.key} filter ${f.field} is in its sample`);
		assert.ok(t.filters.filter((f) => f.type === "dynamic").length <= 1, `${t.key}: one dynamic filter at most`);
	}
});

test("catalog: what later steps can use is in the sample, each under one name, and every step has a field", () => {
	const usable = (v: unknown) => (Array.isArray(v) ? v.length > 0 : ["string", "number", "boolean"].includes(typeof v));
	for (const entry of [...TRIGGERS, ...ACTIONS]) {
		const names = Object.values(entry.variables);
		assert.ok(names.length > 0, entry.key);
		assert.equal(new Set(names).size, names.length, `${entry.key}: a name for one value`);
		for (const field of Object.keys(entry.variables)) {
			if (!("fields" in entry && field === "reason")) assert.ok(usable(entry.sample[field]), `${entry.key}.${field} is a value HighLevel takes`);
		}
	}
	// HighLevel's portal takes no step for review that has none.
	for (const a of ACTIONS) assert.ok(a.fields.length > 0, a.key);
});

test("catalog: a fire carries every value its trigger promises to later steps", () => {
	const job = (tool: string, result: Record<string, unknown>) =>
		jobEvent({ id: "j1", user_id: "u1", tool, status: "done", args: {}, result, error: null, finished_at: null, updated_at: "2026-12-11T09:00:00.000Z" });
	const now = new Date("2026-12-11T09:00:00.000Z");
	const fired = [
		...queueRowEvents(queueRow({})),
		rejectionEvent(queueRow({}), "", now),
		approvalEvent(queueRow({}), "", now),
		...queueRowEvents(queueRow({ status: "posted", post_result: { results: [{ accountId: "a1", ok: true }] } })),
		...queueRowEvents(queueRow({ status: "failed", post_result: { results: [{ accountId: "a1", ok: false }] } })),
		upcomingEvent({ id: "q1", user_id: "u1", status: "scheduled", scheduled_for: "2026-12-11T09:10:00.000Z", clip_title: null, preview_link: null }, now),
		job("template_render_video", {}),
		job("clip_generate_ideas", {}),
		job("source_transcribe", {}),
		feedItemEvent({ id: "i1", feed_id: "f1", title: null, item_url: null, published_at: null, body_text: null, created_at: "2026-12-11T09:00:00.000Z" }, { user_id: "u1", title: null, url: "https://f.test" }),
		storageEvent("u1", 90, 100, now),
		...planEvents({ id: "s1", user_id: "u1", product_id: "STARTER", status: "cancelled", current_period_end: null, started_at: null, cancelled_at: null, reminder_period_end: null, reminder_days: null, updated_at: "2026-12-11T09:00:00.000Z" }),
	].filter((e) => e !== null);
	assert.deepEqual([...new Set(fired.map((e) => e.trigger))].sort(), TRIGGERS.map((t) => t.key).sort());
	// Filled in by the sweep for every event, and for a review.
	const later = new Set(["accountEmail", "pipelineName"]);
	for (const e of fired) {
		for (const field of Object.keys(TRIGGERS.find((t) => t.key === e.trigger)?.variables ?? {})) assert.ok(later.has(field) || field in e.payload, `${e.trigger}.${field}`);
	}
});

test("catalog: every action is either a plain mapping or handled specially", () => {
	const minimal: Record<string, Record<string, unknown>> = {
		render_template: { templateId: "t" },
		generate_pipeline_videos: { pipelineId: "p" },
		review_video: { videoId: "v", decision: "approve" },
		write_social_copy: { videoId: "v" },
		narrate: { text: "Hello" },
		translate: { text: "Hello", languages: ["es"] },
		run_saved_call: { scheduledId: "s" },
	};
	for (const a of ACTIONS) {
		if (SPECIAL_ACTIONS.has(a.key)) continue;
		assert.ok(minimal[a.key], `${a.key} has a test input`);
		assert.ok(planToolSteps(a.key, minimal[a.key]).length >= 1, a.key);
	}
});

test("the secret header must match exactly", () => {
	assert.equal(secretMatches("abc", "abc"), true);
	assert.equal(secretMatches("abd", "abc"), false);
	assert.equal(secretMatches("abc", undefined), false);
	assert.equal(secretMatches(null, "abc"), false);
	assert.equal(secretMatches("ab", "abc"), false);
});

test("subscription webhook: created, deleted, and what is not one", () => {
	const created = parseSubscriptionChange({
		triggerData: {
			id: "sub1",
			key: "post_published",
			eventType: "CREATED",
			targetUrl: "https://services.leadconnectorhq.com/workflows-marketplace/triggers/execute/abc/def",
			filters: [{ field: "platform", id: "f1", operator: "==", title: "Platform", type: "select", value: "tiktok" }],
		},
		meta: { key: "post_published", version: "1" },
		extras: { locationId: "loc1", workflowId: "wf1", companyId: "co1" },
	});
	assert.deepEqual(created, {
		eventType: "CREATED",
		subscriptionId: "sub1",
		triggerKey: "post_published",
		targetUrl: "https://services.leadconnectorhq.com/workflows-marketplace/triggers/execute/abc/def",
		filters: [{ field: "platform", operator: "==", value: "tiktok" }],
		locationId: "loc1",
		companyId: "co1",
		workflowId: "wf1",
	});
	const deleted = parseSubscriptionChange({ triggerData: { id: "sub1", key: "post_published", eventType: "DELETED" }, extras: { locationId: "loc1" } });
	assert.equal(deleted?.eventType, "DELETED");
	assert.equal(parseSubscriptionChange({ triggerData: { id: "s", key: "k", eventType: "CREATED" }, extras: { locationId: "l" } }), null, "no targetUrl");
	assert.equal(parseSubscriptionChange({ triggerData: { id: "s", key: "k", eventType: "MOVED", targetUrl: "https://x" }, extras: { locationId: "l" } }), null);
	assert.equal(parseSubscriptionChange("nope"), null);
});

test("fires only go to HighLevel's own https addresses", () => {
	assert.equal(isHighLevelTargetUrl("https://services.leadconnectorhq.com/workflows-marketplace/triggers/execute/a/b"), true);
	assert.equal(isHighLevelTargetUrl("https://backend.leadconnectorhq.com/x"), true);
	assert.equal(isHighLevelTargetUrl("http://services.leadconnectorhq.com/x"), false);
	assert.equal(isHighLevelTargetUrl("https://leadconnectorhq.com.evil.example/x"), false);
	assert.equal(isHighLevelTargetUrl("https://169.254.169.254/latest"), false);
	assert.equal(isHighLevelTargetUrl("not a url"), false);
});

test("filters: empty passes, lists match any, != excludes", () => {
	const p = { platform: "tiktok", pipelineId: "p1" };
	assert.equal(matchesFilters([], p), true);
	assert.equal(matchesFilters([{ field: "platform", operator: "==", value: "" }], p), true);
	assert.equal(matchesFilters([{ field: "platform", operator: "==", value: "tiktok" }], p), true);
	assert.equal(matchesFilters([{ field: "platform", operator: "==", value: ["youtube", "tiktok"] }], p), true);
	assert.equal(matchesFilters([{ field: "platform", operator: "==", value: "youtube" }], p), false);
	assert.equal(matchesFilters([{ field: "platform", operator: "!=", value: "tiktok" }], p), false);
	assert.equal(
		matchesFilters(
			[
				{ field: "platform", operator: "==", value: "tiktok" },
				{ field: "pipelineId", operator: "==", value: "p2" },
			],
			p,
		),
		false,
	);
	// An account is stored under one name for its platform, which need not be the choice's.
	for (const { label, value } of PLATFORM_CHOICES) {
		assert.equal(matchesFilters([{ field: "platform", operator: "==", value: [value] }], { platform: normalizePlatform(value) }), true, label);
	}
	assert.equal(matchesFilters([{ field: "platform", operator: "!=", value: "google" }], { platform: "google_business" }), false);
	assert.equal(matchesFilters([{ field: "platform", operator: "==", value: "google" }], { platform: "tiktok" }), false);
});

const queueRow = (over: Partial<QueueRow>): QueueRow => ({
	id: "q1",
	user_id: "u1",
	status: "reviewing",
	pipeline_id: "p1",
	template_id: "t1",
	clip_title: "Hook",
	start_sec: 10,
	end_sec: 52,
	preview_link: "https://example.com/p",
	trimmed_video_url: null,
	scheduled_for: null,
	social_meta: { general: { description: "Caption here" } },
	post_result: null,
	error: null,
	updated_at: "2026-12-11T09:00:00.000Z",
	...over,
});

test("queue rows: review, posts and failures", () => {
	const [review] = queueRowEvents(queueRow({}));
	assert.equal(review.trigger, "video_ready_for_review");
	assert.equal(review.dedupe, "video_ready_for_review:q1");
	assert.equal(review.payload.durationSec, 42);
	assert.equal(review.payload.previewUrl, "https://example.com/p");

	// What a row says once it was approved does not say who decided, or whether anybody did.
	for (const status of ["approved", "scheduled"]) assert.deepEqual(queueRowEvents(queueRow({ status })), []);

	const posted = queueRowEvents(
		queueRow({
			status: "posted",
			post_result: {
				results: [
					{ accountId: "a1", platform: "tiktok", ok: true, postId: "x" },
					{ accountId: "a2", platform: "youtube", ok: false, error: "nope" },
				],
			},
		}),
	);
	assert.equal(posted.length, 1);
	assert.equal(posted[0].trigger, "post_published");
	assert.equal(posted[0].payload.platform, "tiktok");
	assert.equal(posted[0].payload.caption, "Caption here");

	const failed = queueRowEvents(queueRow({ status: "failed", error: "Token expired", post_result: null }));
	assert.equal(failed.length, 1);
	assert.equal(failed[0].trigger, "post_failed");
	assert.equal(failed[0].payload.error, "Token expired");
	const [refused] = queueRowEvents(queueRow({ status: "failed", post_result: { results: [{ accountId: "a2", platform: "youtube", ok: false, error: "nope" }] } }));
	assert.equal(refused.payload.accountId, "a2", "which account it was: the sweep finds its name by this");

	assert.deepEqual(queueRowEvents(queueRow({ status: "pending" })), []);
});

test("a decision fires only for a video that was still waiting", () => {
	const now = new Date("2026-12-11T10:00:00Z");
	const row = { id: "q1", user_id: "u1", status: "reviewing", clip_title: "Hook", pipeline_id: "p1" };
	const said = { videoId: "q1", title: "Hook", pipelineId: "p1", decidedBy: "me@example.com" };
	const rejected = rejectionEvent(row, "me@example.com", now);
	const approved = approvalEvent(row, "me@example.com", now);
	for (const [e, decision] of [[rejected, "rejected"], [approved, "approved"]] as const) {
		assert.equal(e?.trigger, "video_reviewed");
		assert.deepEqual({ ...e?.payload, ...said, decision }, e?.payload, decision);
	}
	assert.notEqual(rejected?.dedupe, approved?.dedupe);
	assert.equal(rejectionEvent({ ...row, status: "posted" }, "", now), null);
	for (const status of ["approved", "scheduled", "posting", "posted"]) assert.equal(approvalEvent({ ...row, status }, "", now), null, status);
	// Its post failed, which was approved; its render failed, which nobody saw.
	assert.equal(approvalEvent({ ...row, status: "failed", post_result: { results: [] } }, "", now), null);
	assert.ok(approvalEvent({ ...row, status: "failed", post_result: null }, "", now));
});

test("upcoming posts fire in the smallest window the time left falls in", () => {
	const now = new Date("2026-12-11T10:00:00Z");
	const at = (min: number) => new Date(now.getTime() + min * 60_000).toISOString();
	const row = (min: number) => ({ id: "q1", user_id: "u1", status: "scheduled", scheduled_for: at(min), clip_title: "Hook", preview_link: null, platforms: ["instagram"] });
	assert.equal(upcomingEvent(row(10), now)?.payload.minutesBefore, "15");
	assert.equal(upcomingEvent(row(45), now)?.payload.minutesBefore, "60");
	assert.equal(upcomingEvent(row(600), now)?.payload.minutesBefore, "1440");
	assert.equal(upcomingEvent(row(3000), now), null);
	assert.equal(upcomingEvent(row(-5), now), null);
	assert.equal(upcomingEvent({ ...row(10), status: "approved" }, now), null);
	assert.equal(upcomingEvent(row(10), now)?.payload.platform, "instagram");
});

test("finished jobs: renders, clip ideas and transcripts", () => {
	const base = { id: "j1", user_id: "u1", args: { templateId: "t1" }, error: null, finished_at: "2026-12-11T09:00:00Z", updated_at: "2026-12-11T09:00:00Z" };
	const done = jobEvent({ ...base, tool: "template_render_video", status: "done", result: { videoUrl: "https://cdn/x.mp4", durationSec: 30 } });
	assert.equal(done?.trigger, "render_finished");
	assert.equal(done?.payload.fileUrl, "https://cdn/x.mp4");
	assert.equal(done?.payload.format, "video");
	const failed = jobEvent({ ...base, tool: "template_render_gif", status: "error", result: null, error: "No tab" });
	assert.equal(failed?.payload.status, "failed");
	assert.equal(failed?.payload.error, "No tab");
	const ideas = jobEvent({
		...base,
		tool: "clip_generate_ideas",
		status: "done",
		args: { fileId: "f1" },
		result: { ideas: [{ title: "A", start: 1, end: 9, score: 0.9 }] },
	});
	assert.equal(ideas?.payload.count, 1);
	assert.deepEqual((ideas?.payload.ideas as unknown[])[0], { title: "A", startSec: 1, endSec: 9, score: 0.9 });
	assert.equal(jobEvent({ ...base, tool: "clip_generate_ideas", status: "error", result: null }), null, "failed ideas fire nothing");
	const tr = jobEvent({ ...base, tool: "source_transcribe", status: "done", args: { fileId: "f1", name: "Ep 1" }, result: { wordCount: 10, durationSec: 5, textPreview: "hi" } });
	assert.equal(tr?.trigger, "source_transcribed");
	assert.equal(tr?.payload.title, "Ep 1");
	assert.equal(jobEvent({ ...base, tool: "template_render_video", status: "running", result: null }), null);
});

test("file addresses are found under several names", () => {
	assert.equal(readFileUrl({ gifUrl: "g" }), "g");
	assert.equal(readFileUrl({ previews: [{ audioUrl: "a" }] }), "a");
	assert.equal(readFileUrl(null), "");
});

test("plan rows: started, renewed, failed payments, cancelled, ending", () => {
	const row = {
		id: "s1",
		user_id: "u1",
		product_id: "STARTER",
		status: "active",
		current_period_end: "2027-01-11T00:00:00Z",
		started_at: "2026-12-11T09:00:00Z",
		cancelled_at: null,
		reminder_period_end: null,
		reminder_days: null,
		updated_at: "2026-12-11T09:01:00Z",
	};
	assert.equal(planEvents(row)[0].payload.change, "started");
	assert.equal(planEvents({ ...row, started_at: "2026-10-01T00:00:00Z" })[0].payload.change, "renewed");
	assert.equal(planEvents({ ...row, status: "past_due" })[0].payload.change, "payment_failed");
	assert.equal(planEvents({ ...row, status: "cancelled" })[0].payload.change, "cancelled");
	const ending = planEvents({ ...row, reminder_days: 3, reminder_period_end: "2027-01-11T00:00:00Z" });
	assert.deepEqual(
		ending.map((e) => e.payload.change),
		["started", "ending"],
	);
});

test("storage: 80% and 95%, once a month each", () => {
	const now = new Date("2026-12-11T10:00:00Z");
	assert.equal(storageEvent("u1", 79, 100, now), null);
	assert.equal(storageEvent("u1", 80, 100, now)?.payload.level, "80");
	assert.equal(storageEvent("u1", 97, 100, now)?.payload.level, "95");
	assert.equal(storageEvent("u1", 97, 100, now)?.dedupe, "storage_threshold:u1:95:2026-12");
	assert.equal(storageEvent("u1", 5, 0, now), null);
});

test("limits: the agency's rows win; totals and per-account shares", () => {
	const at = { companyId: "co1", locationId: "loc1", userId: "u1" };
	assert.deepEqual(effectiveLimits([], at), { location: null, user: null });
	const rows = [
		{ company_id: null, location_id: "loc1", user_id: null, monthly_runs: 100 },
		{ company_id: null, location_id: "loc1", user_id: "u1", monthly_runs: 10 },
	];
	assert.deepEqual(effectiveLimits(rows, at), { location: 100, user: 10 });
	const withAgency = [...rows, { company_id: "co1", location_id: null, user_id: null, monthly_runs: 50 }];
	assert.deepEqual(effectiveLimits(withAgency, at), { location: 50, user: 10 });
	assert.equal(limitRefusal({ location: 50, user: 10 }, { location: 49, user: 9 }), null);
	assert.match(limitRefusal({ location: 50, user: 10 }, { location: 50, user: 0 }) ?? "", /location's limit of 50/);
	assert.match(limitRefusal({ location: null, user: 10 }, { location: 900, user: 10 }) ?? "", /account's limit of 10/);
	assert.equal(monthStart(new Date("2026-12-11T10:00:00Z")), "2026-12-01T00:00:00.000Z");
});

test("action forms become tool calls", () => {
	assert.deepEqual(planToolSteps("render_template", { templateId: "t1" }), [{ tool: "template_render_video", args: { templateId: "t1" } }]);
	assert.deepEqual(planToolSteps("render_template", { templateId: "t1", format: "gif", quality: "720p" }), [
		{ tool: "template_render_gif", args: { templateId: "t1", quality: "720p" } },
	]);
	assert.equal(planToolSteps("render_template", { templateId: "t1", format: "png" })[0].tool, "template_render_image");
	assert.deepEqual(planToolSteps("generate_pipeline_videos", { pipelineId: "p", count: "3" })[0].args, { pipelineId: "p", mode: "range", fromRow: 1, toRow: 3 });
	assert.deepEqual(planToolSteps("generate_pipeline_videos", { pipelineId: "p" })[0].args, { pipelineId: "p", mode: "all" });
	assert.deepEqual(planToolSteps("review_video", { videoId: "v", decision: "Reject" }), [{ tool: "queue_reject", args: { id: "v" } }]);
	assert.deepEqual(planToolSteps("review_video", { videoId: "v", decision: "approve", accountIds: "a1, a2" }), [
		{ tool: "queue_approve", args: { id: "v", accountIds: ["a1", "a2"], userApproved: true } },
	]);
	assert.equal((planToolSteps("narrate", { text: "x".repeat(900) })[0].args.text as string).length, 400);
	// The Voice field is optional and the tool speaks only with a voice it is given: the app's default goes with it.
	assert.equal(planToolSteps("narrate", { text: "Hi" })[0].args.voiceId, "af_heart");
	assert.deepEqual(planToolSteps("narrate", { text: "Hi", voiceId: "clone:abc", speed: "1.2" })[0].args, { text: "Hi", voiceId: "clone:abc", speed: 1.2 });
	assert.deepEqual(
		planToolSteps("translate", { text: "Hi", languages: [{ value: "es" }, { value: "fr" }] }).map((s) => s.args.target),
		["es", "fr"],
	);
	// Captions are asked for under the names the writer knows; one it never writes for is refused, not left out in silence.
	const platforms = (named: unknown) => planToolSteps("write_social_copy", { videoId: "v", platforms: named })[0].args.platforms;
	assert.deepEqual(platforms(["google", "threads", "Bluesky"]), ["google_business", "threads", "bluesky"]);
	assert.deepEqual(platforms([{ value: "tiktok" }, { value: "myspace" }]), ["tiktok"]);
	assert.equal(platforms([]), undefined);
	assert.throws(() => platforms(["myspace"]), (e: Error) => e instanceof ActionInputError && /myspace/.test(e.message));
	assert.throws(() => planToolSteps("render_template", {}), ActionInputError);
	assert.throws(() => planToolSteps("review_video", { videoId: "v", decision: "maybe" }), ActionInputError);
	assert.throws(() => planToolSteps("translate", { text: "Hi" }), ActionInputError);
});

test("library rows point the transcript tools at the right file", () => {
	assert.deepEqual(sourceRef({ id: "i1", source: "ghl", source_id: "m1", url: "u", media_type: "video", name: "n" }), {
		provider: "HighLevel",
		fileId: "m1",
		url: "u",
		mediaType: "video",
		name: "n",
	});
	assert.equal(sourceRef({ id: "i1", source: "url", source_id: null, url: "u", media_type: "audio", name: "n" }).fileId, "i1");
});

test("tool outcomes read as done, running, limit or failed", () => {
	assert.deepEqual(classifyInvoke({ status: 200, body: { result: { status: "running", jobId: "j1" } } }), { kind: "running", jobId: "j1" });
	assert.equal(classifyInvoke({ status: 402, body: { error: "Upgrade to render in the cloud" } }).kind, "limit");
	assert.deepEqual(classifyInvoke({ status: 400, body: { error: "Invalid" } }), { kind: "failed", reason: "Invalid" });
	assert.equal(classifyInvoke({ status: 200, body: { result: { ok: false, error: "QC" } } }).kind, "failed");
	assert.equal(classifyInvoke({ status: 200, body: { result: { ok: true } } }).kind, "done");
	assert.deepEqual(actionOutput("render_template", { videoUrl: "v" }, {}), { status: "done", fileUrl: "v" });
	// Narrate: ai_preview_voice answers with samples, and the sample's address is the audio.
	assert.deepEqual(
		actionOutput("narrate", { ok: true, text: "Hi", samples: [{ voiceId: "af_heart", name: "Heart", text: "Hi", previewUrl: "https://cdn/voice.wav", durationSec: 1 }], errors: [] }, {}),
		{ audioUrl: "https://cdn/voice.wav" },
	);
	assert.deepEqual(actionOutput("narrate", { audioUrl: "a.mp3" }, {}), { audioUrl: "a.mp3" });
	assert.deepEqual(actionOutput("narrate", { ok: true, samples: [], errors: ["no voice"] }, {}), { audioUrl: "" });
	// A pipeline's run, as generate_run answers it: every video it made, and what went wrong with the others.
	const video = (n: number) => ({ title: `Row ${n}`, templateId: "t1", ratioId: "9:16", queueItemId: `q${n}`, videoUrl: `https://cdn/${n}.mp4` });
	const made = { ok: true, mode: "merge", jobs: 3, count: 2, videos: [video(1), video(3)], errors: ["Row 2: The voice of slide 1 could not be made: no minutes left"], nextStep: {} };
	assert.deepEqual(actionOutput("generate_pipeline_videos", made, {}), {
		status: "done",
		count: 2,
		videoId: "q1",
		videoUrl: "https://cdn/1.mp4",
		videoIds: ["q1", "q3"],
		problems: "Row 2: The voice of slide 1 could not be made: no minutes left",
	});
	const many = { videos: [{ ...video(1), queueItemId: undefined }], errors: Array.from({ length: 40 }, (_, i) => `Row ${i}`) };
	const cut = actionOutput("generate_pipeline_videos", many, {});
	assert.deepEqual([cut.count, cut.videoId, cut.videoUrl, cut.videoIds], [1, "", "https://cdn/1.mp4", []], "a video without a place in the queue has its file all the same");
	assert.equal(String(cut.problems).split("\n").length, 10);
	assert.deepEqual(actionOutput("write_social_copy", { social_meta: { general: { title: "T", description: "D", hashtags: ["#a", "#b"] } } }, { videoId: "q" }), {
		videoId: "q",
		title: "T",
		caption: "D",
		hashtags: "#a #b",
	});
	// The text of the platform the step named, not the General text the video had before.
	const socialMeta = { general: { title: "Old", description: "Old text" }, platforms: [{ platform: "threads", title: "", description: "New text", tags: ["n"] }] };
	assert.deepEqual(actionOutput("write_social_copy", { socialMeta, written: ["threads"] }, { videoId: "q", platforms: ["Threads", "x"] }), { videoId: "q", title: "", caption: "New text", hashtags: "#n" });
	// It wrote none: the step passes on nothing, not the text the video had before.
	assert.deepEqual(actionOutput("write_social_copy", { socialMeta, written: [] }, { videoId: "q" }), { videoId: "q", title: "", caption: "", hashtags: "" });
	assert.equal(parseActionCall({ data: {}, extras: {} }), null);
	assert.equal(parseActionCall({ data: { a: 1 }, extras: { locationId: "l", contactId: "c" } })?.contactId, "c");
});

// ── The action handler, against a small fake database ────────────────────────

type Rows = Record<string, unknown[]>;

function fakeSupabase(tables: Rows) {
	const inserts: Array<{ table: string; row: Record<string, unknown> }> = [];
	const from = (table: string) => {
		const builder: Record<string, unknown> = {};
		const chain = () => builder;
		for (const m of ["select", "eq", "in", "or", "gte", "gt", "lt", "lte", "order", "limit", "is", "not", "ilike", "update", "delete", "upsert"]) {
			builder[m] = chain;
		}
		builder.insert = (row: Record<string, unknown>) => {
			inserts.push({ table, row });
			return builder;
		};
		builder.maybeSingle = () => Promise.resolve({ data: (tables[table] ?? [])[0] ?? null, error: null });
		builder.then = (resolve: (v: unknown) => unknown) =>
			Promise.resolve({ data: tables[table] ?? [], error: null, count: (tables[table] ?? []).length }).then(resolve);
		return builder;
	};
	return { supabase: { from, rpc: () => Promise.resolve({ data: null, error: null }) } as never, inserts };
}

const LOCATION = {
	locationId: "loc1",
	locationRowId: "row1",
	companyId: "co1",
	primaryUserId: "u-paid",
	userIds: new Set(["u-paid"]),
	shared: false,
};
const locations = async () => new Map([["loc1", LOCATION]]);
const call = (data: Record<string, unknown>) => ({ data, extras: { locationId: "loc1", workflowId: "wf1", contactId: "c1" } });
/** A location with its own backend for every kind, all runnable: the work paths as before. */
const OWN = {
	backends: async () => [
		{ scope: "location" as const, provider: "clore" as const, status: "ok" as const },
		{ scope: "company" as const, provider: "anthropic" as const, status: "ok" as const },
	],
	runnable: new Set(["clore:render", "clore:voice", "clore:media", "anthropic:writing"]),
};
const PAID = { user_entitlements: [{ features: ["cloud_compute"], permanent_features: [], max_storage_bytes: 1, storage_pool_owner_id: null }], users: [{ has_upgraded: true }] };

test("actions: the portal's test call gets the sample reply and runs nothing", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const { isPortalTest } = await import("../integrations/highlevel-workflows/logic");
	assert.equal(isPortalTest({}), true);
	assert.equal(isPortalTest({ templateId: "t1" }), true);
	assert.equal(isPortalTest({ data: {}, extras: {} }), false);
	assert.equal(isPortalTest({ extras: { locationId: "l" } }), false);
	assert.equal(isPortalTest([]), false);
	let ran = false;
	const invoke = (async () => {
		ran = true;
		return { status: 200, body: {} };
	}) as never;
	const locs = async () => {
		ran = true;
		return new Map();
	};
	const out = await handleActionCall("render_template", { templateId: "t1" }, { invoke, locations: locs });
	const body = out.body as Record<string, unknown>;
	assert.equal(out.status, 200);
	assert.equal(body.ok, true);
	assert.equal(body.test, true);
	assert.equal(body.branchId, "done");
	assert.ok(typeof body.jobId === "string", "carries the action's sample fields");
	assert.equal(ran, false);
	// A real call that lost its location is still refused.
	assert.equal((await handleActionCall("render_template", { data: {}, extras: {} }, { invoke, locations: locs })).status, 400);
});

test("backends: which kinds an action needs, and which backend takes each", async () => {
	const { actionNeeds, effectiveBackends, forwardingSite, pickBackends, toolKinds } = await import("../integrations/highlevel-workflows/backends");
	assert.deepEqual(actionNeeds("account_status", {}).kinds, []);
	assert.deepEqual(actionNeeds("post_video", {}).kinds, []);
	// Captions and clip ideas run in an editor page: the scope's key and the scope's own machine, never our box.
	assert.deepEqual(actionNeeds("write_social_copy", {}).kinds, ["writing", "render"]);
	assert.deepEqual(actionNeeds("generate_clip_ideas", {}).kinds, ["writing", "render"]);
	assert.deepEqual(actionNeeds("run_saved_call", {}, "generate_social_meta").kinds, ["writing", "render"]);
	// Translation is answered on the server through the key: no machine.
	assert.deepEqual(actionNeeds("translate", {}).kinds, ["writing"]);
	assert.deepEqual(actionNeeds("add_source", {}).kinds, []);
	assert.deepEqual(actionNeeds("add_source", { transcribe: true }).kinds, ["render"]);
	assert.deepEqual(actionNeeds("run_saved_call", {}, "queue_approve").kinds, []);
	assert.deepEqual(actionNeeds("run_saved_call", {}, "editor_generate_image").kinds, ["media"]);
	assert.match(actionNeeds("run_saved_call", {}, "worker_rent").refused ?? "", /cannot run from a workflow/);
	assert.equal(toolKinds("no_such_tool"), null);

	// W1: the location's own row wins over the agency's.
	const rows = [
		{ scope: "company" as const, provider: "clore" as const, status: "ok" as const },
		{ scope: "location" as const, provider: "clore" as const, status: "needs_reconnect" as const },
	];
	assert.equal(effectiveBackends(rows)[0].scope, "location");
	const runnable = new Set(["clore:render"]);
	// The location's own one needs reconnecting: it is passed over, not replaced by the agency's.
	assert.match((pickBackends(["render"], rows, runnable) as { refusal: string }).refusal, /backend for rendering/);
	assert.deepEqual(pickBackends(["render"], [rows[0]], runnable), { picks: [{ kind: "render", provider: "clore", scope: "company" }] });
	// Connected, but this build cannot run it there yet: refused, nothing sent elsewhere.
	assert.match((pickBackends(["render"], [rows[0]], new Set()) as { refusal: string }).refusal, /not available yet/);
	assert.match((pickBackends(["writing", "media"], [], runnable) as { refusal: string }).refusal, /writing \(an AI key\) and AI images and video/);
	// A machine that cannot work for this site yet: the step is told why, whether it names the machine or not.
	const waiting = [{ ...rows[0], wait: "No machine can work for this site yet." }];
	for (const choice of [{}, { machine: { scope: "company" as const, provider: "clore" as const } }]) {
		assert.deepEqual(pickBackends(["render"], waiting, runnable, choice), { refusal: "No machine can work for this site yet. Nothing was run." });
	}
	assert.deepEqual(pickBackends([], [], runnable), { picks: [] });

	assert.equal(forwardingSite(rows), null);
	assert.equal(forwardingSite([{ scope: "company", provider: "site", status: "ok" }])?.provider, "site");
});

test("backends: what is pasted is checked before anything is kept", async () => {
	const { checkBackend } = await import("../integrations/highlevel-workflows/backend-store");
	assert.match(((await checkBackend("site", { url: "http://example.com", secret: "x".repeat(20) })) as { error: string }).error, /https/);
	assert.match(((await checkBackend("site", { url: "https://example.com", secret: "short" })) as { error: string }).error, /secret/);
	assert.match(((await checkBackend("site", { url: "https://127.0.0.1", secret: "x".repeat(20) })) as { error: string }).error, /public website/);
	assert.match(((await checkBackend("anthropic", { apiKey: "nope" })) as { error: string }).error, /does not look like/);
	assert.match(((await checkBackend("huggingface", { token: "nope" })) as { error: string }).error, /token/);
});

test("actions: a scope's own Action Editor site gets the call, once", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const site = async () => [{ scope: "company" as const, provider: "site" as const, status: "ok" as const }];
	let forwarded = 0;
	const forward = async () => {
		forwarded++;
		return { status: 200, body: { ok: true, branchId: "done", reason: "", jobId: "j9", status: "running" } as never, sendsOn: true };
	};
	let ran = false;
	const invoke = (async () => {
		ran = true;
		return { status: 200, body: { result: {} } };
	}) as never;
	const a = fakeSupabase({});
	const out = await handleActionCall("render_template", call({ templateId: "t1" }), { supabase: a.supabase, locations, invoke, backends: site, forward });
	assert.equal(forwarded, 1);
	assert.equal(ran, false);
	assert.equal((out.body as unknown as { jobId: string }).jobId, "j9");
	assert.deepEqual(a.inserts[0].row.result, { forwarded: true });
	// A call that was itself forwarded is never sent on again: it runs here, by this site's rules.
	const b = fakeSupabase({});
	const here = await handleActionCall("account_status", call({}), { supabase: b.supabase, locations, invoke, backends: site, forward, forwarded: true });
	assert.equal(forwarded, 1);
	assert.equal((here.body as { branchId: string }).branchId, "done");
});

test("actions: unknown key, unknown location, free plan", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const { supabase } = fakeSupabase(PAID);
	assert.equal((await handleActionCall("nope", call({}), { supabase, locations })).status, 404);
	const none = await handleActionCall("render_template", { data: {}, extras: { locationId: "other" } }, { supabase, locations });
	assert.equal((none.body as { branchId: string }).branchId, "failed");

	const free = fakeSupabase({ user_entitlements: [], users: [] });
	const freeLoc = async () => new Map([["loc1", { ...LOCATION, primaryUserId: "u-free", userIds: new Set(["u-free"]) }]]);
	// W2: no backend for the work → Limit reached, whatever the plan; nothing runs.
	let ran = false;
	const invoke = (async () => {
		ran = true;
		return { status: 200, body: { result: {} } };
	}) as never;
	const out = await handleActionCall("render_template", call({ templateId: "t1" }), { supabase: free.supabase, locations: freeLoc, invoke });
	assert.equal((out.body as { branchId: string }).branchId, "limit_reached");
	assert.match((out.body as { reason: string }).reason, /backend for rendering/);
	assert.equal(free.inserts[0].row.status, "limit");
	assert.equal(ran, false);

	// W3: Free runs an action that needs no backend, and one on its own backend.
	const review = await handleActionCall("review_video", call({ videoId: "v1", decision: "approve" }), {
		supabase: fakeSupabase({}).supabase,
		locations: freeLoc,
		invoke,
	});
	assert.equal((review.body as { branchId: string }).branchId, "done");
	assert.equal(ran, true);
	ran = false;
	const own = await handleActionCall("render_template", call({ templateId: "t1" }), { supabase: fakeSupabase({}).supabase, locations: freeLoc, invoke, ...OWN });
	assert.equal((own.body as { branchId: string }).branchId, "done");
	assert.equal(ran, true);
});

test("actions: on a site with a name of its own a step's answers say that name", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const { OwnKeyAccountError } = await import("../lib/llm/own-keys");
	const { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } = await import("../lib/site/settings");
	const reason = async (key: string, data: Record<string, unknown>, deps: Record<string, unknown> = {}, extras: Record<string, unknown> = {}) => {
		const { data: typed, extras: from } = call(data);
		const out = await handleActionCall(key, { data: typed, extras: { ...from, ...extras } }, { supabase: fakeSupabase(PAID).supabase, locations, ...deps } as never);
		return String((out.body as Record<string, unknown>).reason);
	};
	const refusedKey = async () => {
		throw new OwnKeyAccountError("key_refused", "no");
	};
	const answers = async () => [
		await reason("render_template", { templateId: "t1" }),
		await reason("render_template", { templateId: "t1", runOn: "company:huggingface" }),
		await reason("render_template", { templateId: "t1", runOn: "company:huggingface" }, { backends: async () => [{ scope: "company", provider: "huggingface", status: "needs_reconnect" }] }),
		await reason("render_template", { templateId: "t1", saveTo: "company:huggingface" }, OWN),
		await reason("translate", { text: "Hi", languages: ["es"] }, { ...OWN, translate: refusedKey }),
		await reason("write_social_copy", { videoId: "v1", platforms: ["myspace"] }, OWN),
		await reason("render_template", { templateId: "t1" }, {}, { locationId: "other" }),
		await reason("review_video", { videoId: "v1" }, { locations: async () => new Map([["loc1", { ...LOCATION, primaryUserId: null, userIds: new Set() }]]) }),
	];
	try {
		const product = await answers();
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, name: "Example Video" });
		const own = await answers();
		assert.deepEqual(own.map((text) => text.replace("Example Video", "Action Editor")), product);
		for (const [n, text] of own.entries()) assert.ok(text.includes("Example Video"), `${n}: ${text}`);
	} finally {
		setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
	}
});

test("actions: a monthly limit refuses the run on its Limit reached branch", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const { supabase, inserts } = fakeSupabase({
		...PAID,
		ghl_workflow_limits: [{ company_id: null, location_id: "loc1", user_id: null, monthly_runs: 1 }],
		// The count reads this table's length: one run already this month.
		ghl_workflow_runs: [{ id: "r0" }],
	});
	let called = false;
	const invoke = (async () => {
		called = true;
		return { status: 200, body: { result: {} } };
	}) as never;
	const out = await handleActionCall("render_template", call({ templateId: "t1" }), { supabase, invoke, locations });
	assert.equal((out.body as { branchId: string }).branchId, "limit_reached");
	assert.equal(called, false);
	assert.equal(inserts[0].row.status, "limit");
});

test("actions: a long job answers with its id, paused unless resuming is off", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const invoke = (async (_u: string, body: { tool?: string }) => {
		assert.equal(body.tool, "template_render_video");
		return { status: 200, body: { result: { status: "running", jobId: "job1" } } };
	}) as never;
	const before = process.env.GHL_WORKFLOW_RESUME_URL;
	try {
		process.env.GHL_WORKFLOW_RESUME_URL = "off";
		const a = fakeSupabase(PAID);
		const out = await handleActionCall("render_template", call({ templateId: "t1" }), { supabase: a.supabase, invoke, locations, ...OWN });
		assert.deepEqual(
			{ ...(out.body as Record<string, unknown>) },
			{ status: "running", jobId: "job1", ok: true, branchId: "done", reason: "" },
		);
		assert.equal(a.inserts[0].row.status, "done");

		delete process.env.GHL_WORKFLOW_RESUME_URL;
		const b = fakeSupabase(PAID);
		await handleActionCall("render_template", call({ templateId: "t1" }), { supabase: b.supabase, invoke, locations, ...OWN });
		assert.equal(b.inserts[0].row.status, "paused");
		assert.equal(b.inserts[0].row.job_id, "job1");
		assert.deepEqual(b.inserts[0].row.extras, { locationId: "loc1", workflowId: "wf1", contactId: "c1" });
	} finally {
		if (before === undefined) delete process.env.GHL_WORKFLOW_RESUME_URL;
		else process.env.GHL_WORKFLOW_RESUME_URL = before;
	}
});

/** With HighLevel's resume address as it is, or switched off, which is how a step that holds its contact is told from one that does not. */
async function withResuming<T>(on: boolean, then: () => Promise<T>): Promise<T> {
	const before = process.env.GHL_WORKFLOW_RESUME_URL;
	try {
		if (on) delete process.env.GHL_WORKFLOW_RESUME_URL;
		else process.env.GHL_WORKFLOW_RESUME_URL = "off";
		return await then();
	} finally {
		if (before === undefined) delete process.env.GHL_WORKFLOW_RESUME_URL;
		else process.env.GHL_WORKFLOW_RESUME_URL = before;
	}
}

test("actions: a step HighLevel holds its contact at, answered at once, says when that contact is to be sent on, and along which branch", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const item = { item: { id: "s1", source: "project", source_id: "f1", url: "https://f/a.mp4", media_type: "video", name: "A" } };
	const answers = (...results: unknown[]) => (async () => ({ status: 200, body: { result: results.length > 1 ? results.shift() : results[0] } })) as never;
	const gone = answers({ ok: false, error: "The template is gone" });
	const branches = [{ id: "uuid-1", name: "Done" }];
	const source = { url: "https://f/a.mp4", transcribe: true, branches };
	type Deps = Parameters<typeof handleActionCall>[2];
	const one = async (action: string, data: Record<string, unknown>, deps: Deps, on = true) => {
		const { supabase, inserts } = fakeSupabase(PAID);
		const from = Date.now();
		const out = await withResuming(on, () => handleActionCall(action, call(data), { supabase, locations, ...deps }));
		const row = inserts.at(-1)?.row as Record<string, unknown> & { result: Record<string, unknown> };
		const wait = row.resume_at ? Date.parse(String(row.resume_at)) - from : null;
		return { out, row, soon: wait !== null && wait >= 5_000 && wait < 10_000, wait };
	};
	const cases: Array<[string, string, Record<string, unknown>, Deps]> = [
		["limit", "render_template", { templateId: "t1", branches }, { invoke: gone }],
		["failed", "render_template", { templateId: "t1", branches }, { invoke: gone, ...OWN }],
		["failed", "render_template", { branches }, { invoke: gone, ...OWN }],
		["failed", "render_template", { templateId: "t1", branches }, { invoke: gone, payer: async () => Promise.reject(new Error("no answer")) }],
		["done", "add_source", source, { invoke: answers(item, { ok: true, reused: true }), ...OWN }],
	];
	for (const [status, action, data, deps] of cases) {
		const { out, row, soon } = await one(action, data, deps);
		assert.deepEqual([row.status, soon, out.held === row.id, typeof row.id], [status, true, true, "string"], `${action} ${status}`);
		assert.deepEqual([row.result.data, row.extras], [data, { locationId: "loc1", workflowId: "wf1", contactId: "c1" }], "all that sending it on takes");
		assert.equal(row.error ?? "", (out.body as { reason: string }).reason);
	}
	// Where nothing is held there is nobody to send on: a step that is never long, and a site that resumes nothing.
	const short = await one("account_status", {}, { invoke: gone });
	const off = await one("render_template", { templateId: "t1", branches }, { invoke: gone, ...OWN }, false);
	assert.deepEqual([short.wait, short.out.held, off.wait, off.out.held], [null, undefined, null, undefined]);
	// One whose job runs is sent on when that has ended.
	const runs = await one("render_template", { templateId: "t1" }, { invoke: answers({ status: "running", jobId: "job1" }), ...OWN });
	assert.deepEqual([runs.row.status, runs.wait, runs.out.held], ["paused", null, undefined]);
});

test("actions: the database of an older version of the site keeps the row of a step answered at once all the same", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const kept: Array<Record<string, unknown>> = [];
	const { supabase } = fakeSupabase(PAID);
	const { from } = supabase as { from: (table: string) => Record<string, unknown> };
	const older = {
		...(supabase as object),
		from: (table: string) => {
			const q = from(table);
			if (table === "ghl_workflow_runs") {
				q.insert = async (row: Record<string, unknown>) => {
					if ("resume_at" in row) return { error: { code: "PGRST204", message: "Could not find the 'resume_at' column" } };
					kept.push(row);
					return { error: null };
				};
			}
			return q;
		},
	} as never;
	const out = await withResuming(true, () => handleActionCall("render_template", call({ templateId: "t1" }), { supabase: older, locations }));
	assert.deepEqual([kept.length, kept[0].status, (out.body as { branchId: string }).branchId], [1, "limit", "limit_reached"]);
	assert.equal(out.held, undefined, "it does not send the contact on, and does not say so");
});

test("actions: a contact whose step went to a site of theirs is sent on by that site, and by this one with the same answer when that site does not", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const { highLevelBranchId } = await import("../integrations/highlevel-workflows/logic");
	const backends = async () => [{ scope: "company" as const, provider: "site" as const, status: "ok" as const }];
	// Their site names a branch by HighLevel's own id, when the call lists them.
	const branches = [{ id: "uuid-done", name: "Done" }, { id: "uuid-limit", name: "Limit reached" }];
	const data = { text: "Hi", languages: ["es"], branches };
	const made = { results: [{ language: "es", text: "Hola" }], text: "Hola" };
	for (const [body, status, fields] of [
		[{ ok: false, branchId: "failed", reason: "Your Action Editor site could not be reached." }, "failed", {}],
		[{ ok: false, branchId: "uuid-limit", reason: "The plan is used up." }, "limit", {}],
		[{ ok: true, branchId: "uuid-done", reason: "", ...made }, "done", made],
	] as const) {
		for (const sendsOn of [true, false]) {
			const { supabase, inserts } = fakeSupabase({});
			const out = await withResuming(true, () => handleActionCall("translate", call(data), { supabase, locations, backends, forward: async () => ({ status: 200, body: body as never, sendsOn }) }));
			const [{ row }] = inserts;
			assert.deepEqual([row.status, row.error ?? "", !!row.resume_at, out.held], [status, body.reason, !sendsOn, sendsOn ? undefined : row.id], `${status} ${sendsOn}`);
			assert.deepEqual(row.result, sendsOn ? { forwarded: true } : { data, fields, forwarded: true }, "their answer is kept only to be sent on");
			const { branchId, ...said } = out.body as { branchId: "done" };
			const { branchId: theirs, ...answered } = body;
			assert.deepEqual([highLevelBranchId(branchId, data), said], [theirs, answered], "HighLevel hears the same");
		}
	}
	// Where HighLevel holds nobody there is nobody to send on.
	const { supabase, inserts } = fakeSupabase({});
	const lost = { ok: false, branchId: "failed", reason: "Your Action Editor site could not be reached." };
	const out = await withResuming(true, () => handleActionCall("account_status", call({}), { supabase, locations, backends, forward: async () => ({ status: 200, body: lost as never, sendsOn: false }) }));
	assert.deepEqual([inserts[0].row.status, inserts[0].row.resume_at, out.held], ["failed", undefined, undefined]);
});

test("a call passed to a site of theirs: that site sends the contact on when it says so, when a job does the step, or when it may be at work without having answered", async () => {
	const { forwardToSite } = await import("../integrations/highlevel-workflows/backend-store");
	const { withStandInNet } = await import("./helpers/public-net");
	type Answer = Parameters<typeof withStandInNet>[0];
	const json = (status: number, body: unknown, headers = {}): Answer => (_req, res) => void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
	const page = (status: number): Answer => (_req, res) => void res.writeHead(status, { "content-type": "text/html" }).end("<html>Something else</html>");
	const done = { ok: true, branchId: "done", reason: "", text: "Hola" };
	const late = "Your Action Editor site did not answer in time.";
	const without = (status: number) => `Your Action Editor site answered ${status} without a reply.`;
	const cases: Array<[Answer, boolean, string]> = [
		[json(200, done, { "x-ae-sends-on": "1" }), true, ""],
		[json(200, done), false, ""],
		[json(200, { ...done, status: "running", jobId: "j1" }), true, ""],
		[json(401, { error: "Unauthorized" }), false, "Your Action Editor site refused the call: its workflow secret changed. Connect it again."],
		[json(404, { error: "No action translate." }), false, "No action translate."],
		[page(404), false, without(404)],
		[page(200), false, without(200)],
		[page(502), true, without(502)],
		[json(500, { error: "It broke off." }), true, "It broke off."],
		[(req) => void req.socket.destroy(), true, late],
		[(_req, res) => void res.writeHead(200, { "content-length": "999" }).write('{"ok":true', () => res.destroy()), true, late],
	];
	let answer: Answer = json(200, done);
	await withStandInNet((req, res) => answer(req, res), { "agency.example": ["93.184.216.34"] }, async ({ net, asked }) => {
		const site = (host: string) => ({ secret: "a-secret-of-theirs", details: { url: `https://${host}` } });
		for (const [next, sendsOn, reason] of cases) {
			answer = next;
			const out = await forwardToSite(site("agency.example"), "translate", { data: { text: "Hi" } }, net);
			assert.deepEqual([out.sendsOn, out.body.reason], [sendsOn, reason]);
		}
		assert.deepEqual([asked[0].path, asked[0].body, asked[0].headers["x-ae-workflow-secret"], asked[0].headers["x-ae-forwarded"]], ["/api/highlevel-workflows/actions?action=translate", '{"data":{"text":"Hi"}}', "a-secret-of-theirs", "1"]);
		// Nobody there, or an address of nobody's: it is not at work on it either.
		for (const host of ["gone.example", "127.0.0.1"]) {
			const out = await forwardToSite(site(host), "translate", {}, net);
			assert.deepEqual([out.sendsOn, out.body], [false, { ok: false, branchId: "failed", reason: "Your Action Editor site could not be reached." }]);
		}
		assert.equal(asked.length, cases.length);
	});
});

test("actions: a call that found no account to run in is in the list of runs and counts against no limit", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const month = new Date().toISOString();
	const tables = (user_id: string | null) =>
		fakeTables({
			ghl_workflow_limits: [{ company_id: null, location_id: "loc1", user_id: null, monthly_runs: 1 }],
			ghl_workflow_runs: [{ id: "r0", kind: "action", location_id: "loc1", user_id, status: "failed", created_at: month }],
		});
	const answer = async (user_id: string | null) => {
		const out = await handleActionCall("render_template", call({ templateId: "t1" }), { supabase: tables(user_id).client, locations, invoke: (async () => ({ status: 200, body: { result: { url: "https://f/a.mp4" } } })) as never, ...OWN });
		return (out.body as { branchId: string }).branchId;
	};
	assert.deepEqual([await answer(null), await answer("u-paid")], ["done", "limit_reached"]);
	const db = tables(null);
	const nobody = async () => new Map([["loc1", { ...LOCATION, primaryUserId: null, userIds: new Set<string>() }]]);
	const out = await handleActionCall("render_template", call({ templateId: "t1" }), { supabase: db.client, locations: nobody as never, ...OWN });
	assert.match((out.body as { reason: string }).reason, /account is linked to this location/);
	assert.deepEqual([db.tables.ghl_workflow_runs[1].status, db.tables.ghl_workflow_runs[1].user_id], ["failed", undefined]);
});

test("actions: translate runs once per language on the scope's key; a plan refusal mid-way is Limit reached", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const { OwnKeyAccountError } = await import("../lib/llm/own-keys");
	const { supabase } = fakeSupabase(PAID);
	let toolCalls = 0;
	const invoke = (async () => {
		toolCalls++;
		return { status: 200, body: { result: {} } };
	}) as never;
	const keys: string[] = [];
	const translate = async (ref: { scope: string; id: string; provider: string }, text: string, target: string) => {
		keys.push(`${ref.scope}:${ref.id}:${ref.provider}`);
		return `[${target}] ${text}`;
	};
	const out = (await handleActionCall("translate", call({ text: "Hi", languages: ["es", "fr"] }), { supabase, invoke, locations, ...OWN, translate })).body as Record<string, unknown>;
	assert.equal(out.branchId, "done");
	assert.deepEqual(out.results, [
		{ language: "es", text: "[es] Hi" },
		{ language: "fr", text: "[fr] Hi" },
	]);
	assert.equal(toolCalls, 0, "the translate tool (tab or box) is not used");
	assert.deepEqual(keys, ["company:co1:anthropic", "company:co1:anthropic"], "the agency's key, as OWN has it");

	const refusedKey = async () => {
		throw new OwnKeyAccountError("key_refused", "no");
	};
	const failed = (await handleActionCall("translate", call({ text: "Hi", languages: ["es"] }), { supabase, invoke, locations, ...OWN, translate: refusedKey })).body as Record<string, unknown>;
	assert.equal(failed.branchId, "failed");
	assert.match(String(failed.reason), /Claude key connected for HighLevel workflows was not accepted/);
	const limitedKey = async () => {
		throw new OwnKeyAccountError("rate_limited", "slow");
	};
	const slow = (await handleActionCall("translate", call({ text: "Hi", languages: ["es"] }), { supabase, invoke, locations, ...OWN, translate: limitedKey })).body as Record<string, unknown>;
	assert.equal(slow.branchId, "limit_reached");

	const refused = (async () => ({ status: 402, body: { error: "Out of credits" } })) as never;
	const limited = (await handleActionCall("narrate", call({ text: "Hi" }), { supabase, invoke: refused, locations, ...OWN })).body as Record<string, unknown>;
	assert.equal(limited.branchId, "limit_reached");
	assert.equal(limited.reason, "Out of credits");

	const bad = (await handleActionCall("review_video", call({ videoId: "v", decision: "maybe" }), { supabase, invoke, locations, ...OWN })).body as Record<string, unknown>;
	assert.equal(bad.branchId, "failed");
	assert.match(String(bad.reason), /approve or reject/);
});

test("actions: captions and clip ideas run on the scope's own key and the scope's own machine, never a key alone", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const { workflowMachineOf } = await import("../lib/fleet/workflow-stamp");
	const seen: Array<{ tool?: string; args?: Record<string, unknown> }> = [];
	const invoke = (async (_u: string, body: { tool?: string; args?: Record<string, unknown> }) => {
		seen.push(body);
		return { status: 200, body: { result: { status: "running", jobId: "job7" } } };
	}) as never;
	// A key and nothing else: the page it would run in would be one of this site's boxes. Limit reached, nothing runs.
	const keyOnly = { ...OWN, backends: async () => [{ scope: "location" as const, provider: "openai" as const, status: "ok" as const }], runnable: new Set(["openai:writing", "huggingface:render"]) };
	const refused = (await handleActionCall("write_social_copy", call({ videoId: "v1" }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...keyOnly })).body as Record<string, unknown>;
	assert.equal(refused.branchId, "limit_reached");
	assert.match(String(refused.reason), /backend for rendering and transcribing/);
	assert.equal(seen.length, 0);

	const own = {
		...OWN,
		backends: async () => [
			{ scope: "location" as const, provider: "openai" as const, status: "ok" as const },
			{ scope: "company" as const, provider: "huggingface" as const, status: "ok" as const },
		],
		runnable: new Set(["openai:writing", "huggingface:render"]),
	};
	const out = await handleActionCall("write_social_copy", call({ videoId: "v1" }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...own });
	assert.equal((out.body as unknown as { jobId: string }).jobId, "job7");
	assert.equal(seen[0].tool, "generate_social_meta");
	const { workflowKeyRef } = await import("../lib/llm/own-keys/job-tools");
	assert.deepEqual(workflowKeyRef(seen[0].args, "u-paid"), { scope: "location", id: "loc1", provider: "openai" });
	assert.equal(workflowKeyRef(seen[0].args, "someone-else"), null, "bound to the location's linked account");
	assert.equal(workflowMachineOf(seen[0].args, "u-paid"), "wf-hfspace-c-co1", "in a page on the agency's Space");
	assert.equal(seen[0].args?.__workerOnly, true);

	seen.length = 0;
	const source = { library_items: [{ id: "s1", source: "upload", source_id: null, url: "https://x/y.mp4", media_type: "video", name: "y" }] };
	await handleActionCall("generate_clip_ideas", call({ sourceId: "s1" }), { supabase: fakeSupabase(source).supabase, invoke, locations, ...own });
	const clip = seen.find((b) => b.tool === "clip_generate_ideas");
	assert.deepEqual(workflowKeyRef(clip?.args, "u-paid"), { scope: "location", id: "loc1", provider: "openai" });
	assert.equal(workflowMachineOf(clip?.args, "u-paid"), "wf-hfspace-c-co1");

	// A tool that is not writing never carries the key.
	seen.length = 0;
	await handleActionCall("render_template", call({ templateId: "t1" }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...OWN });
	assert.equal(seen[0].args?.__workflowKey, undefined);
});

test("who pays: a billed sub-account never runs on the agency's connections, and a step's own choice is used or refused", async () => {
	const { handleActionCall, saveTarget } = await import("../integrations/highlevel-workflows/actions");
	const { choicesFor, parseBackendChoice, payerRows, pickBackends } = await import("../integrations/highlevel-workflows/backends");
	const { backendChoices } = await import("../integrations/highlevel-workflows/options");
	const { payerFrom } = await import("../integrations/highlevel-workflows/policy");
	const { workflowMachineOf, workflowSaveOf } = await import("../lib/fleet/workflow-stamp");

	// The agency's default, and its rule for one location, which wins. Nothing set: the agency absorbs, as before.
	assert.equal(payerFrom([], "co1", "loc1").effective, "agency");
	assert.equal(payerFrom([{ company_id: "co1", location_id: null, payer: "location" }], "co1", "loc1").effective, "location");
	const both = [
		{ company_id: "co1", location_id: null, payer: "location" },
		{ company_id: "co1", location_id: "loc1", payer: "agency" },
		{ company_id: "other", location_id: "loc1", payer: "location" },
	];
	assert.deepEqual(payerFrom(both, "co1", "loc1"), { effective: "agency", location: "agency", company: "location" });
	assert.equal(payerFrom(both, "co1", "loc2").effective, "location");

	const rows = [
		{ scope: "company" as const, provider: "clore" as const, status: "ok" as const },
		{ scope: "company" as const, provider: "huggingface" as const, status: "ok" as const },
		{ scope: "location" as const, provider: "huggingface" as const, status: "ok" as const },
		{ scope: "company" as const, provider: "anthropic" as const, status: "ok" as const },
	];
	assert.deepEqual(payerRows(rows, "location"), [rows[2]]);
	assert.equal(payerRows(rows, "agency").length, 4);

	// What a step can name, and how its value reads back.
	assert.deepEqual(parseBackendChoice(""), null);
	assert.deepEqual(parseBackendChoice("auto"), null);
	assert.deepEqual(parseBackendChoice("company:clore"), { scope: "company", provider: "clore" });
	assert.equal(parseBackendChoice("company:site"), "invalid");
	assert.equal(parseBackendChoice("co1:clore"), "invalid", "never an id: the scope is read against the calling location");
	assert.deepEqual(choicesFor("machine", rows).map((c) => `${c.scope}:${c.provider}`), ["location:huggingface", "company:clore", "company:huggingface"]);
	assert.deepEqual(choicesFor("key", rows), [{ scope: "company", provider: "anthropic" }]);
	assert.deepEqual(backendChoices("run_on", payerRows(rows, "location")).map((c) => c.value), ["auto", "location:huggingface"]);
	assert.deepEqual(backendChoices("ai_keys", payerRows(rows, "location")).map((c) => c.value), ["auto", "own"], "no key of theirs, but a machine whose models write");
	assert.deepEqual(backendChoices("save_to", rows).map((c) => c.value), ["highlevel", "location:huggingface", "company:huggingface"]);
	assert.match(backendChoices("save_to", rows)[2].label, /agency's Hugging Face bucket/);

	// A named backend is used even where Automatic would take another; one that is missing is refused, never replaced.
	assert.deepEqual(pickBackends(["render"], rows, undefined, { machine: { scope: "company", provider: "clore" } }), { picks: [{ kind: "render", provider: "clore", scope: "company" }] });
	assert.deepEqual(pickBackends(["render"], rows, undefined, { machine: { scope: "company", provider: "huggingface" } }), { picks: [{ kind: "render", provider: "huggingface", scope: "company" }] });
	assert.match((pickBackends(["render"], rows, undefined, { machine: { scope: "location", provider: "salad" } }) as { refusal: string }).refusal, /This location's SaladCloud machines, chosen in this step, is not connected/);
	assert.match((pickBackends(["render"], rows, undefined, { machine: { scope: "company", provider: "anthropic" } }) as { refusal: string }).refusal, /cannot do rendering/);

	// Where files go: the workflow's own location unless the step names a bucket the location may use.
	assert.deepEqual(saveTarget(undefined, rows, "co1", "loc1"), { save: { target: "highlevel", scope: "location", id: "loc1", location: "loc1" } });
	assert.deepEqual(saveTarget("company:huggingface", rows, "co1", "loc1"), { save: { target: "huggingface", scope: "company", id: "co1", location: "loc1" } });
	assert.match((saveTarget("company:huggingface", payerRows(rows, "location").slice(0, 0), "co1", "loc1") as { refusal: string }).refusal, /Hugging Face is not connected/);
	assert.match((saveTarget("company:clore", rows, "co1", "loc1") as { refusal: string }).refusal, /not understood/);

	const seen: Array<{ tool?: string; args?: Record<string, unknown> }> = [];
	const invoke = (async (_u: string, body: { tool?: string; args?: Record<string, unknown> }) => {
		seen.push(body);
		return { status: 200, body: { result: { status: "running", jobId: "j" } } };
	}) as never;
	const agencyOnly = async () => [{ scope: "company" as const, provider: "huggingface" as const, status: "ok" as const }];
	const runnable = new Set(["huggingface:render", "huggingface:voice", "clore:render"]);
	const base = { locations, invoke, runnable };

	// The agency bills the sub-account: its Space is not this location's to use. Limit reached, nothing runs.
	const billed = (await handleActionCall("render_template", call({ templateId: "t1" }), { ...base, supabase: fakeSupabase({}).supabase, backends: agencyOnly, payer: async () => "location" as const })).body as Record<string, unknown>;
	assert.equal(billed.branchId, "limit_reached");
	assert.equal(seen.length, 0);
	// Nor can the step name it.
	const named = (await handleActionCall("render_template", call({ templateId: "t1", runOn: "company:huggingface" }), { ...base, supabase: fakeSupabase({}).supabase, backends: agencyOnly, payer: async () => "location" as const })).body as Record<string, unknown>;
	assert.equal(named.branchId, "limit_reached");
	assert.match(String(named.reason), /The agency's Hugging Face Space, chosen in this step, is not connected/);
	assert.equal(seen.length, 0);
	// Unread, nothing runs: no guess about whose bill.
	const unread = (await handleActionCall("render_template", call({ templateId: "t1" }), { ...base, supabase: fakeSupabase({}).supabase, backends: agencyOnly, payer: async () => { throw new Error("down"); } })).body as Record<string, unknown>;
	assert.equal(unread.branchId, "failed");
	assert.equal(seen.length, 0);

	// The agency absorbs: the step picks the agency's Clore machines over the location's own Space, and a bucket to save in.
	const mixed = async () => [
		{ scope: "location" as const, provider: "huggingface" as const, status: "ok" as const },
		{ scope: "company" as const, provider: "clore" as const, status: "ok" as const },
	];
	await handleActionCall("render_template", call({ templateId: "t1", runOn: "company:clore", saveTo: "location:huggingface" }), { ...base, supabase: fakeSupabase({}).supabase, backends: mixed, payer: async () => "agency" as const });
	assert.equal(workflowMachineOf(seen[0].args, "u-paid"), "wf-clore-c-co1-editor");
	assert.deepEqual(workflowSaveOf(seen[0].args, "u-paid"), { target: "huggingface", scope: "location", id: "loc1", location: "loc1" });
	assert.equal(workflowSaveOf(seen[0].args, "someone-else"), null);
	// Left alone: the location's own Space, and its own HighLevel media library.
	seen.length = 0;
	await handleActionCall("render_template", call({ templateId: "t1" }), { ...base, supabase: fakeSupabase({}).supabase, backends: mixed, payer: async () => "agency" as const });
	assert.equal(workflowMachineOf(seen[0].args, "u-paid"), "wf-hfspace-l-loc1");
	assert.deepEqual(workflowSaveOf(seen[0].args, "u-paid"), { target: "highlevel", scope: "location", id: "loc1", location: "loc1" });
	// A value that names nothing is refused, not read as Automatic.
	seen.length = 0;
	const odd = (await handleActionCall("render_template", call({ templateId: "t1", runOn: "somewhere" }), { ...base, supabase: fakeSupabase({}).supabase, backends: mixed, payer: async () => "agency" as const })).body as Record<string, unknown>;
	assert.equal(odd.branchId, "failed");
	assert.equal(seen.length, 0);
});

test("actions: voice and renders are queued for the scope's Hugging Face Space with a signed stamp", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const { workflowMachineOf } = await import("../lib/fleet/workflow-stamp");
	const seen: Array<{ tool?: string; args?: Record<string, unknown> }> = [];
	const invoke = (async (_u: string, body: { tool?: string; args?: Record<string, unknown> }) => {
		seen.push(body);
		return { status: 200, body: { result: { status: "running", jobId: "job9" } } };
	}) as never;
	const hfOwn = { ...OWN, backends: async () => [{ scope: "company" as const, provider: "huggingface" as const, status: "ok" as const }], runnable: new Set(["huggingface:voice", "huggingface:render"]) };
	await handleActionCall("render_template", call({ templateId: "t1" }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...hfOwn });
	assert.equal(seen[0].tool, "template_render_video");
	assert.equal(workflowMachineOf(seen[0].args, "u-paid"), "wf-hfspace-c-co1");
	assert.equal(seen[0].args?.__instanceId, "wf-hfspace-c-co1");
	assert.equal(seen[0].args?.__workerOnly, true);

	seen.length = 0;
	await handleActionCall("narrate", call({ text: "Hello there" }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...hfOwn });
	assert.equal(seen[0].tool, "ai_preview_voice");
	assert.equal(workflowMachineOf(seen[0].args, "u-paid"), "wf-hfspace-c-co1");

	// A cloned voice goes there too: the Space's page has it said on Hugging Face's cards (test/workflow-cloned-voice.test.ts).
	seen.length = 0;
	const clone = "clone:0b9b1a2e-0000-4000-8000-000000000000";
	await handleActionCall("narrate", call({ text: "Hello", voiceId: clone }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...hfOwn });
	assert.deepEqual([seen.length, seen[0]?.tool, seen[0]?.args?.voiceId, workflowMachineOf(seen[0]?.args, "u-paid")], [1, "ai_preview_voice", clone, "wf-hfspace-c-co1"]);

	// All the videos of a pipeline's run are one job, on that machine: it needs nothing else connected.
	const { verifyWorkflowSave } = await import("../lib/fleet/workflow-stamp");
	seen.length = 0;
	const run = (await handleActionCall("generate_pipeline_videos", call({ pipelineId: "p1", count: 2 }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...hfOwn })).body as Record<string, unknown>;
	assert.deepEqual([run.branchId, run.jobId], ["done", "job9"]);
	assert.deepEqual([seen.length, seen[0]?.tool, workflowMachineOf(seen[0]?.args, "u-paid")], [1, "generate_run", "wf-hfspace-c-co1"]);
	assert.deepEqual(["pipelineId", "mode", "fromRow", "toRow"].map((key) => seen[0]?.args?.[key]), ["p1", "range", 1, 2]);
	assert.equal(verifyWorkflowSave(seen[0]?.args?.__workflowSave, "u-paid")?.location, "loc1", "its files go where the workflow keeps them");
});

test("a saved call run from a workflow carries the stamps of its own tool's kinds", async () => {
	const { performAction } = await import("../integrations/highlevel-workflows/actions");
	const { actionNeeds, toolKinds } = await import("../integrations/highlevel-workflows/backends");
	const { workflowMachineOf } = await import("../lib/fleet/workflow-stamp");
	const seen: Array<{ tool: string; args?: Record<string, unknown> }> = [];
	const invoke = (async (_u: string, body: { tool: string; args?: Record<string, unknown> }) => {
		seen.push(body);
		return { status: 200, body: { status: "running", jobId: "j1" } };
	}) as never;
	await performAction("run_saved_call", { scheduledId: "s1" }, "u-paid", {
		supabase: fakeSupabase({}).supabase,
		invoke,
		workflowMachine: "wf-hfspace-c-co1",
		savedTool: "editor_generate_image",
	});
	assert.equal(seen[0].tool, "scheduled_call");
	assert.equal(workflowMachineOf(seen[0].args, "u-paid"), "wf-hfspace-c-co1", "the saved AI image goes to the Space");
	// A saved call that makes a pipeline's videos is one job too. The tool that makes one video out of clips is not.
	for (const tool of ["generate_run", "generate_videos_from_clips", "generate_videos_from_csv"]) assert.deepEqual(actionNeeds("run_saved_call", {}, tool), { kinds: ["render"] }, tool);
	assert.deepEqual(actionNeeds("run_saved_call", {}, "video_from_clips"), { kinds: [], refused: "A saved call to video_from_clips cannot run from a workflow yet." });
	// AI media a workflow can run: the ones the Space's page sends to the studio. The rest are not yet.
	assert.deepEqual(toolKinds("editor_compose_image"), ["media"]);
	assert.equal(toolKinds("editor_ai_image"), null);
	assert.equal(toolKinds("editor_interview"), null);
});

test("subscriptions get the events of their location's accounts, through their filters", async () => {
	const { subscriptionsFor } = await import("../integrations/highlevel-workflows/sweep");
	const sub = (id: string, location: string, filters: unknown[] = []) => ({
		subscription_id: id,
		location_id: location,
		company_id: null,
		workflow_id: "wf",
		trigger_key: "post_published",
		target_url: "https://services.leadconnectorhq.com/x",
		filters: filters as never,
	});
	const locs = new Map([
		["loc1", { ...LOCATION, userIds: new Set(["u1"]) }],
		["loc2", { ...LOCATION, locationId: "loc2", userIds: new Set(["u2"]) }],
	]);
	const event = { trigger: "post_published", userId: "u1", dedupe: "d", payload: { platform: "tiktok" } };
	const picked = subscriptionsFor(
		event,
		[sub("a", "loc1"), sub("b", "loc2"), sub("c", "loc1", [{ field: "platform", operator: "==", value: "youtube" }]), sub("d", "unknown")],
		locs,
	);
	assert.deepEqual(
		picked.map((s) => s.subscription_id),
		["a"],
	);
});

/**
 * One agency with two clients. The app was installed for it by "boss", and "staff" was signed in in its own view.
 * loc1's workflows run as "ana", and "bob" was signed in there too; loc2 has no account of its own, and "carl" was
 * signed in there.
 */
const agencyWorld = (more: Record<string, Array<Record<string, unknown>>> = {}) => {
	const signedIn = { bob: "loc1", carl: "loc2", staff: "" };
	return fakeTables({
		ghl_connections: [{ id: "c1", company_id: "co1", user_id: "boss", user_type: "Company", access_token: "at" }],
		ghl_connection_users: ["boss", "ana", ...Object.keys(signedIn)].map((user_id) => ({ connection_id: "c1", user_id })),
		ghl_subaccount_users: Object.entries(signedIn).map(([user_id, location_id]) => ({ company_id: location_id ? "" : "co1", location_id, user_id, created_at: "2026-01-01" })),
		ghl_locations: [
			{ id: "row1", location_id: "loc1", connection_id: "c1", user_id: "ana", is_active: true },
			{ id: "row2", location_id: "loc2", connection_id: "c1", user_id: null, is_active: true },
		],
		users: ["boss", "staff", "ana", "bob", "carl", "gone"].map((id) => ({ id, email: `${id}@x.test` })),
		...more,
	});
};

test("a location's triggers fire for its own account and for those signed in there, not for another client of its agency", async (t) => {
	const { fireEventNow, sweepWorkflowTriggers } = await import("../integrations/highlevel-workflows/sweep");
	const target = "https://services.leadconnectorhq.com/workflows-marketplace/triggers/execute/";
	const starts = (trigger_key: string) => ["loc1", "loc2"].map((location_id) => ({ subscription_id: `${trigger_key}@${location_id}`, location_id, company_id: "co1", workflow_id: "wf", trigger_key, target_url: `${target}${location_id}`, filters: [] }));
	const queued = ["boss", "staff", "ana", "bob", "carl"].map((user_id) => ({ id: `video-of-${user_id}`, user_id, status: "reviewing", clip_title: `by ${user_id}`, preview_link: `https://f/${user_id}.mp4`, updated_at: new Date().toISOString() }));
	const db = agencyWorld({ ghl_workflow_subscriptions: [...starts("video_ready_for_review"), ...starts("video_reviewed")], pipeline_queue: queued });
	const [fetched, warn] = [globalThis.fetch, console.warn];
	t.after(() => {
		[globalThis.fetch, console.warn] = [fetched, warn];
	});
	console.warn = () => undefined;
	let got: Array<[string, string, string]> = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		if (!url.startsWith(target)) throw new Error("no token in this test");
		const { title, accountEmail } = JSON.parse(String(init.body)) as { title: string; accountEmail: string };
		got.push([url.slice(target.length), title, accountEmail]);
		return new Response("{}", { status: 200 });
	}) as typeof fetch;
	const theirs = [
		["loc1", "by ana", "ana@x.test"],
		["loc1", "by bob", "bob@x.test"],
		// Its steps run as the agency's own account.
		["loc2", "by boss", "boss@x.test"],
		["loc2", "by carl", "carl@x.test"],
	];
	assert.equal(await sweepWorkflowTriggers(db.client), 4);
	assert.deepEqual(got.sort(), theirs);
	// A rejection is sent at once, outside the sweep.
	got = [];
	for (const row of queued) await fireEventNow(db.client, rejectionEvent(row as never, "", new Date()) as never);
	assert.deepEqual(got.sort(), theirs);
	// Taken off the agency since: her videos start nothing, and the location's steps run as her until it has another account.
	db.tables.ghl_connection_users = db.tables.ghl_connection_users.filter((l) => l.user_id !== "bob");
	got = [];
	for (const row of queued) await fireEventNow(db.client, { ...rejectionEvent(row as never, "", new Date()), dedupe: `again ${row.id}` } as never);
	assert.deepEqual(got.sort(), theirs.filter(([, title]) => title !== "by bob"));
});

test("an approval starts the workflows that wait for one: once, when a person decided, and after the video has its time", async (t) => {
	const { queueTools } = await import("../lib/mcp/tools/queue");
	const { PATCH } = await import("../app/api/pipeline-queue/route");
	const { callRoute } = await import("./helpers/route-call");
	const before = { fetch: globalThis.fetch, url: process.env.PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY, shared: process.env.GHL_SHARED_SECRET };
	const quiet = { log: console.log, warn: console.warn, error: console.error };
	t.after(() => {
		globalThis.fetch = before.fetch;
		Object.assign(console, quiet);
		for (const [name, value] of [["PUBLIC_SUPABASE_URL", before.url], ["SUPABASE_SERVICE_ROLE_KEY", before.key], ["GHL_SHARED_SECRET", before.shared]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	for (const name of ["log", "warn", "error"] as const) console[name] = () => undefined;
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_ROLE_KEY: "service-role", GHL_SHARED_SECRET: "a-secret-of-this-test" });
	const target = "https://services.leadconnectorhq.com/workflows-marketplace/triggers/execute/t1";
	const LATER = "2099-01-06T09:00:00.000Z";
	const posting = { publish: "next_slot", autoApprove: true, slots: [{ hour: 9 }], activeDays: [0, 1, 2, 3, 4, 5, 6], timezone: "UTC" };

	/** One video of ana's in review, and what started when `decide` was done with it. */
	const started = async (decide: (db: ReturnType<typeof agencyWorld>) => Promise<unknown>, row: Record<string, unknown> = {}) => {
		const db = agencyWorld({
			ghl_workflow_subscriptions: [{ subscription_id: "s1", location_id: "loc1", company_id: "co1", workflow_id: "wf", trigger_key: "video_reviewed", target_url: target, filters: [] }],
			pipeline_configs: [{ id: "p1", user_id: "ana", name: "Shorts", generation_settings: { publishingProfiles: [{ scope: "account", accountId: "yt", platform: "youtube", post: true }], agent: { posting } } }],
			pipeline_queue: [{ id: "q1", user_id: "ana", pipeline_id: "p1", status: "reviewing", clip_title: "Hook", trimmed_video_url: "https://cdn.test/v.mp4", selected_account_ids: [], social_meta: {}, post_result: null, updated_at: new Date().toISOString(), ...row }],
			mcp_jobs: [
				{ id: "text", user_id: "ana", tool: "generate_social_meta", status: "done", args: { queueItemId: "q1" } },
				{ id: "check", user_id: "ana", tool: "queue_qc_render", status: "done", args: { queueItemId: "q1", videoUrl: "https://cdn.test/v.mp4" } },
			],
		});
		const got: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input) !== target) return fakeRest(db, new Request(input, init));
			const { decision, decidedBy } = JSON.parse(String(init?.body)) as Record<string, string>;
			got.push(`${decision} by ${decidedBy}, ${db.tables.pipeline_queue[0].status}`);
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		await decide(db);
		return got;
	};
	const press = (body: Record<string, unknown>) => async () => {
		const { status, json } = await callRoute(PATCH, "/api/pipeline-queue", { userId: "ana", method: "PATCH", body: { id: "q1", ...body } });
		assert.equal(status, 200, JSON.stringify(json));
	};
	const ask = (tool: string, args: Record<string, unknown>) => (db: ReturnType<typeof agencyWorld>) =>
		queueTools.find((x) => x.name === tool)?.handler?.({ id: "q1", ...args }, { supabase: db.client, userId: "ana" }) as Promise<unknown>;

	// In the app: without a time, with the pipeline's next one, and with one that was chosen.
	assert.deepEqual(await started(press({ status: "approved", autoSchedule: false })), ["approved by ana@x.test, approved"]);
	assert.deepEqual(await started(press({ status: "approved", selectedAccountIds: ["yt"] })), ["approved by ana@x.test, scheduled"]);
	assert.deepEqual(await started(press({ status: "scheduled", scheduledFor: LATER })), ["approved by ana@x.test, scheduled"]);
	// An AI app that passes the person's yes on.
	assert.deepEqual(await started(ask("queue_approve", { userApproved: true })), ["approved by ana@x.test, approved"]);
	assert.deepEqual(await started(ask("queue_schedule", { scheduledFor: LATER, userApproved: true })), ["approved by ana@x.test, scheduled"]);
	// Once: another time, other accounts or another approval later is no new decision.
	assert.deepEqual(
		await started(async (db) => {
			await press({ status: "approved", autoSchedule: false })();
			await press({ status: "scheduled", scheduledFor: LATER })();
			db.tables.pipeline_queue[0].status = "reviewing";
			await press({ status: "approved", autoSchedule: false })();
		}),
		["approved by ana@x.test, approved"],
	);
	assert.deepEqual(await started(press({ status: "scheduled", scheduledFor: LATER }), { status: "approved" }), []);
	assert.deepEqual(await started(ask("queue_schedule", { scheduledFor: LATER, userApproved: true }), { status: "approved" }), []);
	// Nobody decided: a text that was changed, and a video that a workflow's own step added and posts.
	assert.deepEqual(await started(press({ clipTitle: "Another" })), []);
	for (const tool of ["queue_approve", "queue_schedule"]) assert.deepEqual(await started(ask(tool, { scheduledFor: LATER, userApproved: true, __workflowPost: true })), [], tool);
	// Nor here: After videos lets a checked video go out by itself, so an AI app sends it without anybody's yes.
	const checked = { social_meta: { platforms: [{ platform: "youtube", title: "T", description: "Hello." }] }, qc: { pass: true, jobId: "check" } };
	for (const [tool, then] of [["queue_approve", "approved"], ["queue_schedule", "scheduled"]] as const) {
		const sent = async (db: ReturnType<typeof agencyWorld>) => {
			await ask(tool, { accountIds: ["yt"], scheduledFor: LATER })(db);
			assert.equal(db.tables.pipeline_queue[0].status, then);
		};
		assert.deepEqual(await started(sent, checked), [], tool);
	}
	// The sweep finds nothing to add, whatever state a video is in.
	const { sweepWorkflowTriggers } = await import("../integrations/highlevel-workflows/sweep");
	for (const status of ["reviewing", "approved", "scheduled"]) assert.deepEqual(await started((db) => sweepWorkflowTriggers(db.client), { status }), [], status);
});

test("settings: a limit for one account is for one of the location, or for one of any of the agency's locations", async (t) => {
	const { loadWorkflowSettings, saveWorkflowLimit } = await import("../integrations/highlevel-workflows/settings");
	const db = agencyWorld();
	// Whether an account is linked to the agency is read with the server's own client.
	const before = { fetch: globalThis.fetch, url: process.env.PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
	t.after(() => {
		globalThis.fetch = before.fetch;
		for (const [name, value] of [["PUBLIC_SUPABASE_URL", before.url], ["SUPABASE_SERVICE_ROLE_KEY", before.key]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_ROLE_KEY: "service-role" });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => fakeRest(db, new Request(input, init))) as typeof fetch;
	const [location, agency] = [{ role: "admin", type: "account", activeLocation: "loc1", companyId: "co1" }, { role: "admin", type: "agency", companyId: "co1" }];
	const save = (scope: "location" | "company", who: string, monthlyRuns: number | null) =>
		saveWorkflowLimit("loc1", scope === "location" ? location : agency, { scope, userEmail: `${who}@x.test`, monthlyRuns }, "ana", db.client);
	for (const who of ["ana", "bob", "staff", "boss"]) assert.equal(await save("location", who, 5), null, who);
	for (const who of ["carl", "gone", "nobody"]) assert.equal(await save("location", who, 5), "No account with that email is linked to this location.", who);
	for (const who of ["ana", "carl", "staff"]) assert.equal(await save("company", who, 9), null, who);
	for (const who of ["gone", "nobody"]) assert.equal(await save("company", who, 9), "No account with that email is linked to this agency.", who);
	const limits = async (sso: typeof agency | typeof location | null) =>
		(await loadWorkflowSettings("loc1", sso, db.client))?.limits.map((l) => `${l.scope} ${l.userEmail}`).sort();
	const ofLocation = ["location ana@x.test", "location bob@x.test", "location boss@x.test", "location staff@x.test"];
	// The agency's limit for carl of the other client is not shown at this one.
	for (const sso of [location, null]) assert.deepEqual(await limits(sso), ["company ana@x.test", "company staff@x.test", ...ofLocation]);
	assert.deepEqual(await limits(agency), ["company ana@x.test", "company carl@x.test", "company staff@x.test", ...ofLocation]);
	// Somebody who has left can still have theirs taken away, once.
	db.tables.ghl_connection_users = db.tables.ghl_connection_users.filter((l) => l.user_id !== "bob");
	assert.equal(await save("location", "bob", 7), "No account with that email is linked to this location.");
	assert.deepEqual([await save("location", "bob", null), await save("location", "bob", null)], [null, "No account with that email is linked to this location."]);
	assert.ok(!(await limits(agency))?.includes("location bob@x.test"));
});

test("settings: who may change limits comes from HighLevel's SSO payload", async () => {
	const { editRights } = await import("../integrations/highlevel-workflows/settings");
	assert.deepEqual(editRights(null, "loc1", "co1"), { location: false, company: false });
	assert.deepEqual(editRights({ role: "user", type: "account", activeLocation: "loc1", companyId: "co1" }, "loc1", "co1"), { location: false, company: false });
	assert.deepEqual(editRights({ role: "admin", type: "account", activeLocation: "loc1", companyId: "co1" }, "loc1", "co1"), { location: true, company: false });
	assert.deepEqual(editRights({ role: "admin", type: "account", activeLocation: "loc9", companyId: "co1" }, "loc1", "co1"), { location: false, company: false });
	assert.deepEqual(editRights({ role: "admin", type: "agency", companyId: "co1" }, "loc1", "co1"), { location: true, company: true });
	assert.deepEqual(editRights({ role: "admin", type: "agency", companyId: "co2" }, "loc1", "co1"), { location: false, company: false });
	assert.deepEqual(editRights({ role: "user", type: "agency", activeLocation: "loc1", companyId: "co1" }, "loc1", "co1"), { location: false, company: false }, "of the agency, and no admin");
});

test("calls prove themselves with the secret header only; off without the secret", async () => {
	const { proveCall, headerNames } = await import("../integrations/highlevel-workflows/auth");
	const before = process.env.GHL_WORKFLOW_ACTION_SECRET;
	const h = (o: Record<string, string>) => new Headers(o);
	try {
		delete process.env.GHL_WORKFLOW_ACTION_SECRET;
		assert.equal(proveCall(h({ "x-ae-workflow-secret": "" })), null, "off: nothing passes");
		process.env.GHL_WORKFLOW_ACTION_SECRET = "s3cret-value";
		assert.equal(proveCall(h({ "x-ae-workflow-secret": "s3cret-value" })), "secret");
		assert.equal(proveCall(h({ "x-ae-workflow-secret": "wrong" })), null);
		// A signature is no proof (test/highlevel-workflow-auth.test.ts has the rest).
		assert.equal(proveCall(h({ "x-ghl-signature": Buffer.alloc(64, 7).toString("base64") })), null);
		assert.equal(proveCall(h({})), null);
		assert.equal(
			headerNames(h({ "x-ghl-signature": "x", cookie: "c", "content-type": "application/json", "cf-ray": "r" })),
			"content-type, x-ghl-signature",
		);
	} finally {
		if (before === undefined) delete process.env.GHL_WORKFLOW_ACTION_SECRET;
		else process.env.GHL_WORKFLOW_ACTION_SECRET = before;
	}
});

test("refusal records find the location anywhere and describe the body's shape", async () => {
	const { locationIdsIn, bodyShape } = await import("../integrations/highlevel-workflows/auth");
	assert.deepEqual([...locationIdsIn({ extras: { locationId: "testSharedLocation01" }, data: {} })], ["testSharedLocation01"]);
	assert.deepEqual([...locationIdsIn({ location: { id: "abcdefghij0123456789" }, n: 5 })], ["abcdefghij0123456789"]);
	assert.deepEqual([...locationIdsIn({ x: "short" })], []);
	assert.equal(bodyShape({ data: { a: 1 }, extras: { locationId: "x", workflowId: "y" }, meta: { key: "k" } }), "data{a} extras{locationId,workflowId} meta{key}");
	assert.equal(bodyShape(null), "not JSON");
});

test("the module list for a site points every entry at that site", async () => {
	const { workflowModules } = await import("../integrations/highlevel-workflows/modules");
	const { ACTIONS, TRIGGERS } = await import("../integrations/highlevel-workflows/catalog");
	const m = workflowModules("https://example.test/");
	assert.equal(m.site, "https://example.test");
	assert.equal(m.header, "X-AE-Workflow-Secret");
	assert.equal(m.triggers.length, TRIGGERS.length);
	assert.equal(m.actions.length, ACTIONS.length);
	for (const t of m.triggers) assert.equal(t.subscriptionUrl, "https://example.test/api/highlevel-workflows/subscriptions");
	for (const a of m.actions) {
		assert.equal(a.url, `https://example.test/api/highlevel-workflows/actions?action=${a.key}`);
		assert.equal(a.sampleResponse.branchId, "done");
		assert.deepEqual(a.branches.map((b) => b.id), ["done", "limit_reached", "failed"]);
	}
	// The lists of an entry are its one field of HighLevel's type Dynamic, at the place of the first of them.
	const dynamic = (entry: { fields: typeof m.actions[number]["fields"] } | { filters: typeof m.triggers[number]["filters"] }) =>
		("fields" in entry ? entry.fields.map((f) => ({ ...f, field: f.referenceKey })) : entry.filters).filter((f) => f.url || f.shows || f.field === "DYNAMIC" || f.type === "DYNAMIC");
	assert.deepEqual(
		m.triggers.flatMap((t) => dynamic(t).map((f) => [t.key, f.field, f.type, f.url, f.shows])),
		[["video_ready_for_review", "Pipeline"], ["video_reviewed", "Pipeline"], ["post_published", "Account"], ["clip_ideas_ready", "Pipeline"], ["feed_item_new", "Feed"]].map(([key, list]) => [key, "DYNAMIC", "DYNAMIC", `https://example.test/api/highlevel-workflows/options?trigger=${key}`, [list]]),
	);
	for (const a of m.actions) {
		const lists = ACTIONS.find((x) => x.key === a.key)?.fields.filter((f) => f.dynamic) ?? [];
		assert.deepEqual(dynamic(a).map((f) => [f.field, f.type, f.url, f.shows]), [["DYNAMIC", "DYNAMIC", `https://example.test/api/highlevel-workflows/options?action=${a.key}`, lists.map((f) => f.label)]], a.key);
		assert.equal(a.fields.find((f) => f.type === "DYNAMIC")?.required, false, "HighLevel takes no required one");
	}
	assert.deepEqual(m.actions.find((a) => a.key === "render_template")?.fields.map((f) => f.referenceKey), ["DYNAMIC", "format", "quality"]);
	assert.deepEqual(m.actions.find((a) => a.key === "post_video")?.fields.map((f) => f.referenceKey), ["videoId", "videoUrl", "DYNAMIC", "caption", "scheduledFor"]);
	// HighLevel checks a variable's type against the sample.
	assert.deepEqual(m.actions.find((a) => a.key === "account_status")?.variables.map((v) => [v.reference, v.type]), [
		["queueReviewing", "numerical"], ["queueScheduled", "numerical"], ["queueFailed", "numerical"], ["plan", "string"], ["paid", "boolean"], ["storageUsedBytes", "numerical"], ["storageLimitBytes", "numerical"], ["reason", "string"],
	]);
	assert.deepEqual(m.triggers.find((t) => t.key === "clip_ideas_ready")?.variables.slice(0, 2), [{ name: "How many", reference: "count", type: "numerical" }, { name: "Ideas", reference: "ideas", type: "array" }]);
	assert.ok(!JSON.stringify(m).includes(process.env.GHL_WORKFLOW_ACTION_SECRET || "never-set-in-tests"));
});

test("the account's status counts one pipeline's videos when the step names it, else all of them", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const db = agencyWorld({
		pipeline_queue: [
			{ id: "v1", user_id: "ana", status: "reviewing", pipeline_id: "p1" },
			{ id: "v2", user_id: "ana", status: "reviewing", pipeline_id: "p2" },
			{ id: "v3", user_id: "ana", status: "failed", pipeline_id: "p1" },
			{ id: "v4", user_id: "carl", status: "reviewing", pipeline_id: "p1" },
		],
	});
	const counted = async (data: Record<string, unknown>) => {
		const { body } = await handleActionCall("account_status", { data, extras: { locationId: "loc1" } }, { supabase: db.client });
		const answer = body as Record<string, unknown>;
		return [answer.branchId, answer.queueReviewing, answer.queueScheduled, answer.queueFailed];
	};
	assert.deepEqual(await counted({}), ["done", 2, 0, 1]);
	assert.deepEqual(await counted({ pipelineId: "p1" }), ["done", 1, 0, 1], "and never another account's");
	assert.deepEqual(await counted({ pipelineId: "p3" }), ["done", 0, 0, 0]);
});

test("the lists of a step and a trigger come in HighLevel's format, for the location that asks", async (t) => {
	const { handleDynamicRequest } = await import("../integrations/highlevel-workflows/options");
	const db = agencyWorld({
		pipeline_rss_feeds: [
			{ id: "f1", user_id: "ana", title: "Company blog", url: "https://blog.test/feed" },
			{ id: "f2", user_id: "carl", title: "Carl's", url: "https://carl.test/feed" },
		],
		ghl_workflow_backends: [{ company_id: "co1", location_id: null, key_id: "", provider: "huggingface", status: "ok", details: {} }],
	});
	const before = { fetch: globalThis.fetch, warn: console.warn, url: process.env.PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
	t.after(() => {
		[globalThis.fetch, console.warn] = [before.fetch, before.warn];
		for (const [name, value] of [["PUBLIC_SUPABASE_URL", before.url], ["SUPABASE_SERVICE_ROLE_KEY", before.key]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	console.warn = () => undefined;
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_ROLE_KEY: "service-role" });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => fakeRest(db, new Request(input, init))) as typeof fetch;
	const ask = async (kind: "action" | "trigger", key: string, location: string | null = "loc1") => handleDynamicRequest(kind, key, location, null);

	assert.deepEqual(await ask("trigger", "feed_item_new"), {
		status: 200,
		body: { filters: [{ field: "feedId", title: "Feed", fieldType: "select", required: false, options: [{ label: "Company blog", value: "f1" }] }] },
	});
	// Nothing to choose from, or not our location: no filter, rather than one without choices.
	db.tables.pipeline_rss_feeds = [];
	assert.deepEqual((await ask("trigger", "feed_item_new")).body, { filters: [] });
	assert.deepEqual((await ask("trigger", "feed_item_new", "elsewhere")).body, { filters: [] });

	type Section = { section: string; fields: Array<{ field: string; title: string; fieldType: string; required: boolean; helpText?: string; options: Array<{ label: string; value: string; disabled?: boolean }> }> };
	const sections = async (key: string, location?: string) => (await ask("action", key, location)).body.inputs as Section[];
	const [mine, where, ...more] = await sections("render_template");
	assert.deepEqual([mine.section, where.section, more.length], ["From your Action Editor account", "Where it runs", 0]);
	assert.deepEqual(mine.fields.map((f) => [f.field, f.title, f.fieldType, f.required]), [["templateId", "Template", "select", true]]);
	assert.deepEqual(where.fields.map((f) => [f.field, f.options.map((o) => o.value)]), [["runOn", ["auto", "company:huggingface"]], ["saveTo", ["highlevel", "company:huggingface"]]]);
	assert.match(where.fields[0].helpText ?? "", /never a paid run/);
	// Every step: each of its lists once, with at least one choice, and no field twice.
	for (const a of ACTIONS) {
		for (const location of ["loc1", "elsewhere"]) {
			const fields = (await sections(a.key, location)).flatMap((s) => s.fields);
			assert.deepEqual(fields.map((f) => f.field).sort(), a.fields.filter((f) => f.dynamic).map((f) => f.key).sort(), a.key);
			for (const f of fields) {
				const many = a.fields.find((x) => x.key === f.field)?.type === "dynamic-multi";
				assert.deepEqual([f.fieldType, f.options.length > 0], [many ? "multiselect" : "select", true], `${a.key}.${f.field}`);
			}
		}
	}
	// Where the site is not installed, the step says what to do, and offers nothing that could run or cost.
	const [told, safe] = await sections("render_template", "elsewhere");
	assert.match(told.section, /^Open Action Editor in this location once/);
	assert.deepEqual(told.fields[0].options.map((o) => o.disabled), [true]);
	assert.deepEqual(safe.fields.map((f) => f.options.map((o) => o.value)), [["auto"], ["highlevel"]]);

	assert.equal((await ask("action", "nope")).status, 404);
	assert.equal((await ask("trigger", "render_template")).status, 404);
	assert.equal((await ask("action", "render_template", null)).status, 400);
});

test("answers name HighLevel's own branch ids, matched by branch name", async () => {
	const { highLevelBranchId } = await import("../integrations/highlevel-workflows/logic");
	const data = {
		branches: [
			{ id: "a8d14b13-d7cc-4241-bd2c-53180f0ec278", name: "Done" },
			{ id: "b1", name: "Limit reached" },
			{ id: "c2", name: " failed " },
		],
	};
	assert.equal(highLevelBranchId("done", data), "a8d14b13-d7cc-4241-bd2c-53180f0ec278");
	assert.equal(highLevelBranchId("limit_reached", data), "b1");
	assert.equal(highLevelBranchId("failed", data), "c2");
	assert.equal(highLevelBranchId("done", { branches: [{ id: "done", name: "Finished" }] }), "done");
	assert.equal(highLevelBranchId("failed", { branches: [{ id: "x", name: "Done" }] }), "failed");
	assert.equal(highLevelBranchId("done", {}), "done");
	assert.equal(highLevelBranchId("done", null), "done");
});

test("resume: the body HighLevel's portal documents, with its own branch id in extras", async () => {
	const { resumeBody } = await import("../integrations/highlevel-workflows/resume");
	const { answer } = await import("../integrations/highlevel-workflows/logic");
	const extras = { locationId: "loc1", workflowId: "wf1", contactId: "c1", stepId: "s1" };
	const data = { branches: [{ id: "uuid-done", name: "Done" }, { id: "uuid-failed", name: "Failed" }] };
	const ok = resumeBody(answer("done", { fileUrl: "f.mp4" }), extras, data);
	assert.deepEqual(ok, {
		success: true,
		successMessage: "Done",
		executionResponse: { fileUrl: "f.mp4", ok: true, branchId: "uuid-done", reason: "" },
		extras: { ...extras, branchId: "uuid-done" },
	});
	const failed = resumeBody(answer("failed", {}, "The job failed."), extras, data);
	assert.equal(failed.success, true);
	assert.deepEqual(failed.extras, { ...extras, branchId: "uuid-failed" });
	const plain = resumeBody(answer("failed", {}, "The job failed."), extras, {});
	assert.equal(plain.success, false);
	assert.equal(plain.errorMessage, "The job failed.");
});

test("actions: post a video approves and posts it, never through publish (no QC or copy on our models)", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const { toolKinds } = await import("../integrations/highlevel-workflows/backends");
	assert.equal(toolKinds("publish"), null);
	const calls: Array<{ tool?: string; args?: Record<string, unknown> }> = [];
	const invoke = (async (_u: string, body: { tool?: string; args?: Record<string, unknown> }) => {
		calls.push(body);
		return { status: 200, body: { result: body.tool === "queue_post_now" ? { ok: true, status: "posting" } : { item: { id: "q1" } } } };
	}) as never;
	const none = async () => [];
	const { supabase } = fakeSupabase({});
	const out = await handleActionCall("post_video", call({ videoId: "q1", accountIds: ["a1"] }), { supabase, locations, invoke, backends: none });
	assert.equal((out.body as { branchId: string }).branchId, "done");
	assert.deepEqual(calls.map((c) => c.tool), ["queue_approve", "queue_post_now"]);
	const { __workflowSave: stamp, ...plain } = calls[0].args ?? {};
	assert.deepEqual(plain, { id: "q1", accountIds: ["a1"], userApproved: true }, "the step is the person's own yes");
	// Every tool call says where a file would go: the workflow's own location, never the account's other places.
	const { verifyWorkflowSave } = await import("../lib/fleet/workflow-stamp");
	assert.deepEqual(verifyWorkflowSave(stamp, "u-paid"), { target: "highlevel", scope: "location", id: "loc1", location: "loc1" });
	// A video from a link is added first. Nobody decided on it, which the approval says (lib/mcp/approval.ts noteApproval).
	const allOf = async (data: Record<string, unknown>) => {
		calls.length = 0;
		await handleActionCall("post_video", call({ accountIds: ["a1"], ...data }), { supabase: fakeSupabase({}).supabase, locations, invoke, backends: none });
		return calls.map((c) => [c.tool, c.args?.__workflowPost]);
	};
	const scheduledFor = "2099-01-06T09:00:00.000Z";
	assert.deepEqual(await allOf({ videoUrl: "https://cdn.test/v.mp4" }), [["queue_add_video", undefined], ["queue_approve", true], ["queue_post_now", undefined]]);
	assert.deepEqual(await allOf({ videoUrl: "https://cdn.test/v.mp4", scheduledFor }), [["queue_add_video", undefined], ["queue_schedule", true]]);
	assert.deepEqual(await allOf({ videoId: "q1", scheduledFor }), [["queue_schedule", undefined]]);
	// No account took it: Failed, not Done.
	const refused = (async (_u: string, body: { tool?: string }) => ({
		status: 200,
		body: { result: body.tool === "queue_post_now" ? { ok: false, status: "failed" } : {} },
	})) as never;
	const failed = await handleActionCall("post_video", call({ videoId: "q1", accountIds: ["a1"] }), { supabase: fakeSupabase({}).supabase, locations, invoke: refused, backends: none });
	assert.equal((failed.body as { branchId: string }).branchId, "failed");
});

test("actions: a pipeline run with nothing connected says what to connect, as a render does, and runs nothing", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const none = async () => [];
	const invoke = (async () => assert.fail("nothing runs")) as never;
	const reasons = [];
	for (const [key, data] of [["render_template", { templateId: "t1" }], ["generate_pipeline_videos", { pipelineId: "p1" }]] as const) {
		const out = (await handleActionCall(key, call(data), { supabase: fakeSupabase({}).supabase, locations, invoke, backends: none })).body as { branchId: string; reason: string };
		assert.equal(out.branchId, "limit_reached", key);
		reasons.push(out.reason);
	}
	assert.match(reasons[0], /^This needs a backend for .+\. Connect one under Workflows in /);
	assert.equal(reasons[1], reasons[0]);
});

test("resume: a refused location token is followed by the agency's, and other answers are not", async () => {
	const { sendResume, resumeAgain } = await import("../integrations/highlevel-workflows/resume");
	const refused = { ok: false, status: 401, error: "HighLevel answered 401" };
	const fine = { ok: true, status: 200, error: "" };
	const poster = (answers: Record<string, unknown>) => {
		const asked: string[] = [];
		return { asked, post: (async (_u: string, _b: unknown, _l: string | null, as = "location") => (asked.push(as), answers[as])) as never };
	};
	const both = poster({ location: refused, agency: fine });
	assert.equal((await sendResume("u", {}, "l1", both.post)).as, "agency");
	assert.deepEqual(both.asked, ["location", "agency"]);
	const first = poster({ location: fine });
	assert.equal((await sendResume("u", {}, "l1", first.post)).as, "location");
	const bad = poster({ location: { ok: false, status: 422, error: "bad body" } });
	assert.equal((await sendResume("u", {}, "l1", bad.post)).status, 422);
	assert.deepEqual(bad.asked, ["location"]);
	const none = await sendResume("u", {}, "l1", poster({ location: refused, agency: { ok: false, status: 0, error: "No valid agency connection for this location." } }).post);
	assert.equal(none.status, 401);
	assert.match(none.error, /As the location: .*401.*As the agency: No valid agency/);
	assert.equal(resumeAgain(none), true);
	assert.equal(resumeAgain({ ok: false, status: 0, error: "socket" }), true);
	assert.equal(resumeAgain({ ok: false, status: 0, error: "timeout", timedOut: true }), false);
	assert.equal(resumeAgain({ ok: false, status: 422, error: "" }), false);
});

/** A paused step and its job, in a database in memory. */
function pausedWorld(now: number, runs: Array<Record<string, unknown>>, jobs: Array<Record<string, unknown>>) {
	const at = new Date(now - 60_000).toISOString();
	return fakeTables({
		ghl_workflow_runs: runs.map((r) => ({
			key: "narrate", kind: "action", status: "paused", location_id: "loc1", extras: { stepId: "s1" }, result: { data: {}, fields: {} },
			created_at: at, updated_at: at, attempts: 0, error: null, ...r,
		})),
		mcp_jobs: jobs.map((j) => ({ user_id: "u-paid", tool: "ai_preview_voice", args: {}, progress: null, result: null, error: null, attempts: 0, instance_id: null, started_at: null, updated_at: at, ...j })),
		ghl_locations: [{ id: "row1", location_id: "loc1", connection_id: "conn1", user_id: "u-paid", is_active: true, updated_at: at }],
		ghl_connections: [{ id: "conn1", user_id: "u-paid", company_id: "co1" }],
		ghl_connection_users: [],
	});
}

test("resume: a call that did not get through leaves the step paused and is sent again later", async () => {
	const { resumeFinishedRuns, RESUME_TRIES } = await import("../integrations/highlevel-workflows/resume");
	const now = Date.now();
	const world = pausedWorld(now, [{ id: "r1", job_id: "j1" }], [{ id: "j1", status: "done", result: { samples: [{ previewUrl: "https://f/a.wav" }] } }]);
	const db = world.client as never;
	const row = world.tables.ghl_workflow_runs[0];
	let ok = false;
	let calls = 0;
	const post = (async () => {
		calls += 1;
		return ok ? { ok: true, status: 200, error: "" } : { ok: false, status: 503, error: "HighLevel answered 503" };
	}) as never;
	assert.equal(await resumeFinishedRuns(db, now, post), 0);
	assert.equal(row.status, "paused");
	assert.equal(row.attempts, 1);
	assert.match(String(row.error), /Resume failed: HighLevel answered 503/);
	// Not at once.
	row.updated_at = new Date(now).toISOString();
	await resumeFinishedRuns(db, now + 30_000, post);
	assert.equal(calls, 1);
	ok = true;
	assert.equal(await resumeFinishedRuns(db, now + 5 * 60_000, post), 1);
	assert.equal(row.status, "done");
	assert.equal(row.error, null);
	assert.equal((row.result as { resumedAs?: string }).resumedAs, "location");
	// The last try is the last: the run is then closed with its reason.
	ok = false;
	Object.assign(row, { status: "paused", attempts: RESUME_TRIES - 1, updated_at: new Date(now - 60 * 60_000).toISOString() });
	await resumeFinishedRuns(db, now, post);
	assert.equal(row.status, "done");
	assert.match(String(row.error), /Resume failed/);
});

test("resume: whichever answers of the database are lost, HighLevel is told once that the step has ended", async (t) => {
	const { resumeFinishedRuns } = await import("../integrations/highlevel-workflows/resume");
	t.mock.method(console, "warn", () => {});
	// The waits before a write is sent again.
	t.mock.method(globalThis, "setTimeout", ((then: () => void) => setImmediate(then)) as never);
	const now = Date.now();
	const fine = { ok: true, status: 200, error: "" };
	const down = { ok: false, status: 503, error: "HighLevel answered 503" };
	/** What HighLevel answered, pass after pass, while `many` calls to the database from number `from` on get no answer. `did`: they are done all the same. */
	const passes = async (answers: Array<typeof fine>, from: number, many: number, did: boolean) => {
		const world = pausedWorld(now, [{ id: "r1", job_id: "j1" }], [{ id: "j1", status: "done", result: { samples: [{ previewUrl: "https://f/a.wav" }] } }]);
		const query = Object.getPrototypeOf(world.client.from("ghl_workflow_runs")) as { run: () => unknown };
		const { run } = query;
		let calls = 0;
		const lossy = t.mock.method(query, "run", function (this: unknown) {
			const lost = calls >= from && calls < from + many;
			calls += 1;
			const answer = lost && !did ? null : run.call(this);
			return lost ? { data: null, error: { message: "TypeError: fetch failed" } } : answer;
		});
		const told: number[] = [];
		const post = (async () => {
			const answer = answers[told.length] ?? fine;
			told.push(answer.status);
			return answer;
		}) as never;
		// A pass that broke off is only logged (upkeep.ts), and the next one tries again.
		for (const min of [0, 5, 20, 60, 120, 300, 600]) await resumeFinishedRuns(world.client as never, now + min * 60_000, post).catch(() => 0);
		lossy.mock.restore();
		const [row] = world.tables.ghl_workflow_runs;
		return { told, status: row.status, calls };
	};
	for (const answers of [[fine], [down, fine]]) {
		const expected = answers.map((a) => a.status);
		const plain = await passes(answers, 0, 0, true);
		assert.deepEqual([plain.told, plain.status], [expected, "done"]);
		for (let from = 0; from < plain.calls; from++) {
			for (const many of [1, 4]) for (const did of [true, false]) {
				const { told, status } = await passes(answers, from, many, did);
				assert.deepEqual([told, status], [expected, "done"], `${many} from call ${from} on, ${did ? "done" : "not done"}`);
			}
		}
	}
});

test("resume: two servers at once send a step on once, also when one of them gets no answer to its claim", async (t) => {
	const { resumeFinishedRuns } = await import("../integrations/highlevel-workflows/resume");
	t.mock.method(globalThis, "setTimeout", ((then: () => void) => setImmediate(then)) as never);
	const now = Date.now();
	for (const lost of [0, 1, 2]) {
		const world = pausedWorld(now, [{ id: "r1", job_id: "j1" }], [{ id: "j1", status: "done", result: { samples: [{ previewUrl: "https://f/a.wav" }] } }]);
		const query = Object.getPrototypeOf(world.client.from("ghl_workflow_runs")) as { run: () => unknown };
		const { run } = query;
		let claims = 0;
		const lossy = t.mock.method(query, "run", function (this: { op: string; table: string }) {
			const answer = run.call(this);
			if (this.op !== "update" || this.table !== "ghl_workflow_runs") return answer;
			claims += 1;
			return claims === lost ? { data: null, error: { message: "TypeError: fetch failed" } } : answer;
		});
		let told = 0;
		const post = (async () => (told++, { ok: true, status: 200, error: "" })) as never;
		await Promise.all([1, 2].map(() => resumeFinishedRuns(world.client as never, now, post)));
		lossy.mock.restore();
		assert.deepEqual([told, world.tables.ghl_workflow_runs[0].status], [1, "done"], `the answer to claim ${lost} is lost`);
	}
});

/** The row of a step that was answered at once, whose contact HighLevel holds. It is due. */
const answered = (now: number, over: Record<string, unknown> = {}) => ({
	id: "r1", key: "render_template", status: "limit", error: "The limit is reached.", job_id: null, resume_at: new Date(now - 1_000).toISOString(),
	result: { data: { branches: [{ id: "uuid-limit", name: "Limit reached" }, { id: "uuid-done", name: "Done" }] }, fields: {} }, ...over,
});

test("resume: a step that was answered at once is sent on along the branch of its answer, when its time has come and once", async () => {
	const { resumeAnsweredRuns } = await import("../integrations/highlevel-workflows/resume");
	const now = Date.now();
	const world = pausedWorld(now, [
		answered(now),
		answered(now, { id: "r2", status: "failed", error: "The template is gone", result: { data: {}, fields: { videoId: "v1" } } }),
		answered(now, { id: "r3", status: "done", error: null, result: { ...answered(now).result, fields: { sourceId: "s1" }, charge: "c1" } }),
		answered(now, { id: "r4", resume_at: new Date(now + 5_000).toISOString() }),
		answered(now, { id: "r5", resume_at: null }),
		{ id: "r6", job_id: "j1" },
	], []);
	const sent: Array<Record<string, unknown>> = [];
	const post = (async (_url: string, body: Record<string, unknown>) => (sent.push(body), { ok: true, status: 200, error: "" })) as never;
	assert.equal(await resumeAnsweredRuns(world.client, now, post), 3);
	const extras = (branchId: string) => ({ stepId: "s1", branchId });
	assert.deepEqual(sent, [
		{ success: true, successMessage: "The limit is reached.", executionResponse: { ok: false, branchId: "uuid-limit", reason: "The limit is reached." }, extras: extras("uuid-limit") },
		{ success: false, errorMessage: "The template is gone", executionResponse: { videoId: "v1", ok: false, branchId: "failed", reason: "The template is gone" }, extras: extras("failed") },
		{ success: true, successMessage: "Done", executionResponse: { sourceId: "s1", ok: true, branchId: "uuid-done", reason: "" }, extras: extras("uuid-done") },
	]);
	const row = (id: string) => world.tables.ghl_workflow_runs.find((r) => r.id === id) as Record<string, unknown> & { result: Record<string, unknown> };
	assert.deepEqual(["r1", "r2", "r3"].map((id) => [row(id).status, row(id).resume_at, row(id).result.resumedAs]), [["limit", null, "location"], ["failed", null, "location"], ["done", null, "location"]]);
	assert.deepEqual([row("r3").result.charge, row("r6").status], ["c1", "paused"], "what the row said stays, and one that waits for its job does so");
	assert.deepEqual([await resumeAnsweredRuns(world.client, now, post), await resumeAnsweredRuns(world.client, now + 60_000, post), sent.length], [0, 1, 4], "the one whose time had not come");
	// One of them alone, as the server that answered it does.
	const two = pausedWorld(now, [answered(now), answered(now, { id: "r2" })], []);
	assert.equal(await resumeAnsweredRuns(two.client, now, post, now, "r2"), 1);
	assert.deepEqual(two.tables.ghl_workflow_runs.map((r) => r.resume_at === null), [false, true]);
});

test("resume: a step answered at once that HighLevel did not take is sent again later, a few times; one it refused, or may have taken, is not", async () => {
	const { resumeAnsweredRuns, RESUME_TRIES } = await import("../integrations/highlevel-workflows/resume");
	const now = Date.now();
	const at = (min: number) => now + min * 60_000;
	const busy = { ok: false, status: 503, error: "HighLevel answered 503" };
	const play = (answer: Record<string, unknown>) => {
		const world = pausedWorld(now, [answered(now)], []);
		let calls = 0;
		const pass = async (when: number) => {
			const before = calls;
			await resumeAnsweredRuns(world.client, when, (async () => (calls++, answer)) as never);
			return calls - before;
		};
		const row = world.tables.ghl_workflow_runs[0] as Record<string, unknown> & { result: Record<string, unknown> };
		return { pass, row, answer };
	};
	const again = play({ ...busy });
	assert.deepEqual([await again.pass(now), await again.pass(at(1)), await again.pass(at(3)), await again.pass(at(6)), await again.pass(at(8))], [1, 0, 1, 0, 1]);
	assert.deepEqual([again.row.status, again.row.error, again.row.attempts, again.row.result.resumeError], ["limit", "The limit is reached.", 3, "HighLevel answered 503"]);
	Object.assign(again.answer, { ok: true, status: 200, error: "" });
	assert.equal(await again.pass(at(30)), 1);
	assert.deepEqual([again.row.resume_at, again.row.result.resumeError, again.row.result.resumedAs], [null, undefined, "location"]);
	const never = play(busy);
	let tries = 0;
	for (let hour = 0; hour < 24; hour++) tries += await never.pass(at(60 * hour));
	assert.deepEqual([tries, never.row.resume_at], [RESUME_TRIES, null]);
	for (const last of [{ ok: false, status: 422, error: "The contact is not here" }, { ok: false, status: 0, error: "timeout", timedOut: true }]) {
		const once = play(last);
		assert.deepEqual([await once.pass(now), await once.pass(at(600)), once.row.resume_at, once.row.result.resumeError], [1, 0, null, last.error]);
	}
});

test("resume: a step answered at once is sent on once by two servers, and whichever answers of the database are lost", async (t) => {
	const { resumeAnsweredRuns } = await import("../integrations/highlevel-workflows/resume");
	t.mock.method(console, "warn", () => {});
	// The waits before a write is sent again.
	t.mock.method(globalThis, "setTimeout", ((then: () => void) => setImmediate(then)) as never);
	const now = Date.now();
	/** How often HighLevel was told, pass after pass, while `many` calls to the database from number `from` on get no answer. `did`: they are done all the same. */
	const passes = async (servers: number, from: number, many: number, did: boolean) => {
		const world = pausedWorld(now, [answered(now)], []);
		const query = Object.getPrototypeOf(world.client.from("ghl_workflow_runs")) as { run: () => unknown };
		const { run } = query;
		let calls = 0;
		const lossy = t.mock.method(query, "run", function (this: unknown) {
			const lost = calls >= from && calls < from + many;
			calls += 1;
			const answer = lost && !did ? null : run.call(this);
			return lost ? { data: null, error: { message: "TypeError: fetch failed" } } : answer;
		});
		let told = 0;
		const post = (async () => (told++, { ok: true, status: 200, error: "" })) as never;
		for (const min of [0, 5, 20, 60, 120, 300, 600]) await Promise.all(Array.from({ length: servers }, () => resumeAnsweredRuns(world.client, now + min * 60_000, post).catch(() => 0)));
		lossy.mock.restore();
		return { told, due: world.tables.ghl_workflow_runs[0].resume_at, calls };
	};
	for (const servers of [1, 2]) {
		const plain = await passes(servers, 0, 0, true);
		assert.deepEqual([plain.told, plain.due], [1, null]);
		for (let from = 0; from < plain.calls; from++) {
			for (const many of [1, 4]) for (const did of [true, false]) {
				const { told, due } = await passes(servers, from, many, did);
				assert.deepEqual([told, due], [1, null], `${servers} server(s), ${many} from call ${from} on, ${did ? "done" : "not done"}`);
			}
		}
	}
});

test("resume: more waiting steps than one read takes do not keep a finished one from going on", async () => {
	const { resumeFinishedRuns } = await import("../integrations/highlevel-workflows/resume");
	const now = Date.now();
	const id = (n: number) => String(n).padStart(4, "0");
	const many = Array.from({ length: 230 }, (_, n) => n);
	const world = pausedWorld(
		now,
		many.map((n) => ({ id: `r${id(n)}`, job_id: `j${id(n)}` })),
		many.map((n) => ({ id: `j${id(n)}`, status: n === 229 ? "done" : "running", result: n === 229 ? { samples: [{ previewUrl: "https://f/a.wav" }] } : null })),
	);
	const sent: Array<Record<string, unknown>> = [];
	const post = (async (_url: string, body: Record<string, unknown>) => {
		sent.push(body);
		return { ok: true, status: 200, error: "" };
	}) as never;
	assert.equal(await resumeFinishedRuns(world.client as never, now, post), 1);
	assert.equal((sent[0].executionResponse as { audioUrl: string }).audioUrl, "https://f/a.wav");
	assert.equal(world.tables.ghl_workflow_runs.filter((r) => r.status === "paused").length, 229);
});

test("upkeep: steps that ended go on also when the triggers could not be read", async () => {
	const { runWorkflowUpkeep } = await import("../integrations/highlevel-workflows");
	const world = pausedWorld(Date.now(), [{ id: "r1", job_id: "j1" }], [{ id: "j1", status: "running" }]);
	const read: string[] = [];
	const db = {
		...world.client,
		from: (table: string) => {
			read.push(table);
			if (table === "ghl_workflow_subscriptions") throw new Error("the read broke off");
			return world.client.from(table);
		},
	};
	const [warn, said] = [console.warn, [] as string[]];
	console.warn = (...parts: unknown[]) => void said.push(parts.join(" "));
	try {
		await runWorkflowUpkeep(db as never);
	} finally {
		console.warn = warn;
	}
	assert.match(said.join("\n"), /triggers not read: the read broke off/);
	assert.ok(read.indexOf("ghl_workflow_runs") > read.indexOf("ghl_workflow_subscriptions"), read.join(", "));
});

test("resume: a pass that ran out of time sends nobody else on, and the next one goes on from there", async () => {
	const { resumeFinishedRuns } = await import("../integrations/highlevel-workflows/resume");
	const ids = ["r1", "r2", "r3"];
	const world = pausedWorld(
		Date.now(),
		ids.map((id) => ({ id, job_id: `j-${id}`, extras: { stepId: id } })),
		ids.map((id) => ({ id: `j-${id}`, status: "done", result: { samples: [{ previewUrl: "https://f/a.wav" }] } })),
	);
	const real = Date.now;
	let clock = real();
	const sent: string[] = [];
	const post = (async (_url: string, body: { extras: { stepId: string } }) => {
		sent.push(body.extras.stepId);
		clock += 10_000;
		return { ok: true, status: 200, error: "" };
	}) as never;
	const pass = (began: number) => resumeFinishedRuns(world.client as never, clock, post, began);
	Date.now = () => clock;
	try {
		// The upkeep it is part of has had its time already: nobody's row says that they went on.
		assert.equal(await pass(clock - 18_001), 0);
		assert.ok(world.tables.ghl_workflow_runs.every((r) => r.status === "paused"));
		assert.equal(await pass(clock), 2);
		assert.deepEqual(world.tables.ghl_workflow_runs.map((r) => r.status), ["done", "done", "paused"]);
		assert.equal(await pass(clock), 1);
		assert.deepEqual(sent, ids);
	} finally {
		Date.now = real;
	}
});

test("upkeep: a contact goes on while machines are still looked after, and a failure of one part ends no other", async () => {
	const { runWorkflowUpkeep } = await import("../integrations/highlevel-workflows");
	const [warn, fetched, said] = [console.warn, globalThis.fetch, [] as string[]];
	console.warn = (...parts: unknown[]) => void said.push(parts.join(" "));
	let wentOn: () => void = () => undefined;
	const contactWentOn = new Promise<void>((done) => {
		wentOn = done;
	});
	globalThis.fetch = (async (url: string) => {
		if (url.includes("resume-action")) wentOn();
		return new Response("{}", { status: 200 });
	}) as never;
	/** The database, where the machines' rows come only after `wait`. */
	const slowMachines = (wait: () => Promise<unknown>, broken = "") => {
		const world = pausedWorld(Date.now(), [{ id: "r1", job_id: "j1" }], [{ id: "j1", status: "done", result: { samples: [{ previewUrl: "https://f/a.wav" }] } }]);
		const seen = { machines: false };
		const from = (table: string) => {
			if (table === broken) throw new Error("the read broke off");
			if (table !== "ghl_workflow_backends") return world.client.from(table);
			const q: Record<string, unknown> = {};
			for (const m of ["select", "eq", "in", "is", "not", "order", "limit", "gt", "neq", "or"]) q[m] = () => q;
			// biome-ignore lint/suspicious/noThenProperty: a query is awaited
			q.then = (done: (v: unknown) => unknown) =>
				wait().then(() => {
					seen.machines = true;
					return done({ data: [], error: null });
				});
			return q;
		};
		return { world, seen, db: { ...world.client, from } as never };
	};
	try {
		const slow = slowMachines(() => contactWentOn);
		await runWorkflowUpkeep(slow.db);
		assert.deepEqual([slow.world.tables.ghl_workflow_runs[0].status, slow.seen.machines], ["done", true]);
		const broken = slowMachines(() => new Promise((r) => setTimeout(r, 20)), "ghl_workflow_runs");
		await runWorkflowUpkeep(broken.db);
		assert.ok(broken.seen.machines, "the pass lasts until every part is over");
		assert.match(said.join("\n"), /held steps not read: the read broke off/);
	} finally {
		console.warn = warn;
		globalThis.fetch = fetched;
	}
});

test("resume: a job that is run again is waited for, one that is gone or a day old is not, and an unread one changes nothing", async () => {
	const { resumeFinishedRuns } = await import("../integrations/highlevel-workflows/resume");
	const now = Date.now();
	const ago = (ms: number) => new Date(now - ms).toISOString();
	const world = pausedWorld(
		now,
		[
			// Failed on a machine a moment ago: the queue runs it once more.
			{ id: "r1", job_id: "j1" },
			// Failed and run again under another id, which finished.
			{ id: "r2", job_id: "j2" },
			{ id: "r3", job_id: "gone" },
			{ id: "r4", job_id: "j4", created_at: ago(25 * 60 * 60_000) },
			// A day old and finished: done, not late.
			{ id: "r5", job_id: "j5", created_at: ago(25 * 60 * 60_000) },
		],
		[
			{ id: "j1", status: "error", error: "Failed to fetch", instance_id: "box1", updated_at: ago(5_000) },
			{ id: "j2", status: "error", error: "Failed to fetch", args: { __retryJobId: "j2b" }, updated_at: ago(60 * 60_000) },
			{ id: "j2b", status: "done", result: { samples: [{ previewUrl: "https://f/second.wav" }] } },
			{ id: "j4", status: "pending" },
			{ id: "j5", status: "done", result: { samples: [{ previewUrl: "https://f/late.wav" }] } },
		],
	);
	const post = (async () => ({ ok: true, status: 200, error: "" })) as never;
	const byId = (id: string) => world.tables.ghl_workflow_runs.find((r) => r.id === id) as Record<string, unknown>;
	const { isRetryableBrowserError } = await import("../lib/mcp/retryable");
	assert.ok(isRetryableBrowserError("Failed to fetch"), "an error the queue runs again after");
	// First with a database that does not answer for the jobs: nothing may change.
	const from = world.client.from;
	world.client.from = (table: string) => {
		const q = from(table);
		if (table !== "mcp_jobs") return q;
		const down: Record<string, unknown> = {};
		for (const m of ["select", "in", "eq"]) down[m] = () => down;
		// biome-ignore lint/suspicious/noThenProperty: a query is awaited
		down.then = (done: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: "timeout" } }).then(done);
		return down;
	};
	assert.equal(await resumeFinishedRuns(world.client as never, now, post), 0);
	assert.ok(world.tables.ghl_workflow_runs.every((r) => r.status === "paused"));
	world.client.from = from;
	assert.equal(await resumeFinishedRuns(world.client as never, now, post), 4);
	assert.equal(byId("r1").status, "paused");
	assert.equal(byId("r2").status, "done");
	assert.deepEqual([byId("r3").status, byId("r3").error], ["failed", "The job is gone."]);
	assert.deepEqual([byId("r4").status, byId("r4").error], ["failed", "The job did not finish within a day."]);
	assert.equal(world.tables.mcp_jobs.find((j) => j.id === "j4")?.status, "error", "its machines are not kept for it any longer");
	assert.equal(byId("r5").status, "done");

	// The answer HighLevel did not take the first time says the same the second time, when the job is already ended.
	const late = pausedWorld(now, [{ id: "r6", job_id: "j6", created_at: ago(25 * 60 * 60_000) }], [{ id: "j6", status: "pending" }]);
	const sent: Array<{ status: number; reason: unknown }> = [];
	const answers = [503, 200];
	const twice = (async (_url: string, body: { executionResponse?: { reason?: unknown } }) => {
		const status = answers.shift() ?? 200;
		sent.push({ status, reason: body.executionResponse?.reason });
		return { ok: status === 200, status, error: status === 200 ? "" : "busy" };
	}) as never;
	await resumeFinishedRuns(late.client as never, now, twice);
	assert.equal(late.tables.ghl_workflow_runs[0].status, "paused", "HighLevel did not take it");
	late.tables.ghl_workflow_runs[0].updated_at = ago(0);
	await resumeFinishedRuns(late.client as never, now + 10 * 60_000, twice);
	assert.deepEqual(sent, [
		{ status: 503, reason: "The job did not finish within a day." },
		{ status: 200, reason: "The job did not finish within a day." },
	]);
	assert.equal(late.tables.ghl_workflow_runs[0].status, "failed");
});

test("named keys: a step chooses one by name; Automatic never does, and a removed one is refused, not replaced", async () => {
	const { handleActionCall, saveTarget } = await import("../integrations/highlevel-workflows/actions");
	const { choiceValue, effectiveBackends, parseBackendChoice, payerRows, pickBackends } = await import("../integrations/highlevel-workflows/backends");
	const { backendChoices } = await import("../integrations/highlevel-workflows/options");
	const { cleanKeyName } = await import("../integrations/highlevel-workflows/settings");
	const { workflowKeyRef } = await import("../lib/llm/own-keys/job-tools");
	const { workflowMachineOf, workflowSaveOf } = await import("../lib/fleet/workflow-stamp");
	const A = "a1b2c3d4e5";
	const B = "f6a7b8c9d0";
	const named = { scope: "location" as const, provider: "huggingface" as const, status: "ok" as const, keyId: A, keyName: "Client A" };
	const claude = { scope: "company" as const, provider: "anthropic" as const, status: "ok" as const, keyId: B, keyName: "Marketing" };
	const plain = { scope: "company" as const, provider: "huggingface" as const, status: "ok" as const };
	const rows = [named, claude, plain];

	assert.deepEqual(effectiveBackends(rows), [plain], "a location's named key does not take the place of the agency's default");
	assert.deepEqual(backendChoices("run_on", rows).map((c) => [c.label, c.value]), [
		["Automatic (this location's own, else the agency's)", "auto"],
		["Client A (this location's Hugging Face Space)", `location:huggingface:${A}`],
		["The agency's Hugging Face Space", "company:huggingface"],
	]);
	assert.deepEqual(backendChoices("ai_keys", rows).map((c) => c.label).slice(1), ["Marketing (the agency's Claude key)", "No AI key (open models on the machine it runs on)"]);
	assert.deepEqual(backendChoices("ai_keys", payerRows(rows, "location")).map((c) => c.value), ["auto", "own"], "the payer rule covers named keys too");
	assert.deepEqual(parseBackendChoice(choiceValue(named)), { scope: "location", provider: "huggingface", keyId: A });
	for (const bad of [`location:huggingface:`, `location:huggingface:NOPE`, `location:clore:${A}`, `location:huggingface:${A}:x`]) assert.equal(parseBackendChoice(bad), "invalid", bad);

	const pick = (k: string) => pickBackends(["render"], rows, undefined, { machine: { scope: "location", provider: "huggingface", keyId: k } });
	assert.deepEqual(pick(A), { picks: [{ kind: "render", provider: "huggingface", scope: "location", keyId: A }] });
	assert.match((pick(B) as { refusal: string }).refusal, /not connected/);
	assert.match((pickBackends(["render"], [named], undefined) as { refusal: string }).refusal, /Named keys are used only by a step that chooses one/);
	assert.match((saveTarget(`location:huggingface:${B}`, rows, "co1", "loc1") as { refusal: string }).refusal, /not connected/);
	assert.equal(cleanKeyName("  Client   A "), "Client A");
	assert.equal(cleanKeyName("x".repeat(41)), null);
	assert.equal(cleanKeyName("  "), null);

	const seen: Array<{ args?: Record<string, unknown> }> = [];
	const invoke = (async (_u: string, body: { args?: Record<string, unknown> }) => {
		seen.push(body);
		return { status: 200, body: { result: { status: "running", jobId: "j" } } };
	}) as never;
	const base = { locations, invoke, backends: async () => rows, payer: async () => "agency" as const, supabase: fakeSupabase({}).supabase };
	await handleActionCall("write_social_copy", call({ videoId: "v1", aiKey: choiceValue(claude), runOn: choiceValue(named), saveTo: choiceValue(named) }), base);
	assert.deepEqual(workflowKeyRef(seen[0].args, "u-paid"), { scope: "company", id: `co1~${B}`, provider: "anthropic" });
	assert.equal(workflowMachineOf(seen[0].args, "u-paid"), `wf-hfspace-l-loc1-k${A}`);
	seen.length = 0;
	await handleActionCall("render_template", call({ templateId: "t1", runOn: choiceValue(named), saveTo: choiceValue(named) }), base);
	assert.deepEqual(workflowSaveOf(seen[0].args, "u-paid"), { target: "huggingface", scope: "location", id: `loc1~${A}`, location: "loc1" });
});

test("connections: a replaced key is written over the row that is there, which stays when the new one cannot be kept", async () => {
	const { openRowSecret, saveBackend } = await import("../integrations/highlevel-workflows/backend-store");
	process.env.GHL_SHARED_SECRET ??= "shared-secret-for-tests";
	const world = fakeTables({ ghl_workflow_backends: [] });
	const save = (scope: "company" | "location", id: string, secret: string) =>
		saveBackend(world.client, { scope, id }, "clore", { secret, details: { keep: "1" }, accountName: null, hint: "", status: "ok" }, "u1");
	const rows = () => world.tables.ghl_workflow_backends as Array<Parameters<typeof openRowSecret>[1] & { id: string; status: string; message: string | null }>;
	const secrets = () => Promise.all(rows().map((r) => openRowSecret(world.client, r)));
	assert.equal(await save("company", "co1", "the-agency-key"), null);
	assert.equal(await save("company", "co1~a1b2c3d4e5", "its-named-key"), null);
	assert.equal(await save("location", "loc1", "the-location-key"), null);
	assert.deepEqual(await secrets(), ["the-agency-key", "its-named-key", "the-location-key"]);
	const [{ id }] = rows();
	Object.assign(rows()[0], { status: "needs_reconnect", message: "Clore did not accept the key." });
	// No new row can be made now: without the old one, nobody could cancel the machines rented with that key.
	world.failInsert.add("ghl_workflow_backends");
	assert.equal(await save("company", "co1", "a-newer-key"), null);
	assert.deepEqual(await secrets(), ["a-newer-key", "its-named-key", "the-location-key"]);
	assert.deepEqual([rows()[0].id, rows()[0].status, rows()[0].message], [id, "ok", null]);
	assert.equal(await save("location", "loc2", "another-location"), "insert failed");
	assert.equal(rows().length, 3);
});
