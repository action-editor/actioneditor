/**
 * Tools a guest has that need the internet, which the Claude artifact cannot
 * reach: reading feeds and websites, building on the person's Hugging Face,
 * downloading a model, generating a picture or a scene. Left out of its Director's list
 * and refused if named; editing the timeline, captions, voices, exports and
 * the person's own files all stay. Its own file so the Director's allow-list
 * (agent-loop.ts) reads it without loading guest-tools.ts.
 */

import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { getEditorHost } from "@/packages/editor-host";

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
	// The person's own Hugging Face or GPU machine (guest-tools.ts GUEST_OWN_COMPUTE_TOOLS).
	"editor_compose_image",
	"editor_animate_scene",
]);

/** A tool the Claude artifact leaves out (a guest's local tool or a browser tool). */
export function artifactLeavesOut(name: string): boolean {
	return isClaudeArtifact() && ARTIFACT_UNAVAILABLE_TOOLS.has(name);
}

/**
 * The Director that works in the tab: the Claude artifact's, and a website
 * guest's (nobody signed in). It reads the timeline, the files on This
 * computer, a longer tool list, and takes several steps for one message.
 * An account's Director has the box's open tool loop instead.
 */
export function tabDirector(): boolean {
	return isClaudeArtifact() || !getEditorHost().director.accountTools;
}

/**
 * Tools a guest's tab runs with no network that the small-model allow-list
 * (agent-loop.ts GUEST_TOOL_ALLOW_LIST) leaves out to keep its pick short.
 * Offered to the tab Director (`tabDirector`) with a line on what each does:
 * what the website's open tool loop reaches.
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
	"ai_create_cloned_voice",
];

/** Steps the tab Director may take for one message: one tool each. */
export const ARTIFACT_MAX_STEPS = 8;
/** The same for a model running in this browser, slower and more likely to wander after a few steps. */
export const BROWSER_MODEL_MAX_STEPS = 3;
