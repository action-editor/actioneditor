/**
 * Both new generative tools sit on top of a fallback that produces *something*:
 * I2V degrades to a parallax camera move, the talking portrait to a mouth driven
 * by the audio envelope. An agent that reports "animated your image" for a slow
 * zoom is lying on our behalf, so the fallback has to be visible in the result —
 * in a `mode` field, in a `note` a human can read, and in `ai_load_model` before
 * anything is promised.
 *
 * The other half is the GPU: one model at a time, and until now an acquire that
 * waited on a wedged worker waited forever.
 */

import assert from "node:assert/strict";
import { decideAiLoad } from "../lib/mcp/ai-load-plan";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { editorTools } from "../lib/mcp/tools/editor";
import { generationTools } from "../lib/mcp/tools/generation";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const animate = editorTools.find((t) => t.name === "editor_animate_image");
const portrait = editorTools.find((t) => t.name === "editor_generate_portrait");
const loadModel = generationTools.find((t) => t.name === "ai_load_model");

/** The result branch of browserResult(anyOf[result, running-handle]). */
function resultShape(tool: {
	outputSchema?: unknown;
}): Record<string, unknown> {
	const branches = (
		tool.outputSchema as {
			anyOf?: Array<{ properties?: Record<string, unknown> }>;
		}
	)?.anyOf;
	return (branches?.[0]?.properties ?? {}) as Record<string, unknown>;
}

test("both tools exist as long-running browser work with a handler behind them", () => {
	for (const tool of [animate, portrait]) {
		assert.ok(tool, "the tool is registered");
		assert.equal(tool?.runtime, "browser", "the models run in the user's tab");
		assert.equal(
			(tool as { longRunning?: boolean }).longRunning,
			true,
			"a multi-second render must hand back a job to poll, not hold the request",
		);
	}
	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(relay, /editor_animate_image: editorAnimateImage/);
	assert.match(relay, /editor_generate_portrait: editorGeneratePortrait/);
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /export async function editorAnimateImage/);
	assert.match(ops, /export async function editorGeneratePortrait/);
});

test("which engine ran is part of the answer, not a detail in a log", () => {
	assert.deepEqual((resultShape(animate!).mode as { enum?: string[] })?.enum, [
		"geometric",
	]);
	assert.deepEqual((resultShape(portrait!).mode as { enum?: string[] })?.enum, [
		"neural",
		"lite",
	]);
	for (const tool of [animate, portrait]) {
		assert.ok(
			(
				tool?.outputSchema as { anyOf?: Array<{ required?: string[] }> }
			).anyOf?.[0]?.required?.includes("mode"),
			`${tool?.name} always reports its mode`,
		);
		assert.ok(resultShape(tool!).note, "with a sentence the agent can pass on");
	}
	// The descriptions tell the agent to look, in terms that survive skimming.
	assert.match(String(animate?.description), /READ THE RETURNED `mode`/);
	assert.match(
		String(animate?.description),
		/parallax camera move|camera move over the still/,
		"and say what the fallback actually is",
	);
	assert.match(String(portrait?.description), /READ THE RETURNED `mode`/);
	assert.match(String(portrait?.description), /mouth/i);

	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(
		/mode: res\.mode,[\s\S]{0,700}does not invent new content/.test(
			ops,
		),
		"the geometric note names the limitation rather than hedging",
	);
	assert.ok(
		/res\.mode === "lite"[\s\S]{0,300}Speech is real; head motion is not/.test(
			ops,
		),
		"and the lite note separates what worked from what didn't",
	);
});

