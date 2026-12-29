/**
 * HighLevel workflow triggers and actions:
 * the catalog, subscriptions, which rows make which events, filters, limits,
 * how an action's form becomes tool calls, and the action handler's answers.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ACTIONS, TRIGGERS } from "../integrations/highlevel-workflows/catalog";
import {

	ActionInputError,
	actionOutput,
	classifyInvoke,
	effectiveLimits,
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

test("queue rows: review, approval, posts and failures", () => {
	const [review] = queueRowEvents(queueRow({}));
	assert.equal(review.trigger, "video_ready_for_review");
	assert.equal(review.dedupe, "video_ready_for_review:q1");
	assert.equal(review.payload.durationSec, 42);
	assert.equal(review.payload.previewUrl, "https://example.com/p");

	const [approved] = queueRowEvents(queueRow({ status: "approved" }));
	assert.equal(approved.payload.decision, "approved");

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

	assert.deepEqual(queueRowEvents(queueRow({ status: "pending" })), []);
});

test("a rejection fires only for a video that was still waiting", () => {
	const now = new Date("2026-12-11T10:00:00Z");
	const e = rejectionEvent({ id: "q1", user_id: "u1", status: "reviewing", clip_title: "Hook", pipeline_id: "p1" }, "me@example.com", now);
	assert.equal(e?.payload.decision, "rejected");
	assert.equal(e?.payload.decidedBy, "me@example.com");
	assert.equal(rejectionEvent({ id: "q1", user_id: "u1", status: "posted", clip_title: null, pipeline_id: null }, "", now), null);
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
	assert.deepEqual(actionOutput("write_social_copy", { social_meta: { general: { title: "T", description: "D", hashtags: ["#a", "#b"] } } }, { videoId: "q" }), {
		videoId: "q",
		title: "T",
		caption: "D",
		hashtags: "#a #b",
	});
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
		return { status: 200, body: { ok: true, branchId: "done", reason: "", jobId: "j9" } as never };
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
	assert.deepEqual(backendChoices("ai_keys", payerRows(rows, "location")).map((c) => c.value), ["auto"]);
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

	// A cloned voice needs a graphics card, which a Space has not: refused with the reason, not left waiting.
	seen.length = 0;
	const cloned = (await handleActionCall("narrate", call({ text: "Hello", voiceId: "clone:0b9b1a2e-0000-4000-8000-000000000000" }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...hfOwn })).body as Record<string, unknown>;
	assert.equal(cloned.branchId, "failed");
	assert.match(JSON.stringify(cloned), /cloned voice needs a machine with a graphics card/);
	assert.equal(seen.length, 0);

	// A pipeline run starts jobs of its own that would not follow the Space: not available yet, nothing runs.
	seen.length = 0;
	const out = (await handleActionCall("generate_pipeline_videos", call({ pipelineId: "p1" }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...hfOwn })).body as Record<string, unknown>;
	assert.equal(out.branchId, "limit_reached");
	assert.equal(seen.length, 0);

	// Even with every kind runnable (AI images and video on the Space too, writing on a key), still held back.
	const everything = {
		...OWN,
		backends: async () => [
			{ scope: "company" as const, provider: "huggingface" as const, status: "ok" as const },
			{ scope: "company" as const, provider: "anthropic" as const, status: "ok" as const },
		],
		runnable: new Set(["huggingface:voice", "huggingface:render", "huggingface:media", "anthropic:writing"]),
	};
	const held = (await handleActionCall("generate_pipeline_videos", call({ pipelineId: "p1" }), { supabase: fakeSupabase({}).supabase, invoke, locations, ...everything })).body as Record<string, unknown>;
	assert.equal(held.branchId, "limit_reached");
	assert.match(String(held.error ?? held.message ?? JSON.stringify(held)), /pipelines and videos made from clips or a CSV are not available yet/);
	assert.equal(seen.length, 0);
});

test("a saved call run from a workflow carries the stamps of its own tool's kinds", async () => {
	const { performAction } = await import("../integrations/highlevel-workflows/actions");
	const { toolKinds } = await import("../integrations/highlevel-workflows/backends");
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

test("settings: who may change limits comes from HighLevel's SSO payload", async () => {
	const { editRights } = await import("../integrations/highlevel-workflows/settings");
	assert.deepEqual(editRights(null, "loc1", "co1"), { location: false, company: false });
	assert.deepEqual(editRights({ role: "user", type: "account", activeLocation: "loc1", companyId: "co1" }, "loc1", "co1"), { location: false, company: false });
	assert.deepEqual(editRights({ role: "admin", type: "account", activeLocation: "loc1", companyId: "co1" }, "loc1", "co1"), { location: true, company: false });
	assert.deepEqual(editRights({ role: "admin", type: "account", activeLocation: "loc9", companyId: "co1" }, "loc1", "co1"), { location: false, company: false });
	assert.deepEqual(editRights({ role: "admin", type: "agency", companyId: "co1" }, "loc1", "co1"), { location: true, company: true });
	assert.deepEqual(editRights({ role: "admin", type: "agency", companyId: "co2" }, "loc1", "co1"), { location: false, company: false });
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
	const urls = [...m.triggers.flatMap((t) => t.filters), ...m.actions.flatMap((a) => a.fields)].flatMap((f) => (f.optionsUrl ? [f.optionsUrl] : []));
	assert.ok(urls.length > 0 && urls.every((u) => u.startsWith("https://example.test/api/highlevel-workflows/options?source=")));
	assert.ok(!JSON.stringify(m).includes(process.env.GHL_WORKFLOW_ACTION_SECRET || "never-set-in-tests"));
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
	// No account took it: Failed, not Done.
	const refused = (async (_u: string, body: { tool?: string }) => ({
		status: 200,
		body: { result: body.tool === "queue_post_now" ? { ok: false, status: "failed" } : {} },
	})) as never;
	const failed = await handleActionCall("post_video", call({ videoId: "q1", accountIds: ["a1"] }), { supabase: fakeSupabase({}).supabase, locations, invoke: refused, backends: none });
	assert.equal((failed.body as { branchId: string }).branchId, "failed");
});

test("actions: a pipeline run says it is not available yet even with nothing connected", async () => {
	const { handleActionCall } = await import("../integrations/highlevel-workflows/actions");
	const none = async () => [];
	const out = await handleActionCall("generate_pipeline_videos", call({ pipelineId: "p1" }), { supabase: fakeSupabase({}).supabase, locations, backends: none });
	assert.equal((out.body as { branchId: string }).branchId, "limit_reached");
	assert.match((out.body as { reason: string }).reason, /not available/);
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

test("resume: a call that did not get through leaves the step paused and is sent again later", async () => {
	const { resumeFinishedRuns, RESUME_TRIES } = await import("../integrations/highlevel-workflows/resume");
	const now = Date.now();
	const row: Record<string, unknown> = {
		id: "r1", key: "narrate", kind: "action", status: "paused", location_id: "loc1", job_id: "j1", extras: { stepId: "s1" }, result: { data: {}, fields: {} },
		created_at: new Date(now - 60_000).toISOString(), updated_at: new Date(now).toISOString(), attempts: 0, error: null,
	};
	const db = {
		from(table: string) {
			let patch: Record<string, unknown> | null = null;
			const eqs: Array<[string, unknown]> = [];
			const settle = () => {
				if (table === "mcp_jobs") return { data: [{ id: "j1", status: "done", result: { samples: [{ previewUrl: "https://f/a.wav" }] }, error: null }] };
				if (table !== "ghl_workflow_runs") return { data: [] };
				const hit = eqs.every(([k, v]) => row[k] === v);
				if (hit && patch) Object.assign(row, patch);
				return { data: hit ? [{ ...row }] : [] };
			};
			const q: Record<string, unknown> = {};
			for (const m of ["select", "in", "not", "order", "limit"]) q[m] = () => q;
			q.update = (p: Record<string, unknown>) => ((patch = p), q);
			q.eq = (k: string, v: unknown) => (eqs.push([k, v]), q);
			// biome-ignore lint/suspicious/noThenProperty: a query is awaited
			q.then = (done: (v: unknown) => unknown) => Promise.resolve(settle()).then(done);
			return q;
		},
	} as never;
	let ok = false;
	let calls = 0;
	const post = (async () => ((calls += 1), ok ? { ok: true, status: 200, error: "" } : { ok: false, status: 503, error: "HighLevel answered 503" })) as never;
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
	assert.deepEqual(backendChoices("ai_keys", rows).map((c) => c.label).slice(1), ["Marketing (the agency's Claude key)"]);
	assert.equal(backendChoices("ai_keys", payerRows(rows, "location")).length, 1, "the payer rule covers named keys too");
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
