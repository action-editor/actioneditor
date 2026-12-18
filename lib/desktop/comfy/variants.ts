/**
 * Mac and AMD model variants (stage 4, D12): the files a feature reads and the
 * graph it sends, by kind of computer. NVIDIA keeps the boxes' fp8 files. An
 * Apple chip cannot hold fp8 (MPS has no float8 type), and ROCm's fp8 on
 * consumer AMD cards is unproven, so both take:
 *
 * - the big diffusion models as GGUF Q5_K_M (the middle of D12's Q4–Q6), read
 *   by city96's ComfyUI-GGUF (`UnetLoaderGGUF`, Apache-2.0, node-pack.ts):
 *   QuantStack's Wan 2.2 I2V, T2V and S2V, city96's Qwen-Image;
 * - the text encoders as the first-party bf16/fp16 files on ComfyUI's own
 *   `CLIPLoader` (Comfy-Org's umT5 fp16 and Qwen2.5-VL 7B bf16);
 * - Flux 2 klein 4B as Black Forest Labs' own bf16 file, small enough as is.
 *
 * Each repo checked 2026-12-04: Apache-2.0, ungated, the same models the boxes
 * run (so the training-data check is theirs), every file pinned to a revision
 * and its SHA-256. Graphs are written once with the fp8 names; `variantGraph`
 * swaps the loaders on the way to ComfyUI (comfy-runtime.mjs setPromptTransform).
 *
 * Pure: no Node, no Electron.
 */
import type { ComfyPlatform } from "./checklist";
import type { ModelFile } from "./features";

export type ModelVariant = "fp8" | "gguf";

/** GGUF/bf16 on Apple chips and AMD cards, the boxes' fp8 everywhere else. */
export function modelVariant(platform: ComfyPlatform): ModelVariant {
	return platform === "apple" || platform === "amd" ? "gguf" : "fp8";
}

/** The node that reads a GGUF diffusion model (ComfyUI-GGUF). */
export const GGUF_UNET_NODE = "UnetLoaderGGUF";

interface Swap {
	file: ModelFile;
	/** Read by UnetLoaderGGUF; otherwise the same loader with another name. */
	gguf: boolean;
}

const hf = (repo: string, revision: string, file: string) => `https://huggingface.co/${repo}/resolve/${revision}/${file}`;
const WAN_I2V = ["QuantStack/Wan2.2-I2V-A14B-GGUF", "6c6717459277b9cd1f72579d78a0fd62a79e57dc"] as const;
const WAN_T2V = ["QuantStack/Wan2.2-T2V-A14B-GGUF", "73eafba53a1a8f29254e4c77f92e74ea27d7cd6f"] as const;
const WAN_S2V = ["QuantStack/Wan2.2-S2V-14B-GGUF", "f3e3bb574e18741431bc6ba84892f06286c29328"] as const;
const QWEN_IMAGE = ["city96/Qwen-Image-gguf", "e77babc55af111419e1714a7a0a848b9cac25db7"] as const;
const COMFY_QWEN = ["Comfy-Org/Qwen-Image_ComfyUI", "1f12b17be14c89b026c51a91d67c32f84bb047bc"] as const;
const COMFY_WAN = ["Comfy-Org/Wan_2.2_ComfyUI_Repackaged", "5df3a4a3ed0628002308022198249dbbbd045d09"] as const;
const KLEIN = ["black-forest-labs/FLUX.2-klein-4B", "e7b7dc27f91deacad38e78976d1f2b499d76a294"] as const;

function gguf(src: readonly [string, string], hfPath: string, minBytes: number, sha256: string): Swap {
	return { gguf: true, file: { folder: "diffusion_models", name: hfPath.split("/").pop() as string, minBytes, sha256, url: hf(src[0], src[1], hfPath) } };
}
function plain(src: readonly [string, string], folder: string, hfPath: string, minBytes: number, sha256: string): Swap {
	return { gguf: false, file: { folder, name: hfPath.split("/").pop() as string, minBytes, sha256, url: hf(src[0], src[1], hfPath) } };
}

