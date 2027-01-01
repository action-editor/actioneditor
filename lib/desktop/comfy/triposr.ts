/**
 * Product 3D on a person's own computer (the desktop ComfyUI plan, D16):
 * TripoSR (MIT, stabilityai/TripoSR weights, VAST-AI-Research/TripoSR code)
 * through our pack's TripoSRProductMesh node
 * (workers/ai-image-video/comfy/custom_nodes/openreel_locked/triposr_v1.py).
 * Plain PyTorch, so Mac, AMD, NVIDIA and CPU; the boxes keep TRELLIS v1.
 *
 * Pure: no Node, no Electron.
 */
import type { ModelFile } from "./features";

export const TRIPOSR_WORKFLOW = "triposr_product";

/** The node our pack adds; LoadImage is ComfyUI's own. */
export const TRIPOSR_NODE = "TripoSRProductMesh";
export const TRIPOSR_NODES = ["LoadImage", TRIPOSR_NODE] as const;

/** TripoSR's weights, DINO encoder included (its config is built into triposr_v1.py). */
export const TRIPOSR_MODEL: ModelFile = {
	folder: "triposr",
	name: "model.ckpt",
	minBytes: 1_677_246_742,
	sha256: "429e2c6b22a0923967459de24d67f05962b235f79cde6b032aa7ed2ffcd970ee",
	url: "https://huggingface.co/stabilityai/TripoSR/resolve/5b521936b01fbe1890f6f9baed0254ab6351c04a/model.ckpt",
};

/** The vendored source (desktop/vendor/triposr): this commit, unmodified. */
export const TRIPOSR_SOURCE_COMMIT = "107cefdc244c39106fa830359024f6a2f1c78871";

export function triposrProductGraph(image: string, watertight: boolean): Record<string, { class_type: string; inputs: Record<string, unknown> }> {
	return {
		"1": { class_type: "LoadImage", inputs: { image } },
		"2": { class_type: TRIPOSR_NODE, inputs: { image: ["1", 0], watertight, character: false } },
	};
}

/** The GLB the node saved, from ComfyUI's history entry (nodes.py _output_ui). */
export function savedGlb(history: unknown, nodeId = "2"): { filename: string; subfolder: string; type: string } | null {
	const outputs = (history as { outputs?: Record<string, { glb?: { filename?: string; subfolder?: string; type?: string }[] }> })?.outputs;
	const glb = outputs?.[nodeId]?.glb?.[0];
	if (!glb?.filename || !glb.filename.toLowerCase().endsWith(".glb")) return null;
	return { filename: glb.filename, subfolder: glb.subfolder ?? "", type: glb.type ?? "output" };
}

/**
 * The klein redraw for a product photo with a busy background: the mesh node keys
 * the product off a plain backdrop (trellis_v1.backdrop_mask; U²-Net removed, D18).
 * The boxes' own words (comfy-jobs.mjs PLAIN_BACKDROP_PROMPT); a test keeps them equal.
 */
export const PLAIN_BACKDROP_PROMPT =
	"The same product, unchanged in shape, colour, label and size, centred on a seamless plain light grey studio backdrop, evenly lit, the whole product in view with clear space around it.";

/** The redraw for a product too near its backdrop's colour, white on white (comfy-jobs.mjs BLACK_BACKDROP_PROMPT). */
export const BLACK_BACKDROP_PROMPT =
	"Replace the whole background, floor and shadow included, with one flat, solid, even black colour, edge to edge, like a cut-out pasted on black paper. The product stays exactly as it is: same place, same size, same shape, same label, same colours, its white parts pure white.";

/** Whether the node refused the still because its cutout would lose much of the product (trellis_v1.PaleProduct). */
export function isPaleProduct(err: unknown): boolean {
	return /PaleProduct/.test(err instanceof Error ? err.message : String(err ?? ""));
}

/** Whether a mesh run failed because the still has no plain backdrop to key (trellis_v1.NoPlainBackdrop). */
export function needsPlainBackdrop(err: unknown): boolean {
	const text = err instanceof Error ? err.message : String(err ?? "");
	return /NoPlainBackdrop|not one plain colour|the key kept/i.test(text);
}
