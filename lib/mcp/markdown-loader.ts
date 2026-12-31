/**
 * lib/mcp/markdown-loader.ts — Shared loader for MCP instruction docs.
 *
 * Single source of truth: docs/mcp/*.md on disk. Consumed by:
 *   - MCP resources/read (lib/mcp/resources.ts)
 *   - Public /mcp/docs pages (src/routes/mcp/docs)
 */

import { readRepoFile, repoFileExists } from "@/lib/build/repo-files";
import { appOrigin, siteUrl } from "@/lib/site/app-origin";
import { WRITTEN_PROJECT_HOME } from "@/lib/site/project-home";

/** Where this site publishes the docs below: its own address (lib/site/app-origin.ts). */
export function mcpDocsBaseUrl(): string {
	return siteUrl("/mcp/docs");
}

/** Slug → filename under docs/mcp/. */
export const MCP_DOC_SLUGS = [
	"overview",
	"publish-workflow",
	"clip-pipeline",
	"template-authoring",
	"template-components",
	"motion-graphics",
	"ai-content",
	"scene3d",
	"sets",
	"choose-a-voice",
	"link-ingestion",
	"media-understand",
	"media-search",
	"tool-reference",
	"pipeline-presets",
	"chatgpt-setup",
	"livestream",
	"local-ai-inventory",
	"product-lab",
	"where-jobs-run",
	"image-to-template",
] as const;

export type McpDocSlug = (typeof MCP_DOC_SLUGS)[number];

export interface McpDocMeta {
	slug: McpDocSlug;
	filename: string;
	name: string;
	description: string;
	resourceUri: string;
	publicUrl: string;
	/**
	 * Who the page is for. `agent` pages are listed in MCP resources/list and
	 * pointed at from tool descriptions; `public` pages are human setup or
	 * inventory, served at /mcp/docs and still readable by URI for a client
	 * that cached the pointer, but never listed to an agent.
	 */
	audience?: "agent" | "public";
}