test("the clip's length comes from the generator, not from the caller", () => {
	// Speech decides a portrait's duration; asking for one would produce a clip
	// whose audio is cut off or padded with silence.
	const props = portrait?.inputSchema.properties as Record<string, unknown>;
	assert.ok(!props.duration && !props.durationSec, "no duration input");
	assert.match(
		String(portrait?.description),
		/length is set by how long the speech takes/i,
	);

	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(
		/durationSec: res\.audioDuration,/.test(ops),
		"the timeline clip is as long as the audio",
	);
	// Animation length IS a caller choice, but a bounded one: frames cost time.
	const animProps = animate?.inputSchema.properties as Record<
		string,
		Record<string, unknown>
	>;
	assert.match(String(animProps.durationSec.description), /1\.\.6/);
	assert.ok(
		/Math\.min\(6, Math\.max\(1, num\(args\.durationSec, 2\)\)\)/.test(ops),
		"and the cap is enforced, not just documented",
	);
	assert.ok(
		/durationSec: frames \/ fps,/.test(ops),
		"the clip length matches the frames actually rendered",
	);
});

test("no WebGPU is an error for a portrait; an animation needs none", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(
		/async function requireWebGpu[\s\S]{0,400}There is no cloud fallback for it/.test(
			ops,
		),
		"the message says why waiting won't help",
	);
	assert.match(ops, /await requireWebGpu\("Talking-portrait generation"\)/);
	// The tab's animation is a canvas warp with no model (SD-Turbo's motion path was removed).
	assert.doesNotMatch(ops, /await requireWebGpu\("Image animation"\)/);
});

test("ai_load_model warms the first Chrome that has the model and names the rest", () => {
	const base = {
		browserUp: false,
		browserWebgpu: false,
		lightningUp: false,
		lightningId: null,
		lightningWebgpu: false,
		fullUp: true,
		fullId: "full-1",
		lightUp: true,
		lightId: "light-1",
		comfyUp: true,
		comfyTxt2img: true,
		comfyI2v: true,
	};
	const text = decideAiLoad({ ...base, category: "clipping" });
	assert.equal(text.warm?.surface, "chrome-full");
	assert.equal(text.warm?.instanceId, "full-1");
	assert.ok(text.ours.chromeLight.runs.some((r) => r.includes("Qwen 0.6B")));
	assert.ok(text.ours.comfy.runs.some((r) => r.includes("Wan")));

	// No Chrome holds an image model: an old caller's txt2img warms nothing and is told where pictures are made.
	const local = decideAiLoad({
		...base,
		category: "txt2img",
		browserUp: true,
		browserWebgpu: true,
	});
	assert.equal(local.warm, null);
	assert.match(local.note, /Qwen-Image on a ComfyUI box/);

	const portrait = decideAiLoad({ ...base, category: "talkingPortrait", fullUp: false });
	assert.equal(portrait.warm, null);

	const svg = decideAiLoad({ ...base, category: "svgGraphics", browserUp: true, browserWebgpu: true });
	assert.equal(svg.warm, null);
	assert.match(svg.note, /nothing to warm/);

	const i2v = decideAiLoad({ ...base, category: "i2v" });
	assert.equal(i2v.warm, null);
	assert.match(i2v.note, /Wan/);
});

test("ai_load_model can answer 'would this fall back?' before we promise anything", () => {
	const props = loadModel?.inputSchema.properties as Record<
		string,
		Record<string, unknown>
	>;
	assert.deepEqual(props.category.enum, [
		"clipping",
		"contentWriting",
		"svgGraphics",
		"talkingPortrait",
	]);
	const out = resultShape(loadModel!);
	assert.ok(out.ready, "readiness is advertised");
	assert.ok(out.missing, "and which files are absent, so it is actionable");
	assert.deepEqual(
		(out.notice as { type?: unknown })?.type,
		["string", "null"],
		"notice is optional so a live result that omits it is not a schema lie",
	);
	assert.equal(
		(loadModel as { longRunning?: boolean }).longRunning,
		true,
		"warming a 2.3GB model cannot be a blocking call",
	);

	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	// Probing, not loading: learning "the weights aren't published" should not
	// cost a multi-gigabyte download.
	assert.ok(
		/probeTalkingPortraitNeuralModels\(\)/.test(relay),
		"the portrait answer comes from a probe",
	);
	assert.ok(
		/lite \(mouth-only\) path/.test(relay),
		"naming the consequence rather than just a boolean",
	);
	assert.doesNotMatch(relay, /loadTxt2Img|probeI2VNeuralModels/);
});

