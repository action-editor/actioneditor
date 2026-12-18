/**
 * Local AI, My GPU and Hugging Face picture runs never pass through our server,
 * so the tab saves their prompt to the account's history (Generate Image →
 * Prompts). Called as the run starts, as the server does for its own: a failed
 * run keeps its prompt too. Never throws: a failed save must not stop a picture.
 */

import { type ImageShape, parseGenerateShape, shapeFromDimensions } from "@/lib/image/gen";
import { getEditorHost } from "@/packages/editor-host";

/**
 * The saved row's id (true when the server did not say one), or false when it was not saved. A guest
 * has no history on the server. `seed`: the one typed; a seed the machine draws itself is added at
 * the end with recordMachinePromptSeed.
 */
export async function recordMachinePrompt(input: {
	prompt: string;
	style?: string;
	shape: ImageShape;
	count?: number;
	seed?: number;
}): Promise<string | boolean> {
	if (!getEditorHost().libraries.account) return false;
	try {
		const res = await fetch("/api/ai-content/generate-image", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				historyOnly: true,
				prompt: input.prompt,
				style: input.style?.trim() || undefined,
				shape: input.shape,
				count: input.count ?? 1,
				...(input.seed ? { seed: input.seed } : {}),
			}),
		});
		if (!res.ok) throw new Error(`the server answered ${res.status}`);
		const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
		return typeof body?.id === "string" && body.id ? body.id : true;
	} catch (e) {
		console.warn("[generate-image] prompt history not saved:", e);
		return false;
	}
}

/** The seed a run drew with, on the prompt row recordMachinePrompt saved. Never throws. */
export async function recordMachinePromptSeed(historyId: string | boolean, seed: number | null | undefined): Promise<boolean> {
	if (typeof historyId !== "string" || !seed) return false;
	try {
		const res = await fetch("/api/ai-content/generate-image", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ historyOnly: true, historyId, seed }),
		});
		return res.ok;
	} catch (e) {
		console.warn("[generate-image] prompt seed not saved:", e);
		return false;
	}
}

/**
 * A clip made on the person's own compute, for the video window's Prompts list
 * (lib/video/prompt-history.ts): cloud clips are read from their jobs, these from what the tab says.
 * Never throws.
 */
export async function recordMachineVideoPrompt(input: {
	prompt: string;
	kind: "scene" | "i2v" | "t2v" | "talking";
	seed?: number | null;
	ratio?: string;
	durationSec?: number;
	outputUrl?: string | null;
	ranOn: "huggingface" | "machine" | "local";
}): Promise<boolean> {
	if (!getEditorHost().libraries.account || !input.prompt.trim()) return false;
	try {
		const res = await fetch("/api/ai-content/video-prompts", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(input),
		});
		if (!res.ok) throw new Error(`the server answered ${res.status}`);
		return true;
	} catch (e) {
		console.warn("[generate-video] prompt not saved:", e);
		return false;
	}
}

/**
 * A picture tool the AI chat runs in this tab (lib/ai-director/run-mcp-tool.ts).
 * Only for those: a call that came as a job has its mcp_jobs row, which the
 * history already lists.
 */
export async function recordMachineToolPrompt(tool: string, args: Record<string, unknown>): Promise<boolean> {
	if (tool !== "editor_generate_image" && tool !== "editor_compose_image") return false;
	const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
	if (!prompt) return false;
	const shape = args.shape ? parseGenerateShape(args.shape) : shapeFromDimensions(args.width, args.height);
	const saved = await recordMachinePrompt({
		prompt,
		style: typeof args.style === "string" ? args.style : "",
		shape,
		count: tool === "editor_generate_image" ? Number(args.count) || 1 : 1,
		// The server keeps only a seed in range; a seed the machine draws itself is not known here.
		seed: Number(args.seed) > 0 ? Math.floor(Number(args.seed)) : undefined,
	});
	return saved !== false;
}
