import assert from "node:assert/strict";
import {
	buildOnOwnCompute,
	NoOwnComputeError,
	type OwnComputeDeps,
	ownComputeBuilds,
} from "../packages/actioneditor-editor/editor/product-lab/build-on-own-compute";

type Call = { kind: string; values: Record<string, unknown> };

/** Stand-in compute: a "machine" that answers each job with one file of the right type. */
function fake(opts: { up?: string[] } = {}) {
	const calls: Call[] = [];
	const kept: File[] = [];
	const up = opts.up ?? ["txt2img", "t2v", "i2v"];
	const deps = {
		machineForKind: async (kind: string) =>
			up.includes(kind) ? { config: { url: "https://machine.test", key: "", runner: "huggingface" }, local: false } : null,
		runMachineJob: async (_config: unknown, kind: string, values: Record<string, unknown>) => {
			calls.push({ kind, values });
			const file =
				kind === "txt2img"
					? new File([new Uint8Array([1, 2, 3])], "out.png", { type: "image/png" })
					: new File([new Uint8Array([4, 5, 6])], "out.mp4", { type: "video/mp4" });
			return { job: {}, files: [file], kind: {} };
		},
		addLocalFiles: async (files: readonly File[]) => {
			kept.push(...files);
			return { added: files.map((f, i) => ({ id: `kept-${i}`, name: f.name })), skipped: [] };
		},
	} as unknown as OwnComputeDeps;
	return { deps, calls, kept };
}

async function main() {
	assert.equal(ownComputeBuilds("images"), true);
	assert.equal(ownComputeBuilds("t2v"), true);
	assert.equal(ownComputeBuilds("i2v"), true);
	// The site's pipelines make these, and documents build in the tab.
	for (const kind of ["slideshow", "talking_avatar", "pdf", "worksheet", "file"] as const) {
		assert.equal(ownComputeBuilds(kind), false, kind);
	}

	{
		// A picture: one txt2img job from the item's prompt, kept on this computer under the item's name.
		const f = fake();
		const out = await buildOnOwnCompute({ kind: "images", title: "Cover: Home Bakers!", brief: "A cover", prompts: ["a warm bakery cover"] }, {}, f.deps);
		assert.equal(out.ref, "local-source:kept-0");
		assert.deepEqual(f.calls.map((c) => c.kind), ["txt2img"]);
		assert.equal(f.calls[0].values.prompt, "a warm bakery cover");
		assert.equal(f.kept[0].name, "cover-home-bakers.png");
		assert.equal(f.kept[0].type, "image/png");
	}

	{
		// Text to video: one clip, from the brief when there is no prompt.
		const f = fake();
		await buildOnOwnCompute({ kind: "t2v", title: "Welcome", brief: "A short welcome clip" }, {}, f.deps);
		assert.deepEqual(f.calls.map((c) => c.kind), ["t2v"]);
		// By the name the desktop app's catalogue lists it under: another name is not sent.
		assert.equal(f.calls[0].values.motionPrompt, "A short welcome clip");
		assert.equal(f.kept[0].name, "welcome.mp4");
	}

	{
		// Image to video: a still first, then the clip drawn from it.
		const f = fake();
		await buildOnOwnCompute({ kind: "i2v", title: "Teaser", brief: "Steam rising off bread" }, {}, f.deps);
		assert.deepEqual(f.calls.map((c) => c.kind), ["txt2img", "i2v"]);
		assert.ok(f.calls[1].values.image instanceof File);
		assert.equal(f.calls[1].values.motionPrompt, "Steam rising off bread");
		assert.equal(f.kept.length, 1);
		assert.equal(f.kept[0].type, "video/mp4");
	}

	{
		// Nothing connected: said as such, and nothing is run or kept.
		const f = fake({ up: [] });
		await assert.rejects(buildOnOwnCompute({ kind: "images", title: "Cover", brief: "" }, {}, f.deps), NoOwnComputeError);
		assert.equal(f.calls.length, 0);
		assert.equal(f.kept.length, 0);
	}

	{
		// Stills work but video has no machine: the still is not drawn for nothing.
		const f = fake({ up: ["txt2img"] });
		await assert.rejects(buildOnOwnCompute({ kind: "i2v", title: "Teaser", brief: "x" }, {}, f.deps), NoOwnComputeError);
		assert.equal(f.calls.length, 0);
	}

	console.log("product-lab-own-compute: ok");
}

void main().catch((e) => {
	console.error(e);
	process.exit(1);
});
