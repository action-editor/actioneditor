/**
 * Seeds (lib/image/seed.ts): every generation draws from its own, a person or an agent can give one,
 * and Count makes that many different pictures on every runner.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HF_STUDIO_ORIGIN, studioRequestFor } from "../lib/compute/hf-studio";
import { workflowRuns } from "../lib/desktop/comfy/job-api";
import { randomSeed, SEED_MAX, seedAt, seedFrom } from "../lib/image/seed";
import { interviewJobArgs } from "../lib/interview/job";
import { getTool } from "../lib/mcp/registry";
import { buildJobForm, type GpuMachineJob } from "../packages/actioneditor-editor/services/gpu-machine";
import { HF_STUDIO_CONFIG, runStudioJob } from "../packages/actioneditor-editor/services/hf-studio-runner";
import { runStillJob } from "../workers/ai-image-video/src/still-job.mjs";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");

test("a seed is a whole number from 1 to 2^32-1; blank, 0 and -1 mean pick one", () => {
	for (const blank of [undefined, null, "", "  ", 0, -1]) assert.equal(seedFrom(blank), undefined);
	assert.equal(seedFrom("42"), 42);
	assert.equal(seedFrom(7.9), 7);
	assert.equal(seedFrom(SEED_MAX), SEED_MAX);
	for (const bad of ["abc", SEED_MAX + 1, Number.NaN, {}, true]) assert.throws(() => seedFrom(bad), /whole number from 1 to/);
	assert.equal(randomSeed(() => 0), 1);
	assert.equal(randomSeed(() => 1 - 2 ** -53), SEED_MAX);
	assert.deepEqual([0, 1, 2].map((i) => seedAt(SEED_MAX - 1, i)), [SEED_MAX - 1, SEED_MAX, 1]);
});

test("Hugging Face: every kind but the upscale sends its seed", () => {
	const people = { leftPrompt: "a", rightPrompt: "b", beats: [{ who: "left", text: "hi" }] };
	const image = ["upload:a"];
	assert.equal(studioRequestFor("txt2img", { prompt: "x", seed: 5 }).params.seed, 5);
	assert.equal(studioRequestFor("image_edit", { prompt: "x", images: image, seed: 5 }).params.seed, 5);
	assert.equal(studioRequestFor("i2v", { motionPrompt: "x", images: image, seed: 5 }).params.seed, 5);
	assert.equal(studioRequestFor("talking_scene", { images: image, audio: "upload:s", seed: 5 }).params.seed, 5);
	assert.equal(studioRequestFor("interview", { interview: people, seed: 5 }).params.seed, 5);
	assert.equal("seed" in studioRequestFor("upscale", { images: image, seed: 5 }).params, false);
});

/** The studio Space behind our server's route. `failFrom`: the job (from 1) the Space refuses. */
function fakeSpace(failFrom = Number.POSITIVE_INFINITY) {
	const seeds: unknown[] = [];
	const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
		if (url === "/api/compute/huggingface/studio") {
			const body = JSON.parse(String(init?.body)) as { op: string; fn: string; data: [string, { seed: unknown }] };
			assert.equal(body.op, "call");
			assert.equal(body.fn, "start");
			if (seeds.length + 1 >= failFrom) return Response.json({ error: "The Space is full." }, { status: 503 });
			seeds.push(body.data[1].seed);
			return Response.json({ answerUrl: `${HF_STUDIO_ORIGIN}/answer/${seeds.length}` });
		}
		const n = url.split("/").pop();
		if (url.includes("/answer/")) {
			const answer = { job: `job${n}`, done: true, files: [`${HF_STUDIO_ORIGIN}/gradio_api/file=/tmp/${n}/image.png`] };
			return new Response(`event: complete\ndata: ${JSON.stringify([answer])}\n\n`);
		}
		return new Response(new Blob([url], { type: "image/png" }));
	};
	return { seeds, fetchImpl };
}

const run = (fetchImpl: ReturnType<typeof fakeSpace>["fetchImpl"], values: Record<string, string | number>, onUpdate?: (job: GpuMachineJob) => void) =>
	runStudioJob("txt2img", { prompt: "a car", ...values }, { fetchImpl, workflow: {}, onUpdate });

test("Hugging Face: Count makes that many jobs on the next seeds, and says which", async () => {
	const space = fakeSpace();
	const seen: GpuMachineJob[] = [];
	const { files, job } = await run(space.fetchImpl, { count: 4, seed: 100 }, (j) => seen.push(j));
	assert.deepEqual(space.seeds, [100, 101, 102, 103]);
	assert.equal(files.length, 4);
	assert.equal(new Set(files.map((f) => f.name)).size, 4, "each file its own name");
	assert.deepEqual([job.result?.seed, job.result?.seeds], [100, [100, 101, 102, 103]]);
	assert.equal(seen.filter((j) => j.status === "done").length, 1, "done once, with the last picture");
	assert.deepEqual(seen.at(-1)?.progress, { value: 4, max: 4 });
});

test("Hugging Face: no seed given is a new one each time, never the Space's 1", async () => {
	const space = fakeSpace();
	for (let i = 0; i < 5; i++) await run(space.fetchImpl, {});
	assert.equal(new Set(space.seeds).size, 5);
	assert.ok(space.seeds.every((s) => Number.isInteger(s) && Number(s) >= 1 && Number(s) <= SEED_MAX));
});

