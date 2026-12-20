/**
 * Tools a guest has that need the internet, which the Claude artifact cannot
 * reach: reading feeds and websites, building on the person's Hugging Face,
 * downloading a model, generating a picture. Left out of its Director's list
 * and refused if named; editing the timeline, captions, voices, exports and
 * the person's own files all stay. Its own file so the Director's allow-list
 * (agent-loop.ts) reads it without loading guest-tools.ts.
 */

import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";

export const ARTIFACT_UNAVAILABLE_TOOLS: ReadonlySet<string> = new Set([
	"source_add_rss_feed",
	"source_list_rss_feeds",
	"source_get_rss_item",
	"source_add_website",
	"source_list_websites",
	"source_get_website_page",
	"set_generate_room",
	"object_bake_blender",
	"object_edit_mesh",
	"ai_load_model",
	"editor_generate_image",
	"editor_ai_scene",
]);

/** A tool the Claude artifact leaves out (a guest's local tool or a browser tool). */
export function artifactLeavesOut(name: string): boolean {
	return isClaudeArtifact() && ARTIFACT_UNAVAILABLE_TOOLS.has(name);
}

/**
 * Tools a guest's tab runs with no network that the small-model allow-list
 * (agent-loop.ts GUEST_TOOL_ALLOW_LIST) leaves out to keep its pick short.
 * Claude answers the artifact's Director and reads a longer list well, so
 * there they are offered too: what the website's open tool loop reaches.
 */
export const ARTIFACT_EXTRA_TOOLS: readonly string[] = [
	"editor_animate_text",
	"editor_set_effects",
	"editor_set_keyframes",
	"editor_set_look",
	"editor_set_mask",
	"editor_set_motion_path",
	"editor_set_project",
	"editor_set_props",
	"editor_get_clip",
	"editor_add_shape",
	"editor_add_track",
	"editor_edit_track",
	"editor_add_marker",
	"editor_add_lottie",
	"editor_add_particle",
	"editor_add_scene3d",
	"editor_add_object3d",
	"editor_history",
	"editor_render_gif",
	"editor_render_preview",
	"editor_export_audio",
	"editor_captions_io",
	"editor_save_template",
	"ai_list_voices",
];

/** Steps the artifact's Director may take for one message: one tool each. */
export const ARTIFACT_MAX_STEPS = 8;
