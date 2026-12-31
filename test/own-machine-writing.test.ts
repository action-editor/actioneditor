/**
 * Clip ideas and social copy with no AI key, written by the person's own cloud machine
 * (lib/fleet/own-machine-language.ts). The machine's controller hands the job to its page
 * (workers/ai-image-video/src/page-language-job.mjs), which answers with the 4B on the processor for
 * that job only (app/(embeds)/worker/worker-bridge.ts runJob). It takes many minutes, so the machine
 * keeps polling meanwhile, and a cancel stops the model.
 */
import "./helpers/store-account";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { installWorkerBridge, type WorkerBridge } from "../app/(embeds)/worker/worker-bridge";
import { acquireLlm } from "../lib/browser-ai/llm-session";
import { unload } from "../lib/browser-ai/model-manager";
import { PAGE_LANGUAGE_TOOLS } from "../lib/fleet/features";
import { ownCloudInstanceId } from "../lib/fleet/own-cloud-hosts";
import { NOTHING_CAN_WRITE, OWN_MACHINE_LANGUAGE_MODEL } from "../lib/fleet/own-machine-language";
import type { LLMBackend } from "../lib/llm/backends/types";
import { BrowserLLMEngine, forceWorkerTaskModel, getWorkerTaskModel, setWorkerTaskModel } from "../lib/llm/engine";
import { unclaimedNote } from "../lib/mcp/page-runner";
import {
	BOX_LOOP_LANGUAGE_TOOLS,
	getMcpRelayActiveCount,
	isRunnableHere,
} from "../packages/actioneditor-editor/services/mcp-relay-client";
import { fakeTables } from "./helpers/fake-tables";
import { restDatabase, TEST_SUPABASE_URL } from "./helpers/route-call";
import { cancelJob, isJobCancelledError, runWithJobCancel } from "../workers/ai-image-video/src/job-cancel.mjs";
import { createWritingLine, runLanguageJobInPage } from "../workers/ai-image-video/src/page-language-job.mjs";

const read = (p: string) => readFileSync(p, "utf8");
const SPACE = ownCloudInstanceId("hf_space", "user-1");
/** What the machine's page keeps loaded for its own work, set when it boots (worker-boot.tsx). */
const BOOT = { modelId: "qwen3-0.6b", backendId: "wllama" as const, fallbackModelId: "qwen3-0.6b", fallbackBackendId: "wllama" as const };
const SVG = { modelId: "qwen38-27b", backendId: "remote" as const };

function bootChoices(): void {
	setWorkerTaskModel("clipping", BOOT);
	setWorkerTaskModel("contentWriting", BOOT);
	setWorkerTaskModel("svgGraphics", SVG);
}

/** Runs `fn` with a stand-in page. */
async function asPage<T>(page: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
	const g = globalThis as { window?: unknown };
	const before = g.window;
	g.window = { addEventListener: () => {}, removeEventListener: () => {}, ...page };
	try {
		return await fn();
	} finally {
		if (before === undefined) delete g.window;
		else g.window = before;
	}
}

/** Fake models: each records what was asked of it, `cannotLoad` fails, `waits` answers only when stopped, a load says `loadSays`, and the next prompts fail with `failsWith`. */
function fakeModels({ cannotLoad = [], waits = false, loadSays = [], failsWith = [] }: { cannotLoad?: string[]; waits?: boolean; loadSays?: [number, string][]; failsWith?: string[] } = {}) {
	const loads: string[] = [];
	const prompts: string[] = [];
	BrowserLLMEngine._resetForTests();
	BrowserLLMEngine._setBackendFactoryForTests((backendId) => {
		let loaded = "";
		return {
			name: backendId,
			notice: null,
			contextSize: 8192,
			async isWebGPUAvailable() {
				return false;
			},
			async initialize(modelId: string, onProgress?: (pct: number, message: string) => void) {
				loads.push(modelId);
				for (const [pct, message] of loadSays) onProgress?.(pct, message);
				if (cannotLoad.includes(modelId)) throw new Error(`${modelId}: out of memory`);
				loaded = modelId;
			},
			complete(prompt: string, options?: { signal?: AbortSignal }) {
				prompts.push(prompt);
				const failure = failsWith.shift();
				if (failure) return Promise.reject(new Error(failure));
				if (!waits) return Promise.resolve(`written by ${loaded}`);
				return new Promise<string>((_, reject) => {
					const stopped = () => reject(new Error("Stopped"));
					if (options?.signal?.aborted) stopped();
					options?.signal?.addEventListener("abort", stopped, { once: true });
				});
			},
			async dispose() {},
		} as unknown as LLMBackend;
	});
	return { loads, prompts };
}