test("Hugging Face: a batch that fails part way keeps the pictures it made and says so", async () => {
	const { files, job } = await run(fakeSpace(3).fetchImpl, { count: 4, seed: 9 });
	assert.equal(files.length, 2);
	assert.deepEqual([job.result?.seeds, job.result?.asked, job.result?.stoppedBecause], [[9, 10], 4, "The Space is full."]);
	await assert.rejects(run(fakeSpace(1).fetchImpl, { count: 4 }), /The Space is full/);
	assert.equal(HF_STUDIO_CONFIG.runner, "huggingface");
	// The seed is chosen before the run, so a job that moves to the next machine keeps it.
	const machine = read("packages/actioneditor-editor/services/gpu-machine.ts");
	assert.ok(machine.indexOf("?? randomSeed()") < machine.indexOf("const ran = await runStudioJob("));
	assert.match(machine, /return runMachineJob\(next\.config, kindName, values, opts\)/);
});

test("the boxes and My GPU: a still job draws each picture on the next seed, random when none is given", async () => {
	const draw = async (args: Record<string, unknown>) => {
		const seeds: number[] = [];
		await runStillJob(
			{ jobId: "j", tool: "editor_generate_image", args: { prompt: "a car", ...args } },
			{
				fetchBytes: async () => Buffer.from("x"),
				runLockedWorkflow: async (o: { inputs: { seed: number } }) => {
					seeds.push(o.inputs.seed);
					return { bytes: Buffer.from(`still-${seeds.length}`), contentType: "image/png" };
				},
			},
		);
		return seeds;
	};
	assert.deepEqual(await draw({ count: 3, seed: 50 }), [50, 51, 52]);
	const [a, b] = [await draw({ count: 2 }), await draw({ count: 2 })];
	assert.equal(new Set([...a, ...b]).size, 4);
	// My GPU's own form runs the same job: the seed typed for it goes along.
	assert.match(read("workers/gpu-panel/gpu-panel.mjs"), /scenePrompt: prompt,\s*\.\.\.\(Number\(inputs\.seed\) > 0 \? \{ seed: Number\(inputs\.seed\) \} : \{\}\)/);
});

test("Local AI and a machine's form take the seed", () => {
	const runs = workflowRuns("txt2img", { fields: { prompt: "x", count: "3", seed: "8" }, images: {} });
	assert.ok(Array.isArray(runs));
	assert.deepEqual(runs.map((r) => r.inputs.seed), [8, 9, 10]);
	const kind = { kind: "txt2img", label: "Image", output: "image" as const, fields: [] };
	assert.equal(buildJobForm(kind, { seed: 8 }).get("seed"), "8");
	assert.equal(buildJobForm(kind, {}).has("seed"), false, "the machine picks its own");
});

test("a person and an agent can give a seed", () => {
	for (const name of ["editor_generate_image", "editor_compose_image", "ai_content_compose_still", "editor_animate_image", "editor_animate_scene", "editor_interview"]) {
		const props = getTool(name)?.inputSchema.properties as Record<string, unknown> | undefined;
		assert.ok(props?.seed, `${name} takes a seed`);
	}
	const interview = { leftPrompt: "a man", rightPrompt: "a woman", backgroundPrompt: "a park", beats: [{ who: "left", text: "hi" }] };
	assert.equal(interviewJobArgs({ ...interview, seed: 12 }).seed, 12);
	assert.equal("seed" in interviewJobArgs(interview), false);
	const panel = read("packages/actioneditor-editor/editor/GenerateImagePanel.tsx");
	assert.match(panel, /title=\{t\("seed\.title"\)\}/);
	assert.equal((panel.match(/typedSeed \? \{ seed: typedSeed \} : \{\}/g) ?? []).length, 7, "every way the window starts or schedules a run");
	assert.match(read("app/api/ai-content/generate-image/route.ts"), /seed: body\.seed/);
	assert.match(read("app/api/ai-content/compose/route.ts"), /seed: body\.seed/);
});

test("an interview that names no voices gives the two people different ones", async () => {
	const { interviewJobArgs, interviewVoices } = await import("@/lib/interview/job");
	const call = {
		leftPrompt: "a woman in a green coat",
		rightPrompt: "a man in a navy raincoat",
		backgroundPrompt: "a quiet street",
		beats: [{ who: "right", text: "Good morning." }],
	};
	const none = interviewJobArgs(call);
	assert.equal(none.leftVoice, "af_heart");
	assert.equal(none.rightVoice, "am_adam");
	const named = interviewJobArgs({ ...call, leftVoice: "bf_emma", rightVoice: "bm_george" });
	assert.deepEqual([named.leftVoice, named.rightVoice], ["bf_emma", "bm_george"]);
	assert.deepEqual(interviewVoices("am_adam", ""), { leftVoice: "am_adam", rightVoice: "af_heart" });
	assert.deepEqual(interviewVoices(undefined, "af_heart"), { leftVoice: "am_adam", rightVoice: "af_heart" });
	assert.deepEqual(interviewVoices("af_heart", "af_heart"), { leftVoice: "af_heart", rightVoice: "af_heart" }, "named the same on purpose");
});