export const MCP_DOCS: McpDocMeta[] = [
	{
		slug: "overview",
		filename: "overview.md",
		name: "overview",
		description:
			"Action Editor MCP overview: auth, browser-relay requirements, long-running jobs, and recommended reading order. Read before calling tools on unfamiliar workflows.",
		resourceUri: "action-editor://skills/overview",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/overview`;
		},
	},
	{
		slug: "publish-workflow",
		filename: "publish-workflow.md",
		name: "publish-workflow",
		description:
			"Template → publish workflow: one template group (one video per size) plus that group's Merge Data table (pipeline_set_generate_section) → generate_run → mcp_job_status → queue_qc_render → generate_social_meta → queue_approve → queue_auto_schedule. Only the selected group generates; reframe.targetRatios is ignored. Bind clips with editor_set_project bindMergeField (`key`, not mergeKey); use the same keys on 9:16 and 16:9; setTiming length:source on an open footage slot. Stay a row vs pipeline_fork_row. A clip in review goes out only with the user's yes (userApproved). If After videos is Leave in review, do not queue_auto_schedule unless the user asks. Read before driving saved templates through the review queue.",
		resourceUri: "action-editor://skills/publish-workflow",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/publish-workflow`;
		},
	},
	{
		slug: "clip-pipeline",
		filename: "clip-pipeline.md",
		name: "clip-pipeline",
		description:
			"End-to-end auto-clip workflow: sources → transcribe → clip ideas → assign the selected group's templatesByRatio with a CLIP_SRC slot → generate_videos_from_clips (liked clips × rows × group sizes) → review queue → schedule/post. Pass groupId to choose a group.",
		resourceUri: "action-editor://skills/clip-pipeline",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/clip-pipeline`;
		},
	},
	{
		slug: "template-authoring",
		filename: "template-authoring.md",
		name: "template-authoring",
		description:
			"One-op-at-a-time template authoring with the editor_* tools: begin or open a saved template, add media/text/AI stills/3D, bindMergeField (`key`) and setTiming (source/fill/end) for bulk-generation slots, edit clips and tracks (effects, masks, crop, audio, speed, motion tracking, captions, markers, undo via editor_history), preview, save (overwrite with templateId). One template is one whole video for one ratio — author 9:16 and 16:9 separately with the same merge keys. Read this before any editor_* call — it covers the coordinate system, the footage-on-a-video-track rule, and which ops invalidate clip ids.",
		resourceUri: "action-editor://skills/template-authoring",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/template-authoring`;
		},
	},
	{
		slug: "template-components",
		filename: "template-components.md",
		name: "template-components",
		description:
			"PowerPoint-style template component library: list kinds and motion recipes, pick a scene list, compose one ShotStack master per ratio, or insert onto the open editor timeline. Weak models must pick slugs and recipes — never invent coordinates or keyframes.",
		resourceUri: "action-editor://skills/template-components",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/template-components`;
		},
	},
	{
		slug: "motion-graphics",
		filename: "motion-graphics.md",
		name: "motion-graphics",
		description:
			"Motion graphics: a graphic is a kind plus a few enum knobs (enter, rest, idle, exit, frame, path, emphasis, speed); geometry lives in the recipe. The 30 kinds with slots and default motion, Looks, density, the caption band and ratio rules, user kinds, and checking inserted graphics on one editor_graphics_contact_sheet. Read before editor_set_motion or inserting a graphic kind.",
		resourceUri: "action-editor://skills/motion-graphics",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/motion-graphics`;
		},
	},
	{
		slug: "scene3d",
		filename: "scene3d.md",
		name: "scene3d",
		description:
			"3D scenes and objects: the viewport is a fraction of the canvas but the world is metres with the ground at y = 0, scale multiplies a model's authored size (read boundsMeters back before trusting it), an object's visible span is separate from when it speaks. Prefer editor_add_object3d op:'take' for walks with corners and op:'speech' to lip-sync to existing audio. Transform3D/camera channels animate through editor_set_keyframes. Read before editor_add_scene3d or editor_add_object3d.",
		resourceUri: "action-editor://skills/scene3d",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/scene3d`;
		},
	},
	{
		slug: "sets",
		filename: "sets.md",
		name: "sets",
		description:
			"Photo-mapped cuboid rooms (Sets library): set_list / set_add_room / set_update_room / set_generate_room / set_build_tour / set_enable_tour. Library objects use object_bake_blender / object_edit_mesh (named Blender ops), not a room editor. Never scene_*. Attach with pipeline_attach_sets. Buyer WASD is /set/{id} when tour is on. Read before an empty Set or set_generate_room.",
		resourceUri: "action-editor://skills/sets",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/sets`;
		},
	},
	{
		slug: "ai-content",
		filename: "ai-content.md",
		name: "ai-content",
		description:
			"Talking scenes: cast + stills first; pipeline storyboard vs editor_ai_scene vs primitive editor_animate_scene; Wan ~5s / ~12 words; storyboard forces speechStartSec 0; every speaking hop is Wan S2V; assemble in Chrome; uniqueness at post time; clone 12s record-link / ~10s used / 15s cap.",
		resourceUri: "action-editor://skills/ai-content",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/ai-content`;
		},
	},
	{
		slug: "choose-a-voice",
		filename: "choose-a-voice.md",
		name: "choose-a-voice",
		description:
			"Pick a narration voice: ai_list_voices for Kokoro plus Chatterbox clones (stored exaggeration), ai_preview_voice to audition, account_record_link purpose voice-clone (refuses under 12s), then editor_add_voiceover / editor_add_presenter.",
		resourceUri: "action-editor://skills/choose-a-voice",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/choose-a-voice`;
		},
	},
	{
		slug: "link-ingestion",
		filename: "link-ingestion.md",
		name: "link-ingestion",
		description:
			"Which media links can actually be ingested and which are rejected, and what to do about a rejection. Read this when a URL is refused by source_add_from_url / editor_add_media / campaign_add_video_from_url / source_transcribe, or before handing over a YouTube, Vimeo, Google Drive, or Dropbox link.",
		resourceUri: "action-editor://skills/link-ingestion",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/link-ingestion`;
		},
	},
	{
		slug: "media-understand",
		filename: "media-understand.md",
		name: "media-understand",
		description:
			"Qwen3-VL 8B: media_understand modes (describe / objects / ocr / ask / compare), one source (images / videoUrl / queueItemId), vs queue_qc_render, editor_compare_media, and source_index_vision (persisted COCO/character index). Local/YouTube files → account_upload_link; canvas → render then understand. Needs llm_qwen38_vision (prefetch qwen3vl-8b). Read before media_understand.",
		resourceUri: "action-editor://skills/media-understand",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/media-understand`;
		},
	},
	{
		slug: "media-search",
		filename: "media-search.md",
		name: "media-search",
		description:
			"media_search and media_find_similar: which files a search looks in, the matchers (name, transcript, caption, ocr, object, entity, visual), how moments are fused and scored, the looks-like job, and what to do with a result. Read before media_search.",
		resourceUri: "action-editor://skills/media-search",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/media-search`;
		},
	},
	{
		slug: "tool-reference",
		audience: "public",
		filename: "tool-reference.md",
		name: "tool-reference",
		description:
			"Compact catalog of all MCP tools grouped by domain, with server vs browser runtime notes and which are long-running. Skim this first when you don't know whether a capability exists — the registry is large enough that guessing a tool name is slower than looking.",
		resourceUri: "action-editor://skills/tool-reference",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/tool-reference`;
		},
	},
	{
		slug: "pipeline-presets",
		audience: "public",
		filename: "pipeline-presets.md",
		name: "pipeline-presets",
		description:
			"Removed. Recipes are gone — read publish-workflow for groups, merge-until-bind, and stay-a-row vs fork. After videos Leave in review means do not queue_auto_schedule unless the user asks.",
		resourceUri: "action-editor://skills/pipeline-presets",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/pipeline-presets`;
		},
	},
	{
		slug: "chatgpt-setup",
		audience: "public",
		filename: "chatgpt-setup.md",
		name: "chatgpt-setup",
		description:
			"Connect Action Editor as a ChatGPT developer-mode app: Developer mode, ?key= URL, per-chat enablement, browser tab requirement.",
		resourceUri: "action-editor://skills/chatgpt-setup",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/chatgpt-setup`;
		},
	},
	{
		slug: "livestream",
		filename: "livestream.md",
		name: "livestream",
		description:
			"OBS livestream playlists (all users): sources and template groups, reorder/add/remove, livestream_obs_link for Browser Source. livestream_start mode=live and livestream_speak delivery=live run in the user's desktop browser or on the livestream worker, not on Clore. Read before any livestream_* call.",
		resourceUri: "action-editor://skills/livestream",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/livestream`;
		},
	},
	{
		slug: "local-ai-inventory",
		audience: "public",
		filename: "local-ai-inventory.md",
		name: "local-ai-inventory",
		description:
			"What runs in the signed-in tab (unmetered) versus the Clore GPU fleet. Salad is keep-alive; SALAD_FALLBACK_ENABLED plus gpu-selftest gate the cloud path.",
		resourceUri: "action-editor://skills/local-ai-inventory",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/local-ai-inventory`;
		},
	},
	{
		slug: "product-lab",
		filename: "product-lab.md",
		name: "product-lab",
		description:
			"Product Lab: plan a $7–27 digital product with Qwen 3.8, build PDFs/images/tutorials, zip a listing kit. Read before product_lab_* tools.",
		resourceUri: "action-editor://skills/product-lab",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/product-lab`;
		},
	},
	{
		slug: "where-jobs-run",
		filename: "where-jobs-run.md",
		name: "where-jobs-run",
		description:
			"Where an MCP job runs: the user's browser, then the browser video editor image (light image after that). Vision and layout QC use Clore. Transcription uses Salad, then a full browser-editor or vision Chrome tab. Comfy and upscale use Clore. Read before worker_use, editor_begin, source_transcribe, generate_social_meta, queue_qc_render, or a clone: voice.",
		resourceUri: "action-editor://skills/where-jobs-run",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/where-jobs-run`;
		},
	},
	{
		slug: "image-to-template",
		filename: "image-to-template.md",
		name: "image-to-template",
		description:
			"Turn an uploaded still into a template group: photo, text, or mixed. The 9B names merge slots and does not invent coordinates. Read before classifying an image into a template.",
		resourceUri: "action-editor://skills/image-to-template",
		get publicUrl() {
			return `${mcpDocsBaseUrl()}/image-to-template`;
		},
	},
];

