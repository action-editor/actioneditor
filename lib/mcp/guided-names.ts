/**
 * lib/mcp/guided-names.ts — The tool surface a `guided` catalog connection sees.
 *
 * Small models (and clients with a tool cap, such as the OpenAI API's 128) get
 * the macro tools in lib/mcp/tools/guided.ts plus the few primitives those
 * macros hand back in `nextStep`. Kept as a bare name list so link-catalog.ts
 * can filter without importing the tool definitions (registry → catalog cycle).
 */
export const GUIDED_MACRO_TOOL_NAMES = [
	"capabilities_find",
	"check_status",
	"narrate",
	"add_captions",
	"talking_scene",
	"publish",
	"video_from_clips",
	"undo",
] as const;

export const GUIDED_PRIMITIVE_TOOL_NAMES = [
	"mcp_job_status",
	"mcp_job_cancel",
	"pipeline_list",
	"pipeline_create",
	"pipeline_get",
	"template_list",
	"template_get",
	"clip_list_ideas",
	// What to call when nothing that can write is on: the app's own model writes it.
	"clip_add_idea",
	"social_accounts_list",
	"content_plan_get",
	"queue_list",
	"queue_qc_render",
	"generate_social_meta",
	"queue_set_social_meta",
	"queue_approve",
	"queue_auto_schedule",
	"queue_post_now",
	"queue_schedule",
	"editor_begin",
	"editor_open",
	"editor_import_pptx",
	"editor_state",
	"editor_add_media",
	"editor_add_text",
	"editor_set_text",
	"editor_set_props",
	"editor_render_preview",
	"editor_save_template",
	"editor_history",
	"generate_run",
	"video_format_resolve",
	"ai_list_voices",
	"ai_preview_voice",
	"media_understand",
	"media_search",
	"media_find_similar",
	"source_upload_url",
	// Step 3 of source_upload_url: without it the uploaded file is in My Files
	// but no library row points at it.
	"source_add_from_url",
	"account_upload_link",
] as const;

export const GUIDED_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
	...GUIDED_MACRO_TOOL_NAMES,
	...GUIDED_PRIMITIVE_TOOL_NAMES,
]);