test.afterEach(async () => {
	await unload("llm").catch(() => {});
	BrowserLLMEngine._setBackendFactoryForTests(null);
	BrowserLLMEngine._resetForTests();
	bootChoices();
});

test("a machine's page leaves clip ideas and social copy to its controller", async () => {
	assert.deepEqual([...BOX_LOOP_LANGUAGE_TOOLS].sort(), [...PAGE_LANGUAGE_TOOLS].sort());
	await asPage({ __isSaladWorker: true, __workerInstanceId: SPACE, location: { origin: "https://example.test" } }, async () => {
		for (const tool of PAGE_LANGUAGE_TOOLS) {
			for (const args of [
				{ __ownMachineLanguage: true, __workerOnly: true, __instanceId: SPACE },
				{ __workerOnly: true, __instanceId: SPACE },
			]) {
				assert.equal(isRunnableHere({ id: "j", tool, args }), false, `${tool} ${JSON.stringify(args)}`);
			}
		}
	});
});

test("a model forced for one job gives the page its own choices back, whatever they were", () => {
	bootChoices();
	const forced = { modelId: OWN_MACHINE_LANGUAGE_MODEL, backendId: "wllama" as const, noFallback: true };
	const restore = forceWorkerTaskModel(["clipping", "contentWriting"], forced);
	assert.deepEqual(getWorkerTaskModel("clipping"), forced);
	assert.deepEqual(getWorkerTaskModel("contentWriting"), forced);
	assert.deepEqual(getWorkerTaskModel("svgGraphics"), SVG, "the graphics choice is never touched");
	restore();
	assert.deepEqual(getWorkerTaskModel("clipping"), BOOT);
	assert.deepEqual(getWorkerTaskModel("contentWriting"), BOOT);
	assert.deepEqual(getWorkerTaskModel("svgGraphics"), SVG);
});

test("when the 4B cannot load the job hears why, and no smaller model writes for it", async () => {
	bootChoices();
	const models = fakeModels({ cannotLoad: [OWN_MACHINE_LANGUAGE_MODEL] });
	const restore = forceWorkerTaskModel(["clipping", "contentWriting"], {
		modelId: OWN_MACHINE_LANGUAGE_MODEL,
		backendId: "wllama",
		noFallback: true,
	});
	try {
		await assert.rejects(acquireLlm({ task: "contentWriting", reason: "test" }), /out of memory/);
		assert.deepEqual([...new Set(models.loads)], [OWN_MACHINE_LANGUAGE_MODEL]);
	} finally {
		restore();
	}
	// The page's own work still has the model it keeps, and its stand-ins.
	const lease = await acquireLlm({ task: "contentWriting", reason: "test" });
	assert.equal(lease.modelId, BOOT.modelId);
	lease.release();
});

test("a download that moves is work, and one that stands still is not", async () => {
	const at = (gb: string): [number, string] => [Number(gb) / 2.7, `Downloading the writing model to this machine: ${gb} of 2.7 GB`];
	fakeModels({ loadSays: [at("0.1"), at("0.1"), at("0.1"), at("0.2"), at("0.3")] });
	let worked = 0;
	const said: string[] = [];
	const restore = forceWorkerTaskModel(["clipping", "contentWriting"], {
		modelId: OWN_MACHINE_LANGUAGE_MODEL,
		backendId: "wllama",
		noFallback: true,
		onWork: () => worked++,
	});
	try {
		const lease = await acquireLlm({ task: "clipping", reason: "test", onProgress: (_pct, message) => said.push(message) });
		lease.release();
		const lines = said.filter((line) => line.startsWith("Downloading"));
		assert.equal(lines.length, 5, "every line is still shown");
		const moves = new Set(said).size;
		assert.equal(worked, moves, `counted once for each new line: ${said.join(" | ")}`);
	} finally {
		restore();
	}
});

