/**
 * "Copy workflows to my ComfyUI" (the desktop ComfyUI plan, section 7):
 * our API-format workflows become editor-format ones the sidebar can open,
 * with every link, widget value and seed control where the frontend expects.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	type ApiWorkflow,
	apiToUiWorkflow,
	type ObjectInfoNode,
	type UiLink,
	type UiWorkflow,
	userdataUrl,
	workflowForComfy,
} from "../lib/desktop/comfy/ui-workflow";

const dir = join(import.meta.dirname, "..", "workers", "ai-image-video", "comfy", "workflows");
const load = (name: string): ApiWorkflow => JSON.parse(readFileSync(join(dir, name), "utf8"));

const seed = ["INT", { default: 0, min: 0, max: 2 ** 53 - 1, control_after_generate: true }] as const;
const OBJECT_INFO: Record<string, ObjectInfoNode> = {
	UNETLoader: {
		input: { required: { unet_name: [["a.safetensors", "b.safetensors"]], weight_dtype: [["default", "fp8_e4m3fn"]] } },
		output: ["MODEL"],
	},
	ModelSamplingAuraFlow: {
		input: { required: { model: ["MODEL"], shift: ["FLOAT", { default: 1.73 }] } },
		output: ["MODEL"],
	},
	CLIPLoader: {
		input: {
			required: { clip_name: [["c.safetensors"]], type: [["stable_diffusion", "qwen_image", "flux2"]] },
			optional: { device: [["default", "cpu"]] },
		},
		output: ["CLIP"],
	},
	VAELoader: { input: { required: { vae_name: [["v.safetensors"]] } }, output: ["VAE"] },
	CLIPTextEncode: {
		input: { required: { text: ["STRING", { multiline: true }], clip: ["CLIP"] } },
		output: ["CONDITIONING"],
	},
	EmptySD3LatentImage: {
		input: {
			required: { width: ["INT", { default: 1024 }], height: ["INT", { default: 1024 }], batch_size: ["INT", { default: 1 }] },
		},
		output: ["LATENT"],
	},
	KSampler: {
		input: {
			required: {
				model: ["MODEL"],
				seed,
				steps: ["INT", { default: 20 }],
				cfg: ["FLOAT", { default: 8 }],
				sampler_name: [["euler", "dpmpp_2m"]],
				scheduler: [["simple", "karras"]],
				positive: ["CONDITIONING"],
				negative: ["CONDITIONING"],
				latent_image: ["LATENT"],
				denoise: ["FLOAT", { default: 1 }],
			},
		},
		output: ["LATENT"],
	},
	VAEDecode: { input: { required: { samples: ["LATENT"], vae: ["VAE"] } }, output: ["IMAGE"] },
	SaveImage: {
		input: { required: { images: ["IMAGE"], filename_prefix: ["STRING", { default: "ComfyUI" }] }, hidden: { prompt: "PROMPT" } },
		output: [],
	},
	ConditioningZeroOut: { input: { required: { conditioning: ["CONDITIONING"] } }, output: ["CONDITIONING"] },
	LoadImage: { input: { required: { image: [["example.png"], { image_upload: true }] } }, output: ["IMAGE", "MASK"] },
	ImageScaleToTotalPixels: {
		input: {
			required: {
				image: ["IMAGE"],
				upscale_method: [["nearest-exact", "lanczos"]],
				megapixels: ["FLOAT", { default: 1 }],
				resolution_steps: ["INT", { default: 1 }],
			},
		},
		output: ["IMAGE"],
	},
	VAEEncode: { input: { required: { pixels: ["IMAGE"], vae: ["VAE"] } }, output: ["LATENT"] },
	ReferenceLatent: {
		input: { required: { conditioning: ["CONDITIONING"] }, optional: { latent: ["LATENT"] } },
		output: ["CONDITIONING"],
	},
	CFGGuider: {
		input: {
			required: { model: ["MODEL"], positive: ["CONDITIONING"], negative: ["CONDITIONING"], cfg: ["FLOAT", { default: 8 }] },
		},
		output: ["GUIDER"],
	},
	EmptyFlux2LatentImage: {
		input: {
			required: { width: ["INT", { default: 1024 }], height: ["INT", { default: 1024 }], batch_size: ["INT", { default: 1 }] },
		},
		output: ["LATENT"],
	},
	Flux2Scheduler: {
		input: {
			required: { steps: ["INT", { default: 20 }], width: ["INT", { default: 1024 }], height: ["INT", { default: 1024 }] },
		},
		output: ["SIGMAS"],
	},
	RandomNoise: { input: { required: { noise_seed: ["INT", { default: 0 }] } }, output: ["NOISE"] },
	KSamplerSelect: { input: { required: { sampler_name: [["euler", "dpmpp_2m"]] } }, output: ["SAMPLER"] },
	SamplerCustomAdvanced: {
		input: {
			required: { noise: ["NOISE"], guider: ["GUIDER"], sampler: ["SAMPLER"], sigmas: ["SIGMAS"], latent_image: ["LATENT"] },
		},
		output: ["LATENT", "LATENT"],
		output_name: ["output", "denoised_output"],
	},
	PrimitiveInt: { input: { required: { value: ["INT", { default: 0 }] } }, output: ["INT"] },
};

/** Every API link appears once in `links`, from the right output to the right input, and both ends point back at it. */
function assertLinks(api: ApiWorkflow, ui: UiWorkflow) {
	const byId = new Map(ui.nodes.map((n) => [n.id, n]));
	let expected = 0;
	for (const [key, node] of Object.entries(api)) {
		const target = byId.get(Number(key));
		assert.ok(target, `node ${key} missing`);
		for (const [name, value] of Object.entries(node.inputs)) {
			if (!Array.isArray(value)) continue;
			expected++;
			const [originKey, originSlot] = value as [string, number];
			const targetSlot = target.inputs.findIndex((i) => i.name === name);
			assert.ok(targetSlot >= 0, `${key}.${name} has no input slot`);
			const matches: UiLink[] = ui.links.filter((l) => l[3] === target.id && l[4] === targetSlot);
			assert.equal(matches.length, 1, `${key}.${name} should have one link`);
			const [linkId, originId, slot, , , type] = matches[0];
			assert.equal(originId, Number(originKey));
			assert.equal(slot, originSlot);
			assert.equal(target.inputs[targetSlot].link, linkId);
			const origin = byId.get(originId);
			assert.ok(origin);
			assert.equal(origin.outputs[slot].type, type);
			assert.ok(origin.outputs[slot].links.includes(linkId));
		}
	}
	assert.equal(ui.links.length, expected);
	assert.equal(ui.last_link_id, expected);
	assert.equal(new Set(ui.links.map((l) => l[0])).size, expected);
	const referenced = ui.nodes.flatMap((n) => n.outputs.flatMap((o) => o.links));
	assert.equal(referenced.length, expected, "no output lists a link twice or a link that does not exist");
}