/** The fp8 file name a graph or feature names → what an Apple chip or AMD card reads instead. */
export const GGUF_SWAPS: Readonly<Record<string, Swap>> = {
	"wan2.2_i2v_high_noise_14B_fp8_scaled.safetensors": gguf(
		WAN_I2V,
		"HighNoise/Wan2.2-I2V-A14B-HighNoise-Q5_K_M.gguf",
		10_792_055_296,
		"163e9e5ae7ff83a4598d55242c767384be8909749dc07240d388a24838e8bac6",
	),
	"wan2.2_i2v_low_noise_14B_fp8_scaled.safetensors": gguf(
		WAN_I2V,
		"LowNoise/Wan2.2-I2V-A14B-LowNoise-Q5_K_M.gguf",
		10_792_055_296,
		"c5affcba15576959fa6d63c18261275b6407c3edd5ad3d8ab1c420e96f9d05d0",
	),
	"wan2.2_t2v_high_noise_14B_fp8_scaled.safetensors": gguf(
		WAN_T2V,
		"HighNoise/Wan2.2-T2V-A14B-HighNoise-Q5_K_M.gguf",
		10_790_416_896,
		"fe704eb3541b09edb9cb675d58443bebccbabba0c9f5353305a6e01d9d9a2478",
	),
	"wan2.2_t2v_low_noise_14B_fp8_scaled.safetensors": gguf(
		WAN_T2V,
		"LowNoise/Wan2.2-T2V-A14B-LowNoise-Q5_K_M.gguf",
		10_790_416_896,
		"67242c61f055eb40c70fb421eb7dc1bdfde9c535f47c165fdfbf0b81b8b535dd",
	),
	"wan2.2_s2v_14B_fp8_scaled.safetensors": gguf(WAN_S2V, "Wan2.2-S2V-14B-Q5_K_M.gguf", 15_002_023_520, "8392862607ca6df3497c9bb148d64a59bc36d2da83a14af3d3d8696cb679b6df"),
	"qwen_image_fp8_e4m3fn.safetensors": gguf(QWEN_IMAGE, "qwen-image-Q5_K_M.gguf", 14_934_899_232, "350c60082427479cb8b99bbba0f6341c834d5b8719799b3c1e2b3b5594f53205"),
	"umt5_xxl_fp8_e4m3fn_scaled.safetensors": plain(
		COMFY_WAN,
		"text_encoders",
		"split_files/text_encoders/umt5_xxl_fp16.safetensors",
		11_366_399_385,
		"7b8850f1961e1cf8a77cca4c964a358d303f490833c6c087d0cff4b2f99db2af",
	),
	"qwen_2.5_vl_7b_fp8_scaled.safetensors": plain(
		COMFY_QWEN,
		"text_encoders",
		"split_files/text_encoders/qwen_2.5_vl_7b.safetensors",
		16_584_415_576,
		"cfafd739459bc86257397259f612a9aee88e5b98e85b5c0d0d1717e898b3463a",
	),
	"flux-2-klein-4b-fp8.safetensors": plain(
		KLEIN,
		"diffusion_models",
		"flux-2-klein-4b.safetensors",
		7_751_105_712,
		"ec3d4e733a771f61c052fb4856c48b336c55eaf2c65487c2a1faeb9bbda7a343",
	),
};

/** A feature's files for this variant: each fp8 file swapped, the rest as they are. */
export function variantFiles(files: readonly ModelFile[], variant: ModelVariant): ModelFile[] {
	if (variant === "fp8") return [...files];
	const out: ModelFile[] = [];
	for (const file of files) {
		const swapped = GGUF_SWAPS[file.name]?.file ?? file;
		if (!out.some((f) => f.folder === swapped.folder && f.name === swapped.name)) out.push(swapped);
	}
	return out;
}

/** A feature's nodes for this variant: ComfyUI-GGUF's loader when one of its files is GGUF. */
export function variantNodes(nodes: readonly string[], files: readonly ModelFile[], variant: ModelVariant): string[] {
	if (variant === "fp8" || !files.some((file) => GGUF_SWAPS[file.name]?.gguf)) return [...nodes];
	return [...new Set([...nodes, GGUF_UNET_NODE])].sort();
}

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

/** The graph for this variant: fp8 loaders swapped (a copy; fp8 answers the graph itself). */
export function variantGraph<G>(graph: G, variant: ModelVariant): G {
	if (variant === "fp8" || !graph || typeof graph !== "object") return graph;
	const out: Graph = {};
	for (const [id, node] of Object.entries(graph as Graph)) {
		const inputs = node?.inputs ?? {};
		if (node?.class_type === "UNETLoader" && typeof inputs.unet_name === "string" && GGUF_SWAPS[inputs.unet_name]) {
			const swap = GGUF_SWAPS[inputs.unet_name];
			out[id] = swap.gguf
				? { class_type: GGUF_UNET_NODE, inputs: { unet_name: swap.file.name } }
				: { class_type: "UNETLoader", inputs: { ...inputs, unet_name: swap.file.name, weight_dtype: "default" } };
			continue;
		}
		if (node?.class_type === "CLIPLoader" && typeof inputs.clip_name === "string" && GGUF_SWAPS[inputs.clip_name]) {
			out[id] = { class_type: "CLIPLoader", inputs: { ...inputs, clip_name: GGUF_SWAPS[inputs.clip_name].file.name } };
			continue;
		}
		out[id] = node;
	}
	return out as G;
}