test("a cancel stops the prompt under way, and the next one of that job is not asked", async () => {
	const models = fakeModels({ waits: true });
	const stop = new AbortController();
	const restore = forceWorkerTaskModel(["clipping", "contentWriting"], {
		modelId: OWN_MACHINE_LANGUAGE_MODEL,
		backendId: "wllama",
		noFallback: true,
		signal: stop.signal,
	});
	try {
		const lease = await acquireLlm({ task: "clipping", reason: "test" });
		const writing = lease.complete("first");
		await new Promise((r) => setTimeout(r, 5));
		stop.abort();
		await assert.rejects(writing, /Stopped/);
		await assert.rejects(lease.complete("second"), /Stopped/);
		lease.release();
		await assert.rejects(acquireLlm({ task: "clipping", reason: "test" }), /Stopped/);
		assert.deepEqual(models.loads, [OWN_MACHINE_LANGUAGE_MODEL], "nothing is reloaded or swapped in after a stop");
	} finally {
		restore();
	}
});

test("the page answers such a job with the 4B, counts it as work, and stops it on a cancel", async () => {
	bootChoices();
	const seen: Record<string, unknown>[] = [];
	const handler = async (_args: Record<string, unknown>, _report: unknown, signal?: AbortSignal) => {
		seen.push({ clipping: getWorkerTaskModel("clipping")?.modelId, writing: getWorkerTaskModel("contentWriting")?.modelId, active: getMcpRelayActiveCount() });
		if (_args.waits) {
			await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("Stopped")), { once: true }));
		}
		return { ok: true };
	};
	const page = { __isSaladWorker: true, __workerInstanceId: SPACE } as Record<string, unknown>;
	await asPage(page, async () => {
		installWorkerBridge({ getRelayHandler: () => handler as never, loadRelayHandlers: async () => {} });
		const bridge = (globalThis as unknown as { window: { __worker: WorkerBridge } }).window.__worker;
		const sent = { __ownMachineLanguage: true };

		assert.deepEqual(await bridge.runJob({ jobId: "a", tool: "generate_social_meta", args: sent }), { ok: true });
		assert.deepEqual(seen.pop(), { clipping: OWN_MACHINE_LANGUAGE_MODEL, writing: OWN_MACHINE_LANGUAGE_MODEL, active: 1 });
		assert.equal(getMcpRelayActiveCount(), 0);
		assert.deepEqual(getWorkerTaskModel("clipping"), BOOT);

		// A key answers for itself, and a job not sent here for that keeps the page's own model.
		await bridge.runJob({ jobId: "b", tool: "clip_generate_ideas", args: sent, ownKey: { pass: "p" } });
		await bridge.runJob({ jobId: "c", tool: "clip_generate_ideas", args: {} });
		assert.deepEqual(seen.map((s) => s.clipping), [BOOT.modelId, BOOT.modelId]);

		const writing = bridge.runJob({ jobId: "d", tool: "clip_generate_ideas", args: { ...sent, waits: true } });
		while (seen.length < 3) await new Promise((r) => setTimeout(r, 2));
		assert.equal(bridge.cancelJob("another"), false);
		assert.equal(getMcpRelayActiveCount(), 1);
		assert.equal(bridge.cancelJob("d"), true);
		await assert.rejects(writing, /Stopped/);
		assert.equal(bridge.cancelJob("d"), false, "over, so there is nothing to stop");
		assert.equal(getMcpRelayActiveCount(), 0);
		assert.deepEqual(getWorkerTaskModel("contentWriting"), BOOT);
	});
});

/** A paid run of a HighLevel workflow, as its machine gets it: no key, and the machine is the workflow's (lib/fleet/workflow-stamp.ts). */
const PAID_STEP = { __ownMachineLanguage: true, __workerOnly: true, __workflowMachine: { instance: "wf-hfspace-c-house", exp: 1, sig: "x" } };
/** A page on a machine with a graphics card, which keeps this model there (worker-boot.tsx). */
const ON_CARD = { modelId: "Qwen3.5-9B-q4f16_1-MLC", backendId: "webllm" as const, fallbackModelId: "qwen3-0.6b", fallbackBackendId: "wllama" as const };
const NOT_CHARGED = /'s AI could not be used\. Nothing was charged\.$/;

/** Other fake models, once the ones before them are gone. */
async function otherModels(how?: Parameters<typeof fakeModels>[0]) {
	await unload("llm").catch(() => {});
	return fakeModels(how);
}

/** Runs `handler` as the job of a machine's page, and answers with how it went. */
async function pageJob(args: Record<string, unknown>, handler: () => Promise<unknown>): Promise<unknown> {
	return asPage({ __isSaladWorker: true, __workerInstanceId: "wf-hfspace-c-house" }, async () => {
		installWorkerBridge({ getRelayHandler: () => handler as never, loadRelayHandlers: async () => {} });
		const bridge = (globalThis as unknown as { window: { __worker: WorkerBridge } }).window.__worker;
		return bridge.runJob({ jobId: "paid", tool: "generate_social_meta", args });
	});
}