for (const file of ["txt2img.json", "flux2_klein_edit.json"]) {
	test(`${file}: every node and link survives`, () => {
		const api = load(file);
		const ui = apiToUiWorkflow(api, OBJECT_INFO);
		assert.equal(ui.version, 0.4);
		assert.deepEqual(ui.groups, []);
		assert.deepEqual(ui.extra, {});
		assert.equal(ui.nodes.length, Object.keys(api).length);
		for (const [key, node] of Object.entries(api)) {
			const uiNode = ui.nodes.find((n) => n.id === Number(key));
			assert.ok(uiNode);
			assert.equal(uiNode.type, node.class_type);
			assert.equal(uiNode.properties["Node name for S&R"], node.class_type);
		}
		assert.equal(ui.last_node_id, Math.max(...Object.keys(api).map(Number)));
		assertLinks(api, ui);
		// Every link points to a later column and a later run order.
		const byId = new Map(ui.nodes.map((n) => [n.id, n]));
		for (const [, from, , to] of ui.links) {
			assert.ok((byId.get(from)?.pos[0] ?? 0) < (byId.get(to)?.pos[0] ?? 0));
			assert.ok((byId.get(from)?.order ?? 0) < (byId.get(to)?.order ?? 0));
		}
		assert.equal(new Set(ui.nodes.map((n) => n.order)).size, ui.nodes.length);
	});
}

