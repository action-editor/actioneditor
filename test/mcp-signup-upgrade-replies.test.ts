/**
 * When a tool fails because of who the person is, the AI client gets a
 * question to put to them, not a bare failure: a guest is asked to create a
 * free account, an account short of a plan or credits is asked whether to
 * upgrade. Plus the audit bugs around it: the guest AI Scene hop that posted
 * to our API, worker_recycle open to every account and
 * capabilities_find naming support@'s tools.
 *
 *   pnpm exec tsx --test test/mcp-signup-upgrade-replies.test.ts
 *
 * Supabase is a fetch stub answering PostgREST by table.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.PUBLIC_SUPABASE_URL = "https://sb.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
delete process.env.MCP_ADVERTISE_OUTPUT_SCHEMA;
// The support admin is configured per install (lib/livestream/admin.ts); there is no built-in address.
process.env.LIVESTREAM_ADMIN_EMAIL = "ops-admin@example.test";

// ─── stubs ────────────────────────────────────────────────────────────────────

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = {};
const requests: string[] = [];

function setUser(row: Row) {
	tables.api_keys = [{ id: "key1", user_id: row.id, revoked_at: null }];
	tables.users = [row];
}

const MEMBER_USER = { id: "u-member", email: "member@example.com", has_upgraded: true };

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, "https://www.actioneditor.com");
	const method = (init?.method ?? "GET").toUpperCase();
	requests.push(`${method} ${url.host}${url.pathname}`);
	if (url.host !== "sb.test") {
		return new Response(JSON.stringify({ error: "Sign up free to use this.", guest: true }), { status: 401 });
	}
	const table = url.pathname.replace("/rest/v1/", "");
	const rows = method === "GET" ? (tables[table] ?? []) : [];
	return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

async function mcp(body: unknown) {
	const { POST } = await import("../app/api/mcp/route");
	const req = new Request("https://www.actioneditor.com/api/mcp", {
		method: "POST",
		headers: { authorization: "Bearer ec_test_key", "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	// biome-ignore lint/suspicious/noExplicitAny: AppRequest is a Request here
	const res = await POST(req as any);
	return (await res.json()) as { result?: Record<string, unknown>; error?: { message: string } };
}

const call = (name: string, args: Record<string, unknown> = {}) =>
	mcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

function askUserOf(result: Record<string, unknown> | undefined): string {
	const sc = result?.structuredContent as { nextStep?: { askUser?: string } } | undefined;
	return sc?.nextStep?.askUser ?? "";
}

// ─── the reply builders ───────────────────────────────────────────────────────

test("upgradeReply: plan, free credits used, where it runs instead with no plan on sale, no tool in nextStep", async () => {
	const { upgradeReply, upgradePageUrl } = await import("../lib/mcp/account-asks");
	const reply = upgradeReply("source_transcribe", {
		feature: "cloud_compute",
		message: "You've used your free cloud credits for this month. It needs a plan with cloud_compute",
		trial: { bucket: "cloud_transcribe", remaining: 0, limit: 30 },
	}) as { ok: boolean; needsUpgrade: boolean; upgrade: Record<string, unknown>; nextStep: Record<string, unknown> };
	assert.equal(reply.ok, false);
	assert.equal(reply.needsUpgrade, true);
	assert.equal(reply.upgrade.feature, "cloud_compute");
	// Nothing is on sale since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS): no upgrade page, no plan.
	assert.equal(reply.upgrade.url, undefined);
	assert.equal(reply.upgrade.plan, undefined);
	assert.ok(Array.isArray(reply.upgrade.productIds));
	assert.equal(reply.nextStep.tool, undefined, "the chain stops at the question");
	const ask = String(reply.nextStep.askUser);
	assert.match(ask, /source_transcribe needs a plan with cloud processing/);
	assert.match(ask, /used 30 of 30 free cloud credits this month/);
	assert.ok(!ask.includes(upgradePageUrl()));
	assert.match(ask, /No plan with cloud processing is sold on this site\. .*your own device/);
	assert.doesNotMatch(ask, /upgrade/i);
});

test("upgradeAskFromError reads UpgradeRequiredError, 402 McpToolError and the gate's tag", async () => {
	const { upgradeAskFromError, upgradeAskFromText } = await import("../lib/mcp/account-asks");
	const { UpgradeRequiredError } = await import("../lib/plan/entitlements-read");
	const { McpToolError } = await import("../lib/mcp/types");
	const a = upgradeAskFromError(new UpgradeRequiredError("comfy", { bucket: "comfy_generation", remaining: 0 }));
	assert.equal(a?.feature, "comfy");
	assert.equal(a?.trial?.bucket, "comfy_generation");
	assert.equal(upgradeAskFromError(new McpToolError("Running on a cloud GPU box needs a paid plan", 402))?.feature, "cloud_compute");
	const team = upgradeAskFromError(new McpToolError("Sharing with a whole team needs the Team plan.", 402));
	assert.equal(team?.feature, "team_share");
	const { upgradeReply } = await import("../lib/mcp/account-asks");
	const teamAsk = String((upgradeReply("pipeline_share", team!).nextStep as { askUser: string }).askUser);
	assert.match(teamAsk, /^pipeline_share: Sharing with a whole team needs the Team plan\. No plan with team sharing is sold on this site\. Tell the person/);
	const tagged = upgradeAskFromError(new McpToolError("upgrade_required:comfy: AI image and video generation needs a paid plan.", 500));
	assert.equal(tagged?.feature, "comfy");
	assert.equal(tagged?.message, "AI image and video generation needs a paid plan.");
	assert.equal(upgradeAskFromError(new McpToolError("Template not found", 404)), null, "a real failure stays a failure");
	assert.equal(upgradeAskFromText("upgrade_required:nonsense: x"), null);
});

test("signupReply: the free-account question in SIGNUP_COPY words", async () => {
	const { signupReply, signupPageUrl } = await import("../lib/mcp/account-asks");
	const { SIGNUP_COPY } = await import("../lib/plan/upgrade-offers");
	const reply = signupReply("template_render_video", "template_render_video needs a free account: it runs on our servers.", "cloud", {
		promptOpened: true,
	}) as { needsAccount: boolean; nextStep: { askUser: string; tool?: string } };
	assert.equal(reply.needsAccount, true);
	assert.equal(reply.nextStep.tool, undefined);
	assert.ok(reply.nextStep.askUser.includes(SIGNUP_COPY.cloud));
	assert.match(reply.nextStep.askUser, /create a free account/);
	assert.ok(reply.nextStep.askUser.includes(signupPageUrl()));
});

// ─── /api/mcp ────────────────────────────────────────────────────────────────

test("point 1: a tool that throws UpgradeRequiredError answers with the upgrade question, not isError", async () => {
	setUser(MEMBER_USER);
	const { getTool } = await import("../lib/mcp/registry");
	const { UpgradeRequiredError } = await import("../lib/plan/entitlements-read");
	const tool = getTool("pipeline_list");
	assert.ok(tool?.handler);
	const real = tool.handler;
	tool.handler = async () => {
		throw new UpgradeRequiredError("cloud_compute");
	};
	try {
		const res = await call("pipeline_list", {});
		assert.notEqual(res.result?.isError, true, "an upgrade is not a failure");
		const sc = res.result?.structuredContent as { needsUpgrade?: boolean; upgrade?: { feature?: string } };
		assert.equal(sc.needsUpgrade, true);
		assert.equal(sc.upgrade?.feature, "cloud_compute");
		assert.match(askUserOf(res.result), /pipeline_list needs a plan with cloud processing\. No plan with cloud processing is sold on this site/);
	} finally {
		tool.handler = real;
	}
});

test("point 1: a result carrying a 402 upgrade body is the upgrade question too; a plain failure stays isError", async () => {
	setUser(MEMBER_USER);
	const { getTool } = await import("../lib/mcp/registry");
	const tool = getTool("pipeline_list");
	assert.ok(tool?.handler);
	const real = tool.handler;
	try {
		tool.handler = async () => ({ ok: false, error: "This needs a plan with comfy", upgrade: { feature: "comfy" } });
		const res = await call("pipeline_list", {});
		assert.notEqual(res.result?.isError, true);
		assert.equal((res.result?.structuredContent as { upgrade?: { feature?: string } }).upgrade?.feature, "comfy");

		const { McpToolError } = await import("../lib/mcp/types");
		tool.handler = async () => {
			throw new McpToolError("Pipeline not found", 404);
		};
		const failed = await call("pipeline_list", {});
		assert.equal(failed.result?.isError, true, "a genuine failure keeps isError");
	} finally {
		tool.handler = real;
	}
});

test("point 1: mcp_job_status for a job the fleet gate refused gives the same upgrade shape", async () => {
	setUser(MEMBER_USER);
	const { refusedJobError } = await import("../lib/fleet/entitlement-gate");
	const now = new Date().toISOString();
	tables.mcp_jobs = [
		{
			id: "job1",
			user_id: MEMBER_USER.id,
			tool: "editor_animate_scene",
			args: {},
			attempts: 1,
			status: "error",
			progress: null,
			result: null,
			error: refusedJobError("comfy"),
			created_at: now,
			updated_at: now,
			claimed_by: null,
		},
	];
	try {
		const res = await call("mcp_job_status", { jobId: "job1" });
		const sc = res.result?.structuredContent as { ok?: boolean; needsUpgrade?: boolean; upgrade?: { feature?: string } };
		assert.equal(sc.ok, false);
		assert.equal(sc.needsUpgrade, true);
		assert.equal(sc.upgrade?.feature, "comfy");
		assert.match(askUserOf(res.result), /editor_animate_scene needs a plan with AI image and video generation/);
		assert.notEqual(res.result?.isError, true);
	} finally {
		delete tables.mcp_jobs;
	}
});

// ─── /api/mcp/invoke ─────────────────────────────────────────────────────────

test("/api/mcp/invoke checks arguments and answers a thrown upgrade with 402", async () => {
	setUser(MEMBER_USER);
	const { invokeToolForUser } = await import("../lib/mcp/invoke-core");
	const bad = await invokeToolForUser(MEMBER_USER.id, { tool: "mcp_job_status", args: {} });
	assert.equal(bad.status, 400);
	assert.ok(bad.body.retry, "a rejected call carries retry");

	const { getTool } = await import("../lib/mcp/registry");
	const { UpgradeRequiredError } = await import("../lib/plan/entitlements-read");
	const tool = getTool("pipeline_list");
	assert.ok(tool?.handler);
	const real = tool.handler;
	tool.handler = async () => {
		throw new UpgradeRequiredError("comfy");
	};
	try {
		const out = await invokeToolForUser(MEMBER_USER.id, { tool: "pipeline_list", args: {} });
		assert.equal(out.status, 402, "was a 500 before");
		assert.match(String((out.body.nextStep as { askUser?: string }).askUser), /No plan with AI generation on our GPUs is sold on this site\. Connect your own GPU machine/);
	} finally {
		tool.handler = real;
	}
});

// ─── guest: no request, the sign-up question ─────────────────────────────────

async function guestScene(mode: "t2v" | "local" = "t2v") {
	const session = await import("../lib/editor/session");
	session.setEditorSessionMode("guest");
	const ext = await import("../packages/actioneditor-editor/editor/ai-scene-ext");
	ext.updateAiRecipes((d) => {
		d.aiScenes.s1 = {
			id: "s1",
			mode,
			clipIds: ["c1"],
			segments: [{ clipId: "c1", motionPrompt: "a boat at sea", durationSec: 5, sortOrder: 0 }],
		};
	});
	return session;
}

test("bug 5: a guest's t2v AI Scene generate makes no request and says it needs a free account", async () => {
	const session = await guestScene();
	try {
		requests.length = 0;
		const gen = await import("../packages/actioneditor-editor/services/ai-scene-generate");
		await assert.rejects(gen.generateAiSceneHop({ sceneId: "s1", clipId: "c1" }), /needs a free account/);
		assert.deepEqual(requests.filter((r) => r.includes("/api/")), [], "nothing was posted to /api/ai-content/generate");
	} finally {
		session.setEditorSessionMode("account");
	}
});

test("bug 5: a guest's composeStill makes no request and says it needs a free account", async () => {
	const session = await guestScene();
	try {
		requests.length = 0;
		const ops = await import("../packages/actioneditor-editor/services/mcp-editor-ops");
		await assert.rejects(
			ops.editorAiScene({ op: "composeStill", sceneId: "s1", prompt: "a boat", images: ["https://cdn.test/a.png"] }),
			/needs a free account/,
		);
		assert.deepEqual(requests.filter((r) => r.includes("/api/")), [], "nothing was posted to /api/ai-content/compose");
	} finally {
		session.setEditorSessionMode("account");
	}
});

test("point 3: through the agent bridge, a guest's server-only tool is the free-account question and opens the prompt", async () => {
	const session = await import("../lib/editor/session");
	session.setEditorSessionMode("guest");
	const { UPGRADE_REQUIRED_EVENT, SIGNUP_COPY } = await import("../lib/plan/upgrade-offers");
	const target = Object.assign(new EventTarget(), {
		location: { origin: "https://www.actioneditor.com" },
		fetch: globalThis.fetch,
	});
	const g = globalThis as unknown as { window?: unknown };
	g.window = target;
	const seen: unknown[] = [];
	target.addEventListener(UPGRADE_REQUIRED_EVENT, (e) => seen.push((e as CustomEvent).detail));
	const { installGuestFetchGuard } = await import("../components/action-editor-backdrop/guest-fetch-guard");
	const uninstall = installGuestFetchGuard({ quiet: true });
	try {
		const { runGuestAgentTool, DEFAULT_AGENT_TOOL_SETTINGS } = await import("../lib/agent-bridge/run-tool");
		const { guestToolUnavailable } = await import("../lib/ai-director/guest-tools");
		// What the Director's runner answers a guest for a tool that needs our server.
		const serverOnly = async (tool: string) => ({ ok: false, summary: guestToolUnavailable(tool), detail: guestToolUnavailable(tool) });
		const out = await runGuestAgentTool("template_render_video", {}, { settings: DEFAULT_AGENT_TOOL_SETTINGS, director: serverOnly });
		assert.equal(out.ok, true, `a bare failure: ${out.ok ? "" : out.error}`);
		const result = (out as { result: { needsAccount?: boolean; nextStep?: { askUser?: string } } }).result;
		assert.equal(result.needsAccount, true);
		assert.ok(result.nextStep?.askUser?.includes(SIGNUP_COPY.cloud));
		assert.ok(
			seen.some((d) => (d as { signup?: { reason?: string } }).signup?.reason === "cloud"),
			"the sign-up prompt opened in the tab",
		);

		// The bridge passes it on as a normal result.
		const { AgentBridgeCore } = await import("../lib/agent-bridge/bridge-core");
		const core = new AgentBridgeCore({ pairingLink: () => "http://127.0.0.1/pair" });
		const sent: Array<{ type: string; id?: string }> = [];
		const line = { send: (m: { type: string; id?: string }) => sent.push(m), close: () => {} };
		core.attachTab(line as never);
		core.tabMessage(line as never, { type: "hello", tools: [{ name: "template_render_video", description: "", inputSchema: {}, core: true }] } as never);
		const pending = core.callTool("template_render_video", {});
		const callMsg = sent.find((m) => m.type === "call");
		assert.ok(callMsg?.id);
		core.tabMessage(line as never, { type: "result", id: callMsg.id, ok: true, result } as never);
		const toolResult = await pending;
		assert.notEqual(toolResult.isError, true);
		assert.equal((toolResult.structuredContent as { needsAccount?: boolean }).needsAccount, true);

		// A tab tool whose work hit the guest guard's 401 ("Unauthorized" to the guest before).
		const hitGuard = async () => {
			const res = await (g.window as { fetch: typeof fetch }).fetch("/api/ai-content/generate", { method: "POST" });
			return { ok: false, summary: `Couldn't run editor_ai_scene: ${res.status === 401 ? "Unauthorized" : "?"}`, detail: "" };
		};
		const guarded = await runGuestAgentTool("editor_ai_scene", { op: "generate" }, { settings: DEFAULT_AGENT_TOOL_SETTINGS, director: hitGuard });
		assert.equal(guarded.ok, true);
		assert.equal((guarded as { result: { needsAccount?: boolean } }).result.needsAccount, true);

		// Any other failure stays a failure.
		const broken = await runGuestAgentTool("editor_state", {}, {
			settings: DEFAULT_AGENT_TOOL_SETTINGS,
			director: async () => ({ ok: false, summary: "No project open", detail: "No project open" }),
		});
		assert.equal(broken.ok, false);

		// A signed-in tab whose call hit its plan: the upgrade question. (The tool is one the tab lists: it runs in the page.)
		session.setEditorSessionMode("account");
		const plan = await runGuestAgentTool("editor_animate_scene", {}, {
			settings: DEFAULT_AGENT_TOOL_SETTINGS,
			catalog: async () => [{ name: "editor_animate_scene", description: "", inputSchema: {}, core: false }],
			director: async () => ({ ok: false, summary: "This needs a plan with comfy", detail: "", upgrade: { feature: "comfy" as const } }),
		});
		assert.equal(plan.ok, true);
		assert.equal((plan as { result: { needsUpgrade?: boolean } }).result.needsUpgrade, true);
	} finally {
		uninstall();
		delete g.window;
		session.setEditorSessionMode("account");
	}
});

// ─── secondary leads ─────────────────────────────────────────────────────────

test("worker_recycle is support@ only and hidden from other accounts' tools/list", async () => {
	setUser(MEMBER_USER);
	const { getTool, listToolDescriptors, SUPPORT_OPS_TOOLS } = await import("../lib/mcp/registry");
	assert.ok(SUPPORT_OPS_TOOLS.has("worker_recycle"));
	assert.ok(!listToolDescriptors({ includeLivestream: false }).some((t) => t.name === "worker_recycle"));
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const tool = getTool("worker_recycle");
	requests.length = 0;
	await assert.rejects(
		tool!.handler!({}, { userId: MEMBER_USER.id, supabase: getServiceSupabase() }),
		/not enabled for this account/,
	);
	assert.ok(!requests.some((r) => r.includes("worker_instances")), "no box was read, none recycled");
});

test("worker_prefetch from a regular account answers without reading or writing the fleet", async () => {
	setUser(MEMBER_USER);
	const { getTool } = await import("../lib/mcp/registry");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const tool = getTool("worker_prefetch");
	requests.length = 0;
	const r = (await tool!.handler!({ bundle: "realesrgan" }, { userId: MEMBER_USER.id, supabase: getServiceSupabase() })) as {
		ok: boolean;
		deferred?: boolean;
		queued: string[];
		note?: string;
	};
	assert.equal(r.ok, true, "the hint that sent them here does not turn into an error");
	assert.equal(r.deferred, true);
	assert.deepEqual(r.queued, []);
	assert.match(r.note ?? "", /pull realesrgan themselves/);
	assert.ok(
		!requests.some((q) => q.includes("worker_instances") || q.includes("machine_capabilities")),
		`no box was read or asked to pull: ${requests.join(", ")}`,
	);
});

test("worker_prefetch from support@ still queues the pull", async () => {
	const support = { id: "u-support", email: "ops-admin@example.test", has_upgraded: true };
	setUser(support);
	const { getTool } = await import("../lib/mcp/registry");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	requests.length = 0;
	const r = (await getTool("worker_prefetch")!.handler!({ bundle: "realesrgan" }, {
		userId: support.id,
		supabase: getServiceSupabase(),
	})) as { deferred?: boolean };
	assert.notEqual(r.deferred, true);
	assert.ok(requests.some((q) => q.includes("worker_instances")), `support@ reads the fleet to queue the pull: ${requests.join(", ")}`);
});

test("capabilities_find does not offer support@'s fleet tools to other accounts", async () => {
	setUser(MEMBER_USER);
	const { guidedTools } = await import("../lib/mcp/tools/guided");
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const find = guidedTools.find((t) => t.name === "capabilities_find");
	const r = (await find!.handler!({ query: "cordon worker box fleet", limit: 20 }, {
		userId: MEMBER_USER.id,
		supabase: getServiceSupabase(),
		catalog: "full",
	})) as { tools: Array<{ name: string }> };
	const { SUPPORT_OPS_TOOLS, SUPPORT_LIVESTREAM_TOOLS } = await import("../lib/mcp/registry");
	const leaked = r.tools.map((t) => t.name).filter((n) => SUPPORT_OPS_TOOLS.has(n) || SUPPORT_LIVESTREAM_TOOLS.has(n));
	assert.deepEqual(leaked, []);
});