test("a paid run is written with the model its machine's graphics card has, or the 4B on the processor", async () => {
	bootChoices();
	const { workflowWriterFailed } = await import("../lib/llm/workflow-writer");
	const forced = async (args: Record<string, unknown>) => {
		let model: Record<string, unknown> = {};
		await pageJob(args, async () => void (model = { ...getWorkerTaskModel("contentWriting") }));
		const { modelId, backendId, fallbackModelId, fallbackBackendId, noFallback, mustStop } = model;
		return { model: [modelId, backendId, fallbackModelId, fallbackBackendId, noFallback], stops: typeof mustStop === "function" };
	};
	const processor = [OWN_MACHINE_LANGUAGE_MODEL, "wllama", undefined, undefined, true];
	assert.deepEqual(await forced(PAID_STEP), { model: processor, stops: true });
	setWorkerTaskModel("contentWriting", ON_CARD);
	assert.deepEqual(await forced(PAID_STEP), { model: [ON_CARD.modelId, "webllm", OWN_MACHINE_LANGUAGE_MODEL, "wllama", true], stops: true });
	// A person's own job on their own machine is as it was.
	assert.deepEqual(await forced({ __ownMachineLanguage: true }), { model: processor, stops: false });
	assert.deepEqual(getWorkerTaskModel("contentWriting"), ON_CARD, "and the page has its own choice back");
	assert.equal(workflowWriterFailed("contentWriting", true), null, "outside such a job there is nothing to stop");
});

test("a paid run ends when no model of its machine answers, with nothing in its place", async () => {
	const { workflowWriterFailed } = await import("../lib/llm/workflow-writer");
	/** One question to the writing model, as a caption's field asks it. */
	const ask = async () => {
		const lease = await acquireLlm({ task: "contentWriting", reason: "test" });
		try {
			return await lease.complete("a caption");
		} finally {
			lease.release();
		}
	};
	// The one on the card does not load: the 4B writes, and nothing under it is tried.
	bootChoices();
	setWorkerTaskModel("contentWriting", ON_CARD);
	const { loads } = await otherModels({ cannotLoad: [ON_CARD.modelId] });
	assert.equal(await pageJob(PAID_STEP, ask), `written by ${OWN_MACHINE_LANGUAGE_MODEL}`);
	const none = await otherModels({ cannotLoad: [ON_CARD.modelId, OWN_MACHINE_LANGUAGE_MODEL] });
	await assert.rejects(pageJob(PAID_STEP, ask), NOT_CHARGED);
	assert.ok(![...loads, ...none.loads].includes(ON_CARD.fallbackModelId));

	// Code that goes on without an answer can see that it must not, and when it does all the same its own words are kept.
	bootChoices();
	await otherModels({ cannotLoad: [OWN_MACHINE_LANGUAGE_MODEL] });
	let seen: Error | null = null;
	const stock = await pageJob(PAID_STEP, async () => {
		await ask().catch(() => {});
		seen = workflowWriterFailed("contentWriting");
		return "stock copy";
	});
	assert.equal(stock, "stock copy");
	assert.match((seen as Error | null)?.message ?? "", NOT_CHARGED);
	// On a person's own machine the job hears the model's own reason.
	await otherModels({ cannotLoad: [OWN_MACHINE_LANGUAGE_MODEL] });
	await assert.rejects(pageJob({ __ownMachineLanguage: true }, ask), /out of memory/);
});

