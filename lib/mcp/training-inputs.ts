/**
 * The training guard for MCP tools: which arguments of which tools are media that a clone or a
 * reusable model is built from, and the refusal a tool call gets when one of them is third-party
 * output (lib/media/provenance.ts holds the rule and the inventory).
 *
 * A tool that is not listed costs nothing: no lookup is made.
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { assertTrainable, mediaRefsIn, NotTrainableError } from "@/lib/media/provenance";
import { McpToolError } from "./types";

/** tool → the arguments holding the media it builds a voice or a model from. */
export const TRAINING_INPUT_ARGS: Readonly<Record<string, readonly string[]>> = {
	ai_create_cloned_voice: ["sampleUrls", "referenceAudioUrl"],
	editor_generate_mesh: ["image", "imageUrl"],
	editor_generate_product_mesh: ["image", "imageUrl"],
	// The same job held for the person's tab (lib/object/mesh-route.ts).
	studio_product_mesh: ["image", "imageUrl"],
};

export function isTrainingInputTool(tool: string): boolean {
	return Object.hasOwn(TRAINING_INPUT_ARGS, tool);
}

/** The addresses a listed tool would build from. Empty for any other tool. */
export function trainingInputRefs(tool: string, args: Record<string, unknown> | null | undefined): string[] {
	if (!isTrainingInputTool(tool) || !args) return [];
	return mediaRefsIn(TRAINING_INPUT_ARGS[tool].map((key) => args[key]));
}

/**
 * Throws McpToolError (422) carrying NotTrainableError's sentence when a listed tool was handed
 * an excluded file. Called before the job row is written.
 */
export async function refuseExcludedToolInputs(supabase: SupabaseClient, userId: string, tool: string, args: Record<string, unknown> | null | undefined): Promise<void> {
	const refs = trainingInputRefs(tool, args);
	if (!refs.length) return;
	try {
		await assertTrainable(supabase, userId, refs);
	} catch (e) {
		if (e instanceof NotTrainableError) throw new McpToolError(e.message, e.status);
		throw new McpToolError(e instanceof Error ? e.message : "Could not check where these files came from. Try again.", 503);
	}
}