const DOCS_DIR = "docs/mcp";

const BY_SLUG = new Map(MCP_DOCS.map((d) => [d.slug, d]));
const BY_URI = new Map(MCP_DOCS.map((d) => [d.resourceUri, d]));

/**
 * Docs that were renamed. Agents and saved prompts still ask for the old
 * slugs, so a read or a docs link resolves them; only the new slug is listed.
 */
const RENAMED_MCP_DOC_SLUGS: Readonly<Record<string, McpDocSlug>> = {
	"ad-templates": "image-to-template",
};

/** The current slug for a renamed doc, or undefined when `slug` was never renamed. */
export function renamedMcpDocSlug(slug: string): McpDocSlug | undefined {
	return Object.hasOwn(RENAMED_MCP_DOC_SLUGS, slug) ? RENAMED_MCP_DOC_SLUGS[slug] : undefined;
}

export function getMcpDoc(slug: string): McpDocMeta | undefined {
	return BY_SLUG.get((renamedMcpDocSlug(slug) ?? slug) as McpDocSlug);
}

/**
 * The scheme was `extensible-content://` until the rename to Action Editor.
 * Agents connected before it, and prompts people saved, still ask for the old
 * URIs, so a read accepts both. Only the new scheme is listed or written.
 */
const LEGACY_SKILL_PREFIX = "extensible-content://skills/";
const SKILL_PREFIX = "action-editor://skills/";