test("one question that failed ends a paid run only when what it was for is not there; a cancel is no failure of the model", async () => {
	const { workflowWriterFailed } = await import("../lib/llm/workflow-writer");
	bootChoices();
	fakeModels({ failsWith: ["the answer was cut"] });
	const said: Array<string | undefined> = [];
	await pageJob(PAID_STEP, async () => {
		const lease = await acquireLlm({ task: "contentWriting", reason: "test" });
		said.push(workflowWriterFailed("contentWriting", true)?.message);
		await lease.complete("one").catch(() => {});
		said.push(workflowWriterFailed("contentWriting")?.message, workflowWriterFailed("contentWriting", true)?.message);
		await lease.complete("two");
		said.push(workflowWriterFailed("contentWriting")?.message, workflowWriterFailed("clipping", true)?.message);
		lease.release();
	});
	assert.deepEqual(said.map((line) => (line === undefined ? "goes on" : NOT_CHARGED.test(line) ? "ends" : line)), ["goes on", "goes on", "ends", "goes on", "ends"]);
	// What the job itself fails with stays, as long as the model is there.
	await otherModels();
	await assert.rejects(pageJob(PAID_STEP, async () => Promise.reject(new Error("This file has no completed transcript yet."))), /no completed transcript/);
	await otherModels({ waits: true });
	const cancelled = pageJob(PAID_STEP, async () => {
		const lease = await acquireLlm({ task: "contentWriting", reason: "test" });
		const writing = lease.complete("one").finally(() => lease.release());
		setTimeout(() => (globalThis as unknown as { window: { __worker: WorkerBridge } }).window.__worker.cancelJob("paid"), 5);
		return writing;
	});
	await assert.rejects(cancelled, /Stopped/);
});

test("a caption the machine's model could not write for one platform ends the paid run instead of leaving it blank", async () => {
	const { generateSocialMeta } = await import("../lib/social/meta-llm");
	const { runWithLlmComplete } = await import("../lib/llm/complete-slot");
	const write = (fails: RegExp, args: Record<string, unknown>) =>
		pageJob(args, async () =>
			runWithLlmComplete(
				async (prompt) => {
					const lease = await acquireLlm({ task: "contentWriting", reason: "test" });
					try {
						if (fails.test(prompt)) failing.push("no answer");
						await lease.complete(prompt);
						return "Grind the beans just before you brew them.";
					} finally {
						lease.release();
					}
				},
				8192,
				() => generateSocialMeta({ transcript: "Your coffee tastes bitter because it is ground too early.", durationSec: 12, targetPlatforms: ["threads", "bluesky"] }),
			),
		) as Promise<{ platforms: Array<{ platform: string; description: string }> }>;
	const failing: string[] = [];
	bootChoices();
	await otherModels({ failsWith: failing });
	const whole = await write(/never/, PAID_STEP);
	assert.deepEqual(whole.platforms.map((p) => [p.platform, p.description !== ""]), [["threads", true], ["bluesky", true]]);
	await assert.rejects(write(/bluesky/i, PAID_STEP), NOT_CHARGED);
	// A person reads what was written and asks again for the rest.
	const own = await write(/bluesky/i, { __ownMachineLanguage: true });
	assert.deepEqual(own.platforms.map((p) => [p.platform, p.description !== ""]), [["threads", true], ["bluesky", false]]);
});

test("a model at work moves the job's line, and one that stands still does not", async (t) => {
	bootChoices();
	const lines: unknown[] = [];
	const at = () => (globalThis as unknown as { window: { __workerJobProgress: Record<string, unknown> } }).window.__workerJobProgress.w;
	let now = 1_000_000;
	t.mock.method(Date, "now", () => now);
	const handler = async (_args: unknown, report: (p: Record<string, unknown>) => void) => {
		const { onWork } = getWorkerTaskModel("clipping") as { onWork: () => void };
		report({ phase: "scoring", message: "Scoring idea 1 of 3…", progress: 60 });
		for (const after of [5_000, 16_000, 5_000, 20_000]) {
			now += after;
			onWork();
			lines.push(at());
		}
		report({ phase: "scoring", message: "Scoring idea 2 of 3…", progress: 65 });
		lines.push(at());
		return { ok: true };
	};
	await asPage({ __isSaladWorker: true, __workerInstanceId: SPACE }, async () => {
		installWorkerBridge({ getRelayHandler: () => handler as never, loadRelayHandlers: async () => {} });
		const bridge = (globalThis as unknown as { window: { __worker: WorkerBridge } }).window.__worker;
		await bridge.runJob({ jobId: "w", tool: "clip_generate_ideas", args: { __ownMachineLanguage: true } });
	});
	const first = { phase: "scoring", message: "Scoring idea 1 of 3…", progress: 60 };
	assert.deepEqual(lines, [
		first,
		{ ...first, value: 1 },
		{ ...first, value: 1 },
		{ ...first, value: 2 },
		{ phase: "scoring", message: "Scoring idea 2 of 3…", progress: 65, value: 2 },
	]);
	// The app takes a changed count for a step (and shows it to nobody without a `max`).
	const { stepAtFor } = await import("../lib/mcp/job-progress");
	const before = { ...first, value: 1, stepAt: 5 };
	assert.equal(stepAtFor(before, { ...first, value: 1 }, 99), 5);
	assert.equal(stepAtFor(before, { ...first, value: 2 }, 99), 99);
});

