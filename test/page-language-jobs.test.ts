/**
 * Clip ideas and social
 * copy run whole in a browser page, on our boxes too. The box's controller
 * claims and hands the job to the person's page; an own key goes as a one-job
 * pass; the server builds no prompt for them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isPageLanguageTool, PAGE_LANGUAGE_TOOLS } from "../lib/fleet/features";

const read = (p: string) => readFileSync(p, "utf8");

test("clip ideas and social copy are page work; director questions are not", () => {
	assert.deepEqual([...PAGE_LANGUAGE_TOOLS], ["clip_generate_ideas", "generate_social_meta"]);
	assert.equal(isPageLanguageTool("director_ask"), false);
	assert.equal(isPageLanguageTool(undefined), false);
});

test("a job handed to a page whose tools are still loading waits for them", async () => {
	const { installWorkerBridge } = await import("../app/(embeds)/worker/worker-bridge");
	type Bridge = { runJob(job: unknown): Promise<unknown>; runTool(tool: string, args: unknown): Promise<unknown> };
	const page = { addEventListener: () => {} } as { __worker?: Bridge };
	const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
	let loads = 0;
	(globalThis as { window?: unknown }).window = page;
	try {
		installWorkerBridge({
			getRelayHandler: (name) => handlers.get(name) as never,
			loadRelayHandlers: async () => {
				loads += 1;
				await new Promise((resolve) => setTimeout(resolve, 5));
				handlers.set("clip_generate_ideas", async (args) => ({ ok: true, fileId: args.fileId }));
			},
		});
		const bridge = page.__worker as Bridge;
		assert.deepEqual(await bridge.runJob({ jobId: "j1", tool: "clip_generate_ideas", args: { fileId: "f1" } }), { ok: true, fileId: "f1" });
		assert.deepEqual(await bridge.runTool("clip_generate_ideas", { fileId: "f2" }), { ok: true, fileId: "f2" });
		assert.equal(loads, 1, "loaded once, by the first job");
		await assert.rejects(bridge.runJob({ jobId: "j2", tool: "no_such_tool", args: {} }), /No relay handler registered for "no_such_tool"/);
	} finally {
		delete (globalThis as { window?: unknown }).window;
	}
	assert.match(read("app/(embeds)/worker/worker-boot.tsx"), /installWorkerBridge\(\{ getRelayHandler: getMcpRelayHandler, loadRelayHandlers: ensureDefaultMcpRelayHandlers \}\)/);
});

test("the controller hands the job to the page, and puts it back in the queue when the page cannot yet", async () => {
	const { runLanguageJobInPage, runsInPage } = await import("../workers/ai-image-video/src/page-language-job.mjs");
	const job = { jobId: "j1", userId: "u1", tool: "clip_generate_ideas", args: { fileId: "f" }, pageRun: true, authorizeUrl: "https://x/worker/authorize?t=1", ownKey: { pass: "p" } };
	assert.equal(runsInPage(job), true);
	assert.equal(runsInPage({ ...job, tool: "generate_social_meta" }), true);
	assert.equal(runsInPage({ ...job, tool: "director_ask" }), false, "director questions are still stepped");
	assert.equal(runsInPage({ ...job, authorizeUrl: null }), false, "no page to open");

	const seen: unknown[] = [];
	const pool = (bridge: unknown) => ({
		evaluate: async (who: unknown, fn: (p: unknown) => unknown, payload: unknown) => {
			seen.push(who);
			(globalThis as { window?: unknown }).window = { __worker: bridge };
			try {
				return await fn(payload);
			} finally {
				delete (globalThis as { window?: unknown }).window;
			}
		},
	});
	const ran = await runLanguageJobInPage(pool({ runJob: async (p: { jobId: string; ownKey: unknown }) => ({ got: p.jobId, key: p.ownKey }) }), job);
	assert.deepEqual(ran, { ran: true, result: { got: "j1", key: { pass: "p" } } });
	assert.deepEqual(seen[0], { userId: "u1", authorizeUrl: job.authorizeUrl, pipelineId: null });
	assert.deepEqual(await runLanguageJobInPage(pool({ runTool: async () => null }), job), { ran: false }, "a page on an older bundle");

	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /if \(isPageLanguageTool\(job\.tool\)\) \{[\s\S]*?const out = await runLanguageJobInPage\(pool, job, \{ onProgress: makeProgressReporter\(job\.jobId\) \}\);\s*if \(out\?\.ran === true\) \{\s*await patchJob\(\{ jobId: job\.jobId, status: "done", result: out\.result \}\);\s*return;\s*\}[\s\S]*?await patchJob\(\{ jobId: job\.jobId, questionYield: true, completions: \[\] \}\);\s*console\.log[^\n]*\n\s*return;\s*\}\s*if \(job\.tool === TRANSLATE_JOB_TOOL\) \{/);
	// A HighLevel workflow's translation needs no page: the controller makes it, and one that was cancelled is not written as done.
	assert.match(controller, /const result = await runTranslateJob\(job\.args \?\? \{\}, \{[\s\S]*?before: \(\{ done, total, part \}\) => \{\s*throwIfJobCancelled\(\);[\s\S]*?progress: 10 \+ Math\.round\(\(\(done \+ part\) \/ total\) \* 80\),[\s\S]*?\}\);\s*throwIfJobCancelled\(\);\s*await patchJob\(\{ jobId: job\.jobId, status: "done", result \}\);\s*return;\s*\}\s*if \(isQwen38TextTool\(job\.tool\)\) \{/);
	// The app no longer steps them (stage 4d).
	assert.match(read("app/api/worker/text-llm/route.ts"), /if \(isPageLanguageTool\(tool\)\) \{\s*return Response\.json\([\s\S]*?\{ status: 410 \},/);
});

test("a page on an older build is reloaded and the job run once more; any other failure is the job's", async () => {
	const { runLanguageJobInPage, isStalePageError } = await import("../workers/ai-image-video/src/page-language-job.mjs");
	const job = { jobId: "j1", userId: "u1", tool: "clip_generate_ideas", args: {}, authorizeUrl: "https://x/worker/authorize?t=1" };
	const stale = "page.evaluate: TypeError: Failed to fetch dynamically imported module: https://x/assets/clip-ideas-browser-run-C4pCZdoa.js";
	assert.equal(isStalePageError(new Error(stale)), true);
	assert.equal(isStalePageError(new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation.")), true);
	assert.equal(isStalePageError(new Error("This file has no completed transcript yet.")), false);

	const pool = (fails: string[]) => {
		const log: string[] = [];
		return {
			log,
			evaluate: async () => {
				log.push("run");
				const next = fails.shift();
				if (next) throw new Error(next);
				return { ran: true, result: { ok: true } };
			},
			reloadPage: async (userId: string) => {
				log.push(`reload ${userId}`);
				return true;
			},
		};
	};
	const once = pool([stale]);
	assert.deepEqual(await runLanguageJobInPage(once, job), { ran: true, result: { ok: true } });
	assert.deepEqual(once.log, ["run", "reload u1", "run"]);
	const twice = pool([stale, stale]);
	await assert.rejects(runLanguageJobInPage(twice, job), /dynamically imported module/);
	assert.deepEqual(twice.log, ["run", "reload u1", "run"], "one reload, not a loop");
	const other = pool(["No relay handler registered"]);
	await assert.rejects(runLanguageJobInPage(other, job), /No relay handler/);
	assert.deepEqual(other.log, ["run"]);
	assert.match(read("workers/ai-image-video/src/context-pool.mjs"), /async reloadPage\(userId\) \{[\s\S]*?await e\.page\.reload\(/);
});

test("the page's progress line is read while its job runs and passed on", async () => {
	const { runLanguageJobInPage } = await import("../workers/ai-image-video/src/page-language-job.mjs");
	const job = { jobId: "j1", userId: "u1", tool: "clip_generate_ideas", args: {}, authorizeUrl: "https://x/worker/authorize?t=1" };
	const lines: unknown[] = [];
	let finish: (v: unknown) => void = () => {};
	const page = { j1: { phase: "ideas", message: "Finding clip ideas…", progress: 35 } } as Record<string, unknown>;
	const pool = {
		evaluate: () => new Promise((resolve) => (finish = resolve)),
		evaluateOnExisting: async (_userId: string, fn: (id: string) => unknown, id: string) => {
			(globalThis as { window?: unknown }).window = { __workerJobProgress: page };
			try {
				return fn(id);
			} finally {
				delete (globalThis as { window?: unknown }).window;
			}
		},
	};
	const running = runLanguageJobInPage(pool, job, { onProgress: (p: unknown) => lines.push(p), progressEveryMs: 5 });
	await new Promise((r) => setTimeout(r, 40));
	finish({ ran: true, result: 1 });
	assert.deepEqual(await running, { ran: true, result: 1 });
	assert.ok(lines.length >= 1);
	assert.deepEqual(lines[0], { phase: "ideas", message: "Finding clip ideas…", progress: 35 });
	const after = lines.length;
	await new Promise((r) => setTimeout(r, 30));
	assert.equal(lines.length, after, "the reads stop when the job ends");
});

test("the app marks the job and runs it in the page as its own job, with the pass", () => {
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /const pageRun = isPageLanguageTool\(j\.tool\) && authorizeUrl !== null;/);
	assert.match(pending, /\.\.\.\(pageRun \? \{ pageRun: true \} : \{\}\),\s*\.\.\.\(ownKey \? \{ ownKey \} : \{\}\),/);
	const bridge = read("app/(embeds)/worker/worker-bridge.ts");
	assert.match(bridge, /withRelayJob\(job\.jobId, \(\) => withJobKeyRoute\(job\.ownKey \?\? null, \(\) => handler\(job\.args \?\? \{\}, report, stop\.signal\)\)\);/);
	// The page keeps the job's latest line where the controller reads it, with the count of a model at
	// work, and drops it when the job ends.
	assert.match(bridge, /lines\[job\.jobId\] = \{ \.\.\.step, progress: shown, \.\.\.\(worked > 0 \? \{ value: worked \} : \{\}\) \};/);
	assert.match(bridge, /finally \{\s*restore\(\);\s*running\.delete\(job\.jobId\);\s*delete lines\[job\.jobId\];/);
	assert.match(bridge, /return await withActiveRelayJob\(\(\) => withJobSave\(job\.args, run\)\);/);
	// The relay no longer starts a person's key job on the server; it queues for a page.
	const relay = read("lib/mcp/relay.ts");
	assert.doesNotMatch(relay, /ownKeyAnswersJob/);
	assert.match(relay, /no prompt is answered here\.\s*if \(isQwen38TextTool\(opts\.tool\)\) \{/);
});

test("a HighLevel workflow's key job runs only on its scope's own machine, a CPU Space's light tier included; never the person's Space", async () => {
	const { assignForInstance } = await import("../lib/fleet/scheduler");
	const { pendingScansForMachine } = await import("../lib/fleet/pending-scan");
	const now = Date.now();
	const space = {
		instanceId: "hfspace-u1",
		provider: "hf_space",
		providerServerId: null,
		status: "ready",
		enabled: true,
		controlUrl: "https://space.example",
		controlToken: "t",
		maxContexts: 1,
		gpuMode: "idle",
		contexts: 0,
		lastSeenAt: now,
		priceUsdPerHour: 0,
		gpuModel: null,
		gpuArch: null,
		gpuCount: 0,
		vramGb: 0,
		cpuCores: 2,
		cpuModel: null,
		countryCode: null,
		features: { llm_gemma270m: "pass", render_export: "pass" },
		expireAt: null,
		retireAt: null,
		commissionedAt: now,
		commissionSeconds: 0,
		spot: false,
		imageTag: "browser-editor",
		imageFamily: "browser-editor",
		llmTier: "gemma270m",
		dedicatedUserId: "u1",
		appVersion: null,
		notes: null,
	} as never;
	// The light tier's scan now sees the two tools, so the scheduler can be asked about them.
	const scans = pendingScansForMachine(space);
	assert.ok(scans.some((s) => s.kind === "tools" && s.tools.includes("clip_generate_ideas") && s.tools.includes("generate_social_meta")));
	const job = (id: string, args: Record<string, unknown>) => ({ id, userId: "u1", tool: "clip_generate_ideas", args, createdAt: now });
	const on = (j: ReturnType<typeof job>) =>
		assignForInstance({
			instanceId: "hfspace-u1",
			machine: space,
			machines: [space],
			occupancy: [],
			interactiveJobs: [j],
			backgroundJobs: [],
			now,
			quantumJobs: 1,
			quantumSec: 0,
		});
	// The linked person's own Space is not the agency's or the location's: a workflow's writing never runs there.
	const keyed = on(job("wf-1", { fileId: "f", __workflowKey: { scope: "company" }, __workerOnly: true }));
	assert.equal(keyed.comfyJobs.length, 0, "a key-only workflow job is handed to no machine");
	const plain = on(job("plain-1", { fileId: "f", __workerOnly: true }));
	assert.equal(plain.comfyJobs.length, 0, "no model to answer it here");

	// The scope's own Space (no owner, a workflow machine) takes the job stamped for it, and only that one.
	const { workflowMachineArgs, workflowMachineId } = await import("../lib/fleet/workflow-stamp");
	const before = process.env.GHL_WORKFLOW_ACTION_SECRET;
	process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
	try {
		const wfId = workflowMachineId("company", "co1");
		const wfSpace = { ...(space as Record<string, unknown>), instanceId: wfId, dedicatedUserId: null } as never;
		const onWf = (j: ReturnType<typeof job>) =>
			assignForInstance({ instanceId: wfId, machine: wfSpace, machines: [wfSpace], occupancy: [], interactiveJobs: [j], backgroundJobs: [], now, quantumJobs: 1, quantumSec: 0 });
		const stamped = { fileId: "f", __workflowKey: { scope: "company" }, ...workflowMachineArgs(wfId, "u1") };
		assert.ok(onWf(job("wf-2", stamped)).comfyJobs.some((c) => c.jobId === "wf-2"), "handed to the scope's own Space");
		assert.equal(on(job("wf-3", stamped)).comfyJobs.length, 0, "not to the person's own Space");
		assert.equal(onWf(job("wf-4", { fileId: "f", __workflowKey: { scope: "company" }, __workerOnly: true })).comfyJobs.length, 0, "a workflow machine takes no job without its stamp");
	} finally {
		if (before === undefined) delete process.env.GHL_WORKFLOW_ACTION_SECRET;
		else process.env.GHL_WORKFLOW_ACTION_SECRET = before;
	}
});

test("a workflow's writing goes to the scope's editor machine, and is never held for the person's own Space", () => {
	const actions = read("integrations/highlevel-workflows/actions.ts");
	// The key's stamp never goes out alone for writing that runs in a page: no machine of the scope's, no job.
	assert.match(actions, /if \(machineKind\) \{\s*if \(!target\) throw new Error\("This step has no machine of the location's or its agency's to run on\. Nothing was run\."\);/);
	assert.match(actions, /out = \{ \.\.\.out, \.\.\.stamp \};/);
	const backends = read("integrations/highlevel-workflows/backends.ts");
	assert.match(backends, /if \(WRITING_IN_A_PAGE\.has\(tool\)\) return \["writing", "render"\];/);
	const ownCloud = read("lib/fleet/own-cloud.ts");
	assert.match(ownCloud, /if \(hasWorkflowMachineArg\(opts\.args\) \|\| hasWorkflowKeyArg\(opts\.args\)\) return null;\s*const picked = await pickConnection\(/);
	assert.match(ownCloud, /const servesJob =\s*keyedPage \|\|\s*ownTranscript \|\|\s*ownVoice \|\|\s*ownIndex \|\|\s*ownStudio \|\|\s*\(runnerKindsFor\(opts\.tool, opts\.args\)\.includes\(kind\) &&/);
	const relay = read("lib/mcp/relay.ts");
	assert.doesNotMatch(relay, /if \(!hasWorkflowKeyArg\(args\)\) \{\n\t+const held/);
	assert.match(relay, /\t\t\tconst held = await holdForOwnCloud\(supabase, \{/);
	// A key with no machine of the scope's own is refused before anything is queued, at both doors.
	assert.match(relay, /if \(hasWorkflowKeyArg\(args\) && !workflowMachineOf\(args, opts\.userId\)\) \{\s*throw new McpToolError\(WORKFLOW_WRITING_NEEDS_MACHINE, 409\);/);
	assert.match(relay, /if \(hasWorkflowKeyArg\(opts\.args\)\) throw new McpToolError\(WORKFLOW_WRITING_NEEDS_MACHINE, 409\);/);
	assert.doesNotMatch(relay, /workflow-key-box/);
});