test("a wedged model cannot hold the GPU forever", async () => {
	const src = read(
		"packages/actioneditor-editor/services/browser-ai/gpu-arbitration.ts",
	);
	assert.match(src, /UNLOAD_TIMEOUT_MS = 20_000/);
	assert.ok(
		/never answers — awaiting it unbounded/.test(src),
		"the comment records the failure this replaces",
	);
	assert.ok(
		/withTimeout\(Promise\.resolve\(prev\(\)\), unloadTimeoutMs/.test(src),
		"the outgoing owner's unload is bounded",
	);
	assert.ok(
		/taking it anyway/.test(src),
		"and we take the GPU rather than leaving it unusable",
	);
	assert.ok(
		/withTimeout\(disposeBrowserLlm\(\), unloadTimeoutMs/.test(src),
		"the LLM dispose is bounded too — it is the same hazard",
	);

	const {
		acquireBrowserAi,
		releaseBrowserAi,
		registerBrowserAiUnloader,
		getBrowserAiOwner,
		GpuBusyError,
	} = await import(
		"../packages/actioneditor-editor/services/browser-ai/gpu-arbitration"
	);

	// A hung unloader, with both waits shortened so the test doesn't sit through
	// the real 20s. The claim is refused rather than hanging.
	registerBrowserAiUnloader("export", () => new Promise<void>(() => {}));
	await acquireBrowserAi("export");
	assert.equal(getBrowserAiOwner(), "export");
	await assert.rejects(
		() => acquireBrowserAi("chatterbox", { timeoutMs: 30, unloadTimeoutMs: 200 }),
		(e: unknown) => {
			assert.ok(e instanceof GpuBusyError, "the caller gets a typed refusal");
			assert.match(String((e as Error).message), /still busy with export/);
			assert.match(
				String((e as Error).message),
				/try again/,
				"and is told what to do about it",
			);
			return true;
		},
		"an acquire that cannot complete fails instead of hanging",
	);

	// The abandoned claim must not take the GPU once its unload finally times out —
	// otherwise the owner is a job nobody is running.
	await new Promise((r) => setTimeout(r, 400));
	assert.notEqual(
		getBrowserAiOwner(),
		"chatterbox",
		"a caller that gave up is not the owner",
	);

	// And the next claim still works: a stuck worker must not take every future
	// generation down with it.
	registerBrowserAiUnloader("export", () => {});
	await acquireBrowserAi("llm", { timeoutMs: 5_000, unloadTimeoutMs: 200 });
	assert.equal(getBrowserAiOwner(), "llm");
	await releaseBrowserAi("llm");
	assert.equal(getBrowserAiOwner(), "none");
});

test("concurrent claims hand over one at a time", async () => {
	const { acquireBrowserAi, registerBrowserAiUnloader, getBrowserAiOwner } =
		await import("../packages/actioneditor-editor/services/browser-ai/gpu-arbitration");

	const order: string[] = [];
	let inFlight = 0;
	const unloader = (name: string) => async () => {
		inFlight++;
		// Two overlapping unloads would mean two owners tearing down at once, which
		// is how both end up half-loaded.
		assert.equal(inFlight, 1, `${name} unloaded alone`);
		await new Promise((r) => setTimeout(r, 10));
		order.push(name);
		inFlight--;
	};

	registerBrowserAiUnloader("export", unloader("export"));
	registerBrowserAiUnloader("chatterbox", unloader("chatterbox"));
	await acquireBrowserAi("export");
	await Promise.all([
		acquireBrowserAi("chatterbox", { timeoutMs: 5_000 }),
		acquireBrowserAi("talking-portrait", { timeoutMs: 5_000 }),
	]);
	assert.deepEqual(order, ["export", "chatterbox"], "each handover completed in turn");
	assert.equal(getBrowserAiOwner(), "talking-portrait", "the last claim wins");
});
