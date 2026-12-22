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
	assert.match(controller, /if \(isPageLanguageTool\(job\.tool\)\) \{[\s\S]*?const out = await runLanguageJobInPage\(pool, job\);\s*if \(out\?\.ran === true\) \{\s*await patchJob\(\{ jobId: job\.jobId, status: "done", result: out\.result \}\);\s*return;\s*\}[\s\S]*?await patchJob\(\{ jobId: job\.jobId, questionYield: true, completions: \[\] \}\);\s*console\.log[^\n]*\n\s*return;\s*\}\s*if \(isQwen38TextTool\(job\.tool\)\) \{/);
	// The app no longer steps them (stage 4d).
	assert.match(read("app/api/worker/text-llm/route.ts"), /if \(isPageLanguageTool\(tool\)\) \{\s*return Response\.json\([\s\S]*?\{ status: 410 \},/);
});

test("the app marks the job and runs it in the page as its own job, with the pass", () => {
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /const pageRun = isPageLanguageTool\(j\.tool\) && authorizeUrl !== null;/);
	assert.match(pending, /\.\.\.\(pageRun \? \{ pageRun: true \} : \{\}\),\s*\.\.\.\(ownKey \? \{ ownKey \} : \{\}\),/);
	const bridge = read("app/(embeds)/worker/worker-bridge.ts");
	assert.match(bridge, /return withRelayJob\(job\.jobId, \(\) => withJobKey\(job\.ownKey \?\? null, \(\) => handler\(job\.args \?\? \{\}, \(\) => \{\}\)\)\);/);
	// The relay no longer starts a person's key job on the server; it queues for a page.
	const relay = read("lib/mcp/relay.ts");
	assert.doesNotMatch(relay, /ownKeyAnswersJob/);
	assert.match(relay, /no prompt is answered here\.\s*if \(isQwen38TextTool\(opts\.tool\)\) \{/);
});

test("a HighLevel workflow's key job runs on any editor page, a CPU Space's light tier included; other language jobs still need the 9B", async () => {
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
	const keyed = on(job("wf-1", { fileId: "f", __workflowKey: { scope: "company" }, __workerOnly: true }));
	assert.ok(keyed.comfyJobs.some((c) => c.jobId === "wf-1"), "the workflow key's job is handed to the Space");
	const plain = on(job("plain-1", { fileId: "f", __workerOnly: true }));
	assert.equal(plain.comfyJobs.length, 0, "no model to answer it here");
});

test("a workflow's writing goes to the scope's editor machine when linked, and to the person's own Space when held for it", () => {
	const actions = read("integrations/highlevel-workflows/actions.ts");
	assert.match(actions, /const editor = deps\.workflowMachines\?\.render \?\? wm;\s*if \(!editor\) return stamp;/);
	assert.match(actions, /return \{ \.\.\.machine, \.\.\.stamp \};/);
	assert.match(actions, /if \(workflowKey && !workflowMachines\.render\) \{\s*const editor = pickBackends\(\["render"\], rows, deps\.runnable\);/);
	const ownCloud = read("lib/fleet/own-cloud.ts");
	assert.match(ownCloud, /\(kind === "box_chrome" \|\| kind === "box_chrome_light"\) &&\s*\(hasWorkflowKeyArg\(opts\.args\) \|\|/);
	assert.match(ownCloud, /const servesJob =\s*keyedPage \|\|\s*ownTranscript \|\|\s*\(runnerKindsFor\(opts\.tool, opts\.args\)\.includes\(kind\) &&/);
	const relay = read("lib/mcp/relay.ts");
	assert.doesNotMatch(relay, /if \(!hasWorkflowKeyArg\(args\)\) \{\n\t+const held/);
	assert.match(relay, /\t\t\tconst held = await holdForOwnCloud\(supabase, \{/);
});