test("txt2img widget values follow object_info's order, with the seed's control value", () => {
	const ui = apiToUiWorkflow(load("txt2img.json"), OBJECT_INFO);
	const node = (id: number) => ui.nodes.find((n) => n.id === id);
	assert.deepEqual(node(8)?.widgets_values, [1, "fixed", 20, 4, "euler", "simple", 1]);
	assert.deepEqual(
		node(8)?.inputs.map((i) => i.name),
		["model", "positive", "negative", "latent_image"],
	);
	assert.deepEqual(node(5)?.widgets_values, ["a red cube on a table"]);
	assert.deepEqual(node(2)?.widgets_values, [3.1]);
	assert.deepEqual(node(3)?.widgets_values, ["qwen_2.5_vl_7b_fp8_scaled.safetensors", "qwen_image", "default"]);
	assert.deepEqual(node(10)?.widgets_values, ["openreel_txt2img"]);
	assert.deepEqual(node(10)?.outputs, []);
	assert.deepEqual(node(8)?.size, [320, 120 + 24 * 7]);
});

test("flux2 klein: noise_seed gets its control value, optional sockets and named outputs", () => {
	const ui = apiToUiWorkflow(load("flux2_klein_edit.json"), OBJECT_INFO);
	const node = (id: number) => ui.nodes.find((n) => n.id === id);
	assert.deepEqual(node(15)?.widgets_values, [1, "fixed"]);
	assert.deepEqual(node(8)?.widgets_values, ["lanczos", 1.0, 16]);
	assert.deepEqual(
		node(10)?.inputs.map((i) => i.name),
		["conditioning", "latent"],
	);
	assert.deepEqual(
		node(17)?.outputs.map((o) => o.name),
		["output", "denoised_output"],
	);
	assert.deepEqual(node(17)?.outputs[1].links, []);
});

test("missing widget values take object_info's defaults; a linked widget keeps its slot", () => {
	const api: ApiWorkflow = {
		a: { class_type: "PrimitiveInt", inputs: { value: 42 }, _meta: { title: "Seed" } },
		"3": {
			class_type: "KSampler",
			inputs: { seed: ["a", 0], model: ["5", 0], positive: ["5", 1], negative: ["5", 1], latent_image: ["5", 2] },
		},
		"5": { class_type: "UNETLoader", inputs: {} },
	};
	const ui = apiToUiWorkflow(api, {
		...OBJECT_INFO,
		UNETLoader: { ...OBJECT_INFO.UNETLoader, output: ["MODEL", "CONDITIONING", "LATENT"] },
	});
	const prim = ui.nodes.find((n) => n.type === "PrimitiveInt");
	assert.equal(prim?.id, 6, "a non-numeric id takes the next free number");
	assert.equal(prim?.title, "Seed");
	const sampler = ui.nodes.find((n) => n.id === 3);
	assert.equal(sampler?.title, undefined);
	assert.deepEqual(sampler?.widgets_values, [0, "fixed", 20, 8, "euler", "simple", 1]);
	const seedInput = sampler?.inputs.find((i) => i.name === "seed");
	assert.deepEqual(seedInput?.widget, { name: "seed" });
	assert.equal(seedInput?.type, "INT");
	const link = ui.links.find((l) => l[0] === seedInput?.link);
	assert.deepEqual(link?.slice(1), [6, 0, 3, sampler?.inputs.indexOf(seedInput as never), "INT"]);
	assert.deepEqual(ui.nodes.find((n) => n.id === 5)?.widgets_values, ["a.safetensors", "default"]);
	assert.equal(ui.links.length, 5);
});

test("a class their ComfyUI lacks throws, naming it", () => {
	const api = load("flux2_klein_edit.json");
	const { Flux2Scheduler: _gone, ...partial } = OBJECT_INFO;
	assert.throws(() => apiToUiWorkflow(api, partial), /Flux2Scheduler/);
});

test("workflowForComfy puts the copy in our folder; the userdata URL encodes the slashes", () => {
	const { path, body } = workflowForComfy("Generate image", load("txt2img.json"), OBJECT_INFO);
	assert.equal(path, "workflows/Action Editor/Generate image.json");
	assert.equal(body.nodes.length, 10);
	assert.equal(workflowForComfy("a/b.json", load("txt2img.json"), OBJECT_INFO).path, "workflows/Action Editor/a-b.json");
	assert.equal(
		userdataUrl("http://127.0.0.1:8188/", path),
		"http://127.0.0.1:8188/api/userdata/workflows%2FAction%20Editor%2FGenerate%20image.json",
	);
});