test("a writing job queued without a call is held for the person's own machine, with a key or without one", async () => {
	const { ownMachineWritingArgs } = await import("../lib/mcp/own-machine-writing");
	const seen = new Date().toISOString();
	const machine = { instance_id: SPACE, provider: "hf_space", status: "ready", enabled: true, last_seen_at: seen, llm_tier: "gemma270m", image_family: "browser-editor", dedicated_user_id: "user-1" };
	const db = fakeTables({ own_cloud_connections: [{ user_id: "user-1", host: "hf_space", instance_id: SPACE, enabled: true }], worker_instances: [machine] }).client as never;
	const row = { pipelineId: "p1", queueItemId: "q1", __background: true, __workerOnly: true };
	const held = await ownMachineWritingArgs(db, "user-1", "generate_social_meta", row);
	assert.equal(held.__instanceId, SPACE);
	assert.equal(held.__ownMachineLanguage, true);
	assert.equal(held.queueItemId, "q1");
	assert.equal(await ownMachineWritingArgs(db, "someone-else", "generate_social_meta", row), row, "no machine of their own: as given");
	assert.equal(await ownMachineWritingArgs(db, "user-1", "queue_qc_render", row), row, "another tool has its own rule");
	// The rule is one, and every place that queues such a row uses it.
	assert.match(read("lib/mcp/relay.ts"), /if \(await ownMachineModelAnswers\(supabase, opts\.userId, opts\.tool, args\)\) \{/);
	for (const [file, times] of [["lib/pipeline/agent/finish-render.ts", 1], ["lib/pipeline/agent/dispatch.ts", 2], ["lib/pipeline/agent/continue-footage.ts", 1]] as const) {
		assert.equal(read(file).match(/\.\.\.\(await writingJobRow\(/g)?.length, times, file);
		assert.equal(read(file).match(/tool: "(clip_generate_ideas|generate_social_meta)"/g)?.length, times, `${file} queues no other`);
	}
});

test("without a machine of their own, a tab of theirs that can write gets the queued job", async () => {
	const { ownMachineWritingArgs } = await import("../lib/mcp/own-machine-writing");
	const GB = 1024 ** 3;
	const ready = { isMobile: false, ready: ["llm:wllama:qwen3.5-4b"], budgetBytes: 6 * GB, loadedBytes: 3 * GB, llmBytes: 3 * GB, pressure: "ok" };
	const row = { pipelineId: "p1", queueItemId: "q1", __background: true, __workerOnly: true };
	const taken = async (device: Record<string, unknown> | null, tables: Record<string, Record<string, unknown>[]> = {}) => {
		const tab = device && { user_id: "user-1", topic: null, disconnected_at: null, last_seen_at: new Date().toISOString(), recent_failures: null, capabilities: device };
		const db = fakeTables({ device_sessions: tab ? [tab] : [], ...tables }).client as never;
		return ownMachineWritingArgs(db, "user-1", "generate_social_meta", row);
	};
	const { __workerOnly: _held, ...open } = row;
	assert.deepEqual(await taken(ready), open, "its tab may take it");
	assert.equal(await taken({ ...ready, ready: [] }), row, "a tab with no model ready does not load one for it");
	assert.equal(await taken(null), row, "no tab open: it waits, as before");
	assert.equal(await taken(ready, { device_ai_preferences: [{ user_id: "user-1", updated_at: "2026-01-01", browser_ai: { languageInBrowser: "box-first" } }] }), row, "a person who said not in the tab");
	// Their own machine goes first, a tab open or not.
	const machine = { instance_id: SPACE, provider: "hf_space", status: "ready", enabled: true, last_seen_at: new Date().toISOString(), llm_tier: "gemma270m", image_family: "browser-editor", dedicated_user_id: "user-1" };
	const both = await taken(ready, { own_cloud_connections: [{ user_id: "user-1", host: "hf_space", instance_id: SPACE, enabled: true }], worker_instances: [machine] });
	assert.deepEqual([both.__instanceId, both.__workerOnly], [SPACE, true]);
});

test("a queued text that nothing can write is written down as ended, with the reason, not left waiting", async () => {
	const { writingJobRow } = await import("../lib/mcp/own-machine-writing");
	const seen = new Date().toISOString();
	const row = { pipelineId: "p1", queueItemId: "q1", __background: true, __workerOnly: true };
	const editor = (id: string, more: Record<string, unknown> = {}) => ({ instance_id: id, provider: "salad", status: "ready", enabled: true, last_seen_at: seen, llm_tier: "qwen9b", image_family: "browser-editor", ...more });
	const placed = (tables: Record<string, Record<string, unknown>[]>, args: Record<string, unknown> = row, userId = "user-1") =>
		writingJobRow(fakeTables({ machine_capabilities: [{ instance_id: SPACE, feature: "llm_gemma270m", status: "pass" }, { instance_id: "salad-1", feature: "llm_qwen9b", status: "pass" }], ...tables }).client as never, userId, "generate_social_meta", args);

	const ended = await placed({});
	assert.equal(ended.status, "error");
	assert.equal(ended.error, NOTHING_CAN_WRITE);
	assert.equal(ended.args, row);
	assert.ok(ended.finished_at && ended.updated_at);

	// Somebody else's own machine is up, or a box dedicated to somebody else: neither comes for this person.
	const theirs = editor(SPACE, { provider: "hf_space", llm_tier: "gemma270m", dedicated_user_id: "user-2" });
	assert.equal((await placed({ worker_instances: [theirs] })).status, "error");
	assert.equal((await placed({ worker_instances: [editor("salad-1", { dedicated_user_id: "user-2" })] })).status, "error");

	// An editor this site runs for everybody, the person's own machine, or a workflow's own: somebody comes.
	assert.deepEqual(await placed({ worker_instances: [editor("salad-1")] }), { args: row, status: "pending" });
	const own = await placed({ own_cloud_connections: [{ user_id: "user-1", host: "hf_space", instance_id: SPACE, enabled: true }], worker_instances: [{ ...theirs, dedicated_user_id: "user-1" }] });
	assert.deepEqual([own.status, own.args.__instanceId], ["pending", SPACE]);
	assert.equal((await placed({}, { ...row, __workflowMachine: { instance: "wf-1" } })).status, "pending");
});

test("a call for a text that nothing can write is refused at once, and somebody else's machine never stands in for the person's own tab", async () => {
	const GB = 1024 ** 3;
	const seen = new Date().toISOString();
	const env = { SUPABASE_URL: TEST_SUPABASE_URL, PUBLIC_SUPABASE_URL: TEST_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: "service", GHL_SHARED_SECRET: "test-secret" };
	const before = { fetch: globalThis.fetch, env: Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])) };
	Object.assign(process.env, env);
	try {
		const { dispatchBrowserJob } = await import("../lib/mcp/relay");
		const tab = { user_id: "user-1", topic: null, disconnected_at: null, last_seen_at: seen, recent_failures: null, capabilities: { isMobile: false, ready: ["llm:wllama:qwen3.5-4b"], budgetBytes: 6 * GB, loadedBytes: 3 * GB, llmBytes: 3 * GB, pressure: "ok" } };
		const theirs = { instance_id: SPACE, provider: "hf_space", status: "ready", enabled: true, last_seen_at: seen, llm_tier: "gemma270m", image_family: "browser-editor", dedicated_user_id: "user-2" };
		const call = async (tool: string, tables: Record<string, Record<string, unknown>[]>) => {
			const asked = restDatabase({ mcp_jobs: [], worker_instances: [theirs], machine_capabilities: [{ instance_id: SPACE, feature: "llm_gemma270m", status: "pass" }], ...tables });
			const answer = await dispatchBrowserJob({ userId: "user-1", tool, args: { inline: true, transcript: "Hello.", provider: "url", fileId: "f1" }, handoff: true, claimTimeoutMs: 1, fileChecked: true }).then(
				(value) => ({ value: value as Record<string, unknown> }),
				(error: Error & { status?: number }) => ({ error }),
			);
			return { answer, queued: asked.filter((a) => a.method === "POST" && a.url.pathname.endsWith("/mcp_jobs")).map((a) => a.body) };
		};
		for (const [tool, itself] of [["generate_social_meta", /queue_set_social_meta/], ["clip_generate_ideas", /clip_add_idea/]] as const) {
			const { answer, queued } = await call(tool, {});
			assert.ok("error" in answer, `${tool} is refused`);
			assert.equal(answer.error.status, 503);
			assert.ok(answer.error.message.startsWith(NOTHING_CAN_WRITE), answer.error.message);
			assert.match(answer.error.message, itself);
			assert.deepEqual(queued, [], `${tool}: nothing is left in the queue`);
		}
		// The person's own tab holds a model: with a stranger's machine up the job used to go past it, to nobody.
		const { queued } = await call("generate_social_meta", { device_sessions: [tab] });
		assert.equal(queued.length, 1);
		assert.equal((queued[0]?.args as Record<string, unknown>).__workerOnly, undefined, "its tab may take it");
	} finally {
		globalThis.fetch = before.fetch;
		for (const [k, v] of Object.entries(before.env)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});

test("the controller stops waiting at a cancel and tells the page, and never reopens a page that is up", async () => {
	const job = { jobId: "j1", userId: "u1", tool: "generate_social_meta", args: {}, pipelineId: "p1", authorizeUrl: "https://x/worker/authorize?t=1" };
	const seats: unknown[] = [];
	const told: string[] = [];
	const pool = (up: boolean, answer: Promise<unknown>) => ({
		has: () => up,
		evaluate: (seat: unknown) => {
			seats.push(seat);
			return answer;
		},
		evaluateOnExisting: (_userId: string, fn: (id: string) => unknown, id: string) =>
			asPage({ __worker: { cancelJob: (jobId: string) => told.push(jobId) } }, async () => fn(id)),
	});

	const waiting = runWithJobCancel("j1", () => runLanguageJobInPage(pool(true, new Promise(() => {})), job));
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(cancelJob("j1"), true);
	await assert.rejects(waiting, (err: unknown) => isJobCancelledError(err as Error));
	assert.deepEqual(told, ["j1"]);

	const done = Promise.resolve({ ran: true, result: 1 });
	assert.deepEqual(await runLanguageJobInPage(pool(false, done), job), { ran: true, result: 1 });
	assert.deepEqual(
		seats.map((s) => (s as { pipelineId: unknown }).pipelineId),
		[null, "p1"],
		"an open page keeps its model and its editor sessions; a new one opens on the job's pipeline",
	);
});

test("the machine writes one job at a time and polls on meanwhile", async () => {
	const line = createWritingLine();
	const ran: string[] = [];
	const ends: (() => void)[] = [];
	const run = (name: string) => () => {
		ran.push(name);
		return new Promise<void>((resolve) => ends.push(resolve));
	};
	assert.equal(line.jobId, null);
	assert.equal(line.start("one", run("one")), true);
	assert.equal(line.jobId, "one", "counted from its start, before its page is up");
	assert.equal(line.start("two", run("two")), false);
	await new Promise((r) => setTimeout(r, 2));
	assert.deepEqual(ran, ["one"]);
	ends[0]();
	await new Promise((r) => setTimeout(r, 2));
	assert.equal(line.jobId, null);
	assert.equal(line.start("two", () => Promise.reject(new Error("page closed"))), true);
	await new Promise((r) => setTimeout(r, 2));
	assert.equal(line.jobId, null, "a failure frees the line too");

	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /if \(job\.tool === TRANSLATE_JOB_TOOL \|\| \(process\.env\.OWN_CLOUD_HOST && runsInPage\(job\)\)\) writingLine\.start\(job\.jobId, run\);\n\t\telse await run\(\);/);
	// Neither a restart onto new code nor an idle exit happens under it.
	assert.match(controller, /const packChromeJobs = Math\.max\(await pool\.totalActiveJobs\(\), writingLine\.jobId === null \? 0 : 1\);/);
	assert.match(controller, /const busy =\n\t\t[^\n]*writingLine\.jobId !== null/);
});

test("the caller is told the job is on their own machine, and why it is slow", () => {
	const base = { workerOnly: true, hasPage: false, ownMachine: true } as const;
	const writes = unclaimedNote({ ...base, writesItself: true });
	assert.match(writes, /^Not started yet: waiting for your own cloud machine/);
	assert.match(writes, /No AI key of yours answers this, so its own language model does/);
	assert.match(unclaimedNote({ ...base, writesItself: true, started: true }), /^Running on your own cloud machine\. No AI key/);
	assert.match(unclaimedNote({ ...base, started: true }), /^Running on your own cloud machine\. Poll/);
	assert.match(unclaimedNote({ ...base, besideOthers: true, started: true }), /^Your own cloud machine sent this to your Hugging Face studio/);

	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /const ownMachine = queued\[OWN_CLOUD_WAIT_ARG\] !== undefined;/);
	assert.match(relay, /note: ownMachine\s+\? ownMachineNote\(opts\.tool, queued, started\)\s+:/);
});