export function canonicalSkillUri(uri: string): string {
	const current = uri.startsWith(LEGACY_SKILL_PREFIX)
		? SKILL_PREFIX + uri.slice(LEGACY_SKILL_PREFIX.length)
		: uri;
	if (!current.startsWith(SKILL_PREFIX)) return current;
	const slug = current.slice(SKILL_PREFIX.length);
	const renamed = renamedMcpDocSlug(slug);
	return renamed ? SKILL_PREFIX + renamed : current;
}

export function getMcpDocByUri(uri: string): McpDocMeta | undefined {
	return BY_URI.get(canonicalSkillUri(uri));
}

/** A page of the guide. Its file names the project's own site; whoever reads it gets the address of the site they read it on. */
export function readMcpDocMarkdown(slug: McpDocSlug): string {
	const doc = BY_SLUG.get(slug);
	if (!doc) throw new Error(`Unknown doc slug: ${slug}`);
	const path = `${DOCS_DIR}/${doc.filename}`;
	if (!repoFileExists(path)) throw new Error(`Doc file missing: ${path}`);
	const origin = appOrigin() ?? WRITTEN_PROJECT_HOME;
	return readRepoFile(path).replaceAll(WRITTEN_PROJECT_HOME, () => origin);
}

export function readMcpDocMarkdownByUri(uri: string): string {
	const doc = BY_URI.get(canonicalSkillUri(uri));
	if (!doc) throw new Error(`Unknown resource URI: ${uri}`);
	return readMcpDocMarkdown(doc.slug);
}

/** Docs an agent should see in resources/list (human setup pages are left out). */
export function agentMcpDocs(): McpDocMeta[] {
	return MCP_DOCS.filter((d) => d.audience !== "public");
}

/** A heading's anchor the way a `#fragment` names it: lower-case, dashes. */
export function slugifyHeading(text: string): string {
	return text
		.toLowerCase()
		.replace(/`/g, "")
		.replace(/[^a-z0-9\s-]/g, "")
		.trim()
		.replace(/\s+/g, "-");
}

/**
 * One section of a skill: the heading whose anchor matches `fragment` and
 * everything up to the next heading of the same or a higher level. A model
 * that needs the captions rule fetches 2KB, not the 29KB file. An exact
 * anchor wins over a prefix (`publish` finds `publish-workflow-…`, whole words
 * only); a fragment found only in the middle of an anchor is no match. Returns
 * null when no heading matches, so the caller can list the sections instead.
 */
export function extractMarkdownSection(markdown: string, fragment: string): string | null {
	const wanted = slugifyHeading(fragment);
	if (!wanted) return null;
	const lines = markdown.split("\n");
	const headings: { line: number; level: number; anchor: string }[] = [];
	for (let i = 0; i < lines.length; i++) {
		const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[i]);
		if (m) headings.push({ line: i, level: m[1].length, anchor: slugifyHeading(m[2]) });
	}
	let hit = headings.findIndex((h) => h.anchor === wanted);
	if (hit === -1) hit = headings.findIndex((h) => h.anchor.startsWith(`${wanted}-`));
	if (hit === -1) return null;
	const { line: start, level } = headings[hit];
	const end = headings.slice(hit + 1).find((h) => h.level <= level);
	return lines
		.slice(start, end ? end.line : lines.length)
		.join("\n")
		.trim();
}

/** The `## headings` of a doc, as anchors a client can pass after `#`. */
export function listMarkdownSections(markdown: string): string[] {
	const out: string[] = [];
	for (const line of markdown.split("\n")) {
		const m = /^(#{2,3})\s+(.+?)\s*#*\s*$/.exec(line);
		if (m) out.push(slugifyHeading(m[2]));
	}
	return out;
}

/** True for public instruction resources (no API key required to read). */
export function isPublicSkillUri(uri: string): boolean {
	return canonicalSkillUri(uri).startsWith(SKILL_PREFIX);
}
