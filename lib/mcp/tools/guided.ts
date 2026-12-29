/**
 * lib/mcp/tools/guided.ts — Macro tools: one call per user intent.
 *
 * Each macro composes primitives through `ctx.invoke`, which runs them with
 * the same validation, catalog check and browser relay a client call gets.
 * They exist for two callers: a small model that will not read a skill or
 * hold a seven-step chain, and a client that caps the tool count (the OpenAI
 * API refuses more than 128). The `guided` catalog (lib/mcp/guided-names.ts)
 * is these plus ~30 primitives; the full catalog carries them too, so a large
 * model can take the short path when it wants to.
 *
 * Every result that is still running carries nextStep → check_status, and the
 * finished result carries the primitive's own nextStep, so the chain never
 * depends on the model remembering what comes next.
 */

import { hasCaption } from "@/lib/posting/copy";
import { GONE_OUT_MESSAGE } from "@/lib/posting/receipts";
import { ApprovalNeededError, USER_APPROVED } from "../approval";
import { getPreset, PRESET_IDS } from "../presets";
import type { McpNextStep } from "../workflow";
import {
	type McpToolContext,
	McpToolError,
	optBool,
	optNumber,
	optString,
	reqString,
	type ToolDef,
} from "../types";

type Args = Record<string, unknown>;
type Result = Record<string, unknown>;

const SKILL = (slug: string) => `action-editor://skills/${slug}`;

/** The skill that explains a tool family, for capabilities_find. */
const SKILL_BY_PREFIX: Array<[RegExp, string]> = [
	[/^editor_(add_scene3d|add_object3d|generate_mesh|generate_product_mesh)/, SKILL("scene3d")],
	[/^editor_(set_motion|graphics_plan|apply_graphics|add_particle|add_lottie|add_svg)/, SKILL("motion-graphics")],
	[/^editor_(ai_scene|animate_scene|compose_image|generate_image|generate_portrait|animate_image|photo)/, SKILL("ai-content")],
	[/^editor_(add_voiceover|add_presenter)|^ai_(list_voices|preview_voice|create_cloned_voice)/, SKILL("choose-a-voice")],
	[/^editor_/, SKILL("template-authoring")],
	[/^template_component_/, SKILL("template-components")],
	[/^ai_account/, SKILL("where-jobs-run")],
	[/^tool_server/, SKILL("where-jobs-run")],
	[/^(clip_|generate_videos_from_clips)/, SKILL("clip-pipeline")],
	[/^(pipeline_|generate_run|queue_|generate_social_meta|template_render)/, SKILL("publish-workflow")],
	[/^media_(search|find_similar)/, SKILL("media-search")],
	[/^media_understand|^source_(index_vision|search_vision)/, SKILL("media-understand")],
	[/^set_/, SKILL("sets")],
	[/^product_lab_/, SKILL("product-lab")],
	[/^livestream_/, SKILL("livestream")],
	[/^worker_/, SKILL("where-jobs-run")],
];

/** Intent → chain recipes, matched before the per-tool index. */
const RECIPES: Array<{
	keywords: string[];
	label: string;
	chain: string[];
	skill?: string;
	/** The chain names a tool the guided catalog does not carry. */
	fullOnly?: boolean;
	/** The guided stand-in for a fullOnly recipe the full catalog shows instead. */
	guidedOnly?: boolean;
}> = [
	{
		// An agent holding a file's bytes was sent to account_upload_link (a page a
		// person opens in a browser) because that tool outranks source_upload_url
		// on the word "upload", and then drove the file input by hand.
		keywords: [
			"upload",
			"local file",
			"from my computer",
			"from disk",
			"file i have",
			"file on my",
			"presigned",
			"put the bytes",
		],
		label:
			"Upload a file you hold the bytes of: send it to the address, then register it (a file only the user has: account_upload_link instead)",
		chain: [
			"source_upload_url",
			"send the bytes to uploadUrl",
			"source_add_from_url",
			"editor_add_media",
		],
	},
	{
		keywords: ["fade", "fade in", "fade out", "crossfade", "cross fade", "dissolve"],
		label: "Fade a clip in or out, or crossfade into the next one",
		chain: ["editor_set_transition"],
		skill: SKILL("template-authoring"),
		fullOnly: true,
	},
	{
		keywords: ["narrate", "narration", "voiceover", "voice over", "read the script", "speak"],
		label: "Add a narration voiceover with synced captions",
		chain: ["editor_begin or editor_open", "narrate"],
		skill: SKILL("choose-a-voice"),
	},
	{
		keywords: ["powerpoint", "pptx", "deck", "slides", "slide deck", "presentation", "keynote"],
		label: "Turn a PowerPoint deck into a video, every item its own clip, then animate it",
		chain: ["editor_import_pptx", "editor_open", "editor_state"],
		skill: `${SKILL("template-authoring")}#powerpoint`,
	},
	{
		keywords: ["caption", "captions", "subtitle", "subtitles", "karaoke"],
		label: "Add captions from a clip's audio or from text",
		chain: ["editor_open", "add_captions"],
	},
	{
		keywords: ["talking", "talk", "lip sync", "lipsync", "avatar", "presenter", "character says"],
		label: "Make a still talk (Wan 2.2 S2V on a GPU box)",
		chain: ["talking_scene", "check_status", "editor_add_media"],
		skill: SKILL("ai-content"),
	},
	{
		keywords: ["content plan", "content ideas", "what should i post", "video ideas", "ideas for videos", "competitors", "who to follow"],
		label: "See the person's own content plan: ideas for videos with their votes, what works in their market, what to fix and who to watch",
		chain: ["content_plan_get"],
	},
	{
		keywords: ["publish", "post", "schedule", "approve", "social", "tiktok", "instagram", "youtube"],
		label: "QC, write social copy, approve and schedule a rendered video",
		chain: ["queue_list", "publish"],
		skill: SKILL("publish-workflow"),
	},
	{
		keywords: ["clip", "clips", "long video", "highlights", "cut up", "shorts from"],
		label: "Cut a long video into clips and render them",
		chain: ["video_from_clips", "check_status", "publish"],
		skill: SKILL("clip-pipeline"),
	},
	{
		// Only when the person names the account: nothing else sends work to it.
		keywords: ["heygen", "higgsfield", "ai account", "own key", "my own account", "their own account"],
		label:
			"Use the person's own HeyGen or Higgsfield account: see what it holds, import a file, or generate there on their key and balance",
		chain: ["ai_account", "ai_account_generate", "mcp_job_status"],
		skill: SKILL("where-jobs-run"),
		fullOnly: true,
	},
	{
		// The person's own remote MCP servers, reached through us. Only when they name the server.
		keywords: ["tool server", "mcp server", "their mcp", "my mcp", "connected server", "higgsfield mcp", "heygen mcp"],
		label: "Use a tool server the person connected (their own remote MCP server): list its tools, call one, save what it made",
		chain: ["tool_server", "tool_server_call"],
		skill: SKILL("where-jobs-run"),
		fullOnly: true,
	},
	{
		keywords: ["undo", "revert", "go back", "mistake"],
		label: "Undo the last editor change",
		chain: ["undo"],
	},
	{
		// Asked for a file, not for videos in the review queue: generate_run
		// renders every Merge Data row there, which nobody asked for.
		keywords: ["render", "export", "download", "mp4", "video file"],
		label: "Render the open project to one video file (not the review queue)",
		chain: ["editor_export_video", "check_status"],
		skill: SKILL("template-authoring"),
		fullOnly: true,
	},
	{
		// The guided catalog has no editor_export_video; generate_run is its one
		// way to a file, and it posts nothing without queue_approve.
		keywords: ["render", "export", "download", "mp4", "video file"],
		label: "Render the open template to a video: save, then generate_run (the file lands in the review queue; nothing posts)",
		chain: ["editor_save_template", "generate_run", "check_status"],
		skill: SKILL("publish-workflow"),
		guidedOnly: true,
	},
	{
		keywords: ["new video", "start", "blank", "canvas", "template", "create"],
		label: "Start a new template on the right canvas",
		chain: ["pipeline_list", "editor_begin", "editor_add_media", "editor_add_text", "editor_save_template"],
		skill: SKILL("template-authoring"),
	},
	{
		keywords: ["what is in", "describe", "look at", "see", "understand", "what does the video show"],
		label: "Ask what a video or image shows",
		chain: ["media_understand"],
		skill: SKILL("media-understand"),
	},
	{
		keywords: [
			"find the shot with",
			"find the shot",
			"find the moment",
			"find the clip where",
			"where does she say",
			"where does he say",
			"where do they say",
			"which video shows",
			"which clip has",
			"search my videos",
			"search my media",
			"similar shots",
			"more like this",
		],
		label: "Find files and the moments in them by what is said, seen or written",
		chain: ["media_search", "media_find_similar"],
		skill: SKILL("media-search"),
	},
];

/** Whether capabilities_find offers this recipe to a connection on `catalog`. */
export function recipeInCatalog(r: (typeof RECIPES)[number], catalog: string): boolean {
	if (r.fullOnly && catalog !== "full") return false;
	return !(r.guidedOnly && catalog === "full");
}

export { RECIPES as CAPABILITY_RECIPES };

const STOP = new Set(["the", "a", "an", "to", "of", "and", "or", "for", "my", "this", "that", "in", "on", "it", "with", "video", "videos", "please", "can", "you", "i", "want", "me"]);

function tokens(s: string): string[] {
	return s
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((t) => t.length > 1 && !STOP.has(t));
}

function firstSentence(s: string, max = 160): string {
	const cut = s.replace(/\s+/g, " ").trim();
	const end = cut.search(/[.!?](\s|$)/);
	const one = end > 0 ? cut.slice(0, end + 1) : cut;
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function skillFor(name: string): string | undefined {
	for (const [re, uri] of SKILL_BY_PREFIX) if (re.test(name)) return uri;
	return undefined;
}

function requireInvoke(ctx: McpToolContext) {
	if (!ctx.invoke)
		throw new McpToolError(
			"This macro tool composes other tools and is only available over the MCP route.",
			500,
		);
	return ctx.invoke;
}

function isRunning(r: unknown): r is { status: "running"; jobId: string } {
	return (
		!!r &&
		typeof r === "object" &&
		(r as Result).status === "running" &&
		typeof (r as Result).jobId === "string"
	);
}

function checkStatusStep(jobId: string, then?: string): McpNextStep {
	return {
		workflow: "guided",
		step: 1,
		label: "Wait for the job, then follow result.nextStep",
		tool: "check_status",
		args: { jobId },
		remaining: then,
	};
}

/** Hand a running primitive back with a guided nextStep; pass finished results through. */
function pass(result: unknown, then?: string): Result {
	if (isRunning(result)) {
		return { ...(result as Result), nextStep: checkStatusStep(result.jobId, then) };
	}
	return (result && typeof result === "object" ? result : { value: result }) as Result;
}

function withSession(args: Args, session?: string): Args {
	return session ? { ...args, sessionId: session } : args;
}

const SESSION_PROP = {
	sessionId: {
		type: "string",
		description:
			"From editor_begin / editor_open. Only needed when more than one template is open.",
	},
};

/** Wait on a job inside a macro, within the serverless budget. */
async function waitForJob(
	invoke: NonNullable<McpToolContext["invoke"]>,
	jobId: string,
	budgetMs: number,
): Promise<{ done: boolean; row: Result }> {
	const deadline = Date.now() + budgetMs;
	let row: Result = {};
	while (Date.now() < deadline) {
		const waitMs = Math.min(55_000, Math.max(1_000, deadline - Date.now()));
		row = (await invoke("mcp_job_status", { jobId, waitMs })) as Result;
		if (row.done === true || row.status === "error") return { done: true, row };
	}
	return { done: false, row };
}

export const guidedTools: ToolDef[] = [
	{
		name: "capabilities_find",
		description:
			"Which tool does this? Pass a few words of what the user wants (\"add narration\", \"make the photo talk\", \"post to TikTok\") and get the matching recipes and tools with the arguments they take. Use it instead of guessing a tool name or reading the whole catalog.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				query: { type: "string", description: "What the user wants, in a few words." },
				limit: { type: "number", description: "Max tools to return (default 6).", default: 6 },
			},
			required: ["query"],
		},
		async handler(args, ctx) {
			const query = reqString(args, "query");
			const limit = Math.max(1, Math.min(20, optNumber(args, "limit") ?? 6));
			const q = tokens(query);
			const qText = query.toLowerCase();
			const { listToolDescriptors } = await import("../registry");
			const { isSupportAdminUser } = await import("@/lib/livestream/admin");
			const catalog = ctx.catalog ?? "full";
			// The tools tools/list shows this account: support@'s fleet and
			// livestream tools are not offered to anyone else.
			const admin = await isSupportAdminUser(ctx.supabase, ctx.userId).catch(() => false);
			const listed = new Set(
				listToolDescriptors({ includeLivestream: admin, catalog }).map((t) => t.name),
			);
			const { ALL_TOOLS } = await import("../registry");

			const recipes = RECIPES.map((r) => ({
				r,
				score: r.keywords.reduce(
					(n, k) => n + (qText.includes(k) ? (k.includes(" ") ? 3 : 2) : 0),
					0,
				),
			}))
				.filter((x) => x.score > 0 && recipeInCatalog(x.r, catalog))
				.sort((a, b) => b.score - a.score)
				.slice(0, 3)
				.map(({ r }) => ({
					label: r.label,
					chain: r.chain,
					...(r.skill ? { skill: r.skill } : {}),
				}));

			const scored = ALL_TOOLS.filter((t) => listed.has(t.name)).map((t) => {
				const nameTokens = t.name.split("_");
				const head = firstSentence(t.description, 400).toLowerCase();
				const props = Object.keys(t.inputSchema.properties ?? {});
				let score = 0;
				for (const w of q) {
					if (nameTokens.includes(w)) score += 4;
					else if (t.name.includes(w)) score += 2;
					if (head.includes(w)) score += 1;
					if (props.some((p) => p.toLowerCase() === w)) score += 1;
				}
				return { t, score };
			});
			scored.sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name));
			const tools = scored
				.filter((x) => x.score > 0)
				.slice(0, limit)
				.map(({ t }) => {
					const props = (t.inputSchema.properties ?? {}) as Record<string, { description?: string; enum?: unknown[] }>;
					const required = t.inputSchema.required ?? [];
					const args = Object.fromEntries(
						Object.entries(props)
							.filter(([k]) => k !== "sessionId")
							.slice(0, 8)
							.map(([k, v]) => [
								`${k}${required.includes(k) ? "*" : ""}`,
								v.enum ? v.enum.map(String).join("|") : firstSentence(v.description ?? "", 80),
							]),
					);
					const skill = skillFor(t.name);
					return {
						name: t.name,
						does: firstSentence(t.description),
						args,
						...(t.longRunning ? { longRunning: true } : {}),
						...(skill ? { skill } : {}),
					};
				});
			const top = recipes[0]?.chain[0] ?? tools[0]?.name;
			return {
				query,
				recipes,
				tools,
				...(top
					? {
							nextStep: {
								workflow: "guided",
								step: 1,
								label: `Most likely: ${top}`,
								tool: top.split(" ")[0],
								args: {},
								remaining: recipes[0]?.chain.join(" → "),
							} satisfies McpNextStep,
						}
					: {}),
			};
		},
	},
	{
		name: "check_status",
		description:
			"Wait for a running job and return its result. Blocks up to 55 s per call; when still running, call it again with the same jobId. When done, follow result.nextStep.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				jobId: { type: "string", description: "From a result with status 'running'." },
				waitMs: { type: "number", description: "How long to wait this call, ms (default 55000).", default: 55_000 },
			},
			required: ["jobId"],
		},
		async handler(args, ctx) {
			const invoke = requireInvoke(ctx);
			const jobId = reqString(args, "jobId");
			const waitMs = Math.min(55_000, Math.max(0, optNumber(args, "waitMs") ?? 55_000));
			const row = (await invoke("mcp_job_status", { jobId, waitMs })) as Result;
			if (row.done !== true && row.status !== "error") {
				return { ...row, nextStep: checkStatusStep(jobId) };
			}
			return row;
		},
	},
	{
		name: "narrate",
		description:
			"Add a narration voiceover with synced karaoke captions to the open template. One call: text in, voice + captions on the timeline. Needs an open editor (editor_begin / editor_open).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				script: { type: "string", description: "What the narrator says." },
				voiceId: { type: "string", description: "From ai_list_voices. Default af_heart.", default: "af_heart" },
				preset: { type: "string", enum: [...PRESET_IDS], description: "Caption placement and size. Default shorts.", default: "shorts" },
				captions: { type: "boolean", description: "Add karaoke captions (default true).", default: true },
				start: { type: "number", description: "Timeline start in seconds (default 0).", default: 0 },
				speed: { type: "number", description: "Speech rate 0.5–2 (default 1).", default: 1 },
				...SESSION_PROP,
			},
			required: ["script"],
		},
		async handler(args, ctx) {
			const invoke = requireInvoke(ctx);
			const preset = getPreset(optString(args, "preset"));
			const result = await invoke(
				"editor_add_voiceover",
				withSession(
					{
						script: reqString(args, "script"),
						voiceId: optString(args, "voiceId") ?? "af_heart",
						captions: args.captions !== false,
						start: optNumber(args, "start") ?? 0,
						speed: optNumber(args, "speed") ?? 1,
						position: preset.captions.position,
						wordsPerLine: preset.captions.wordsPerLine,
						animationStyle: preset.captions.animationStyle,
					},
					optString(args, "sessionId"),
				),
			);
			return pass(result, "editor_render_preview → editor_save_template");
		},
	},
	{
		name: "add_captions",
		description:
			"Add captions to the open template: from a clip's audio (pass clipId; transcribed with Whisper) or from plain text (pass text). Needs an open editor.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				clipId: { type: "string", description: "An audio or video clip id to transcribe (from editor_state)." },
				text: { type: "string", description: "Caption text when there is no audio to transcribe." },
				start: { type: "number", description: "With text: start in seconds (default 0).", default: 0 },
				duration: { type: "number", description: "With text: seconds on screen (default 5).", default: 5 },
				language: { type: "string", description: "ISO 639-1 code; default the spoken language." },
				preset: { type: "string", enum: [...PRESET_IDS], description: "Caption placement and size. Default shorts.", default: "shorts" },
				...SESSION_PROP,
			},
		},
		async handler(args, ctx) {
			const invoke = requireInvoke(ctx);
			const session = optString(args, "sessionId");
			const preset = getPreset(optString(args, "preset"));
			const clipId = optString(args, "clipId");
			const text = optString(args, "text");
			if (!clipId && !text)
				throw new McpToolError("Pass clipId (transcribe a clip) or text (caption text).");
			if (clipId) {
				const result = await invoke(
					"editor_captions_from_audio",
					withSession({ clipId, ...(optString(args, "language") ? { language: optString(args, "language") } : {}) }, session),
				);
				return pass(result, "editor_render_preview");
			}
			const result = await invoke(
				"editor_add_captions",
				withSession(
					{
						text,
						start: optNumber(args, "start") ?? 0,
						duration: optNumber(args, "duration") ?? 5,
						position: preset.captions.position,
						wordsPerLine: preset.captions.wordsPerLine,
						animationStyle: preset.captions.animationStyle,
						...(optString(args, "language") ? { language: optString(args, "language") } : {}),
					},
					session,
				),
			);
			return pass(result, "editor_render_preview");
		},
	},
	{
		name: "talking_scene",
		description:
			"Make a still image talk: Wan 2.2 S2V draws the motion and lip-sync in one pass on a GPU box, one line of speech per call (~5 s of motion). Returns status 'running' with a jobId; call check_status, then add result.url with editor_add_media. Takes 15–20 min of GPU time per hop.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				image: { type: "string", description: "The still: an http(s) URL or a mediaId in the open project. One face, eyes visible." },
				script: { type: "string", description: "What the character says (one or two sentences)." },
				voiceId: { type: "string", description: "From ai_list_voices: a Kokoro id or clone:{uuid}. Default af_heart.", default: "af_heart" },
				quality: { type: "string", enum: ["draft", "standard", "final"], description: "Sampler tier. draft for a check, final for the keeper.", default: "standard" },
				preset: { type: "string", enum: [...PRESET_IDS], description: "Sets the scene shape. Default tiktok-talking-head.", default: "tiktok-talking-head" },
				motionPrompt: { type: "string", description: "What should move. Omit for a close-up idle (blinks, small head motion)." },
				...SESSION_PROP,
			},
			required: ["image", "script"],
		},
		async handler(args, ctx) {
			const invoke = requireInvoke(ctx);
			const preset = getPreset(optString(args, "preset") ?? "tiktok-talking-head");
			const motionPrompt = optString(args, "motionPrompt");
			const result = await invoke(
				"editor_animate_scene",
				withSession(
					{
						image: reqString(args, "image"),
						script: reqString(args, "script"),
						voiceId: optString(args, "voiceId") ?? "af_heart",
						quality: optString(args, "quality") ?? preset.quality,
						// Room for the whole line; the worker shortens the clip to the speech.
						durationSec: 5,
						ratio: preset.ratio === "4:5" ? "9:16" : preset.ratio,
						...(motionPrompt ? { motionPrompt } : { closeUp: true, framing: "bust" }),
					},
					optString(args, "sessionId"),
				),
			);
			return pass(result, "editor_add_media { kind: 'video', src: result.url }");
		},
	},
	{
		name: "publish",
		description:
			"Take rendered videos through QC, social copy and approval in one call. Pass queueItemIds from generate_run / queue_list. A clip the user has not approved stops in review (needs_approval) with its check and text done: ask them, then call again with userApproved: true. after='review' (default) leaves approved ones for the user to schedule; 'auto' schedules by the pipeline rules; 'now' posts immediately. QC issues stop that item. Returns { ok, items:[{ queueItemId, status: needs_approval|approved|scheduled|posted|post_failed|qc_failed|no_text|running, qc:{ pass, issues }, socialMeta, approved }], scheduled?, nextStep }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				queueItemIds: { type: "array", items: { type: "string" }, description: "pipeline_queue ids to publish." },
				accountIds: { type: "array", items: { type: "string" }, description: "Social accounts to post to (social_accounts_list). Omit to keep the pipeline's accounts." },
				platforms: { type: "array", items: { type: "string" }, description: "Platforms for the social copy (default tiktok, instagram, youtube)." },
				after: { type: "string", enum: ["review", "auto", "now"], description: "What happens after approval (default review).", default: "review" },
				qc: { type: "boolean", description: "Run queue_qc_render first (default true). Pass false after check_status says the QC job finished.", default: true },
				pipelineId: { type: "string", description: "Needed with after='auto'. Also resolves shared-pipeline queue rows." },
				userApproved: { ...USER_APPROVED, description: "true only when the user said yes to these clips going out. A clip that has its text then keeps it." },
			},
			required: ["queueItemIds"],
		},
		async handler(args, ctx) {
			const invoke = requireInvoke(ctx);
			const ids = Array.isArray(args.queueItemIds)
				? args.queueItemIds.filter((x): x is string => typeof x === "string" && !!x.trim())
				: [];
			if (!ids.length) throw new McpToolError("queueItemIds must list at least one pipeline_queue id.");
			const after = optString(args, "after") ?? "review";
			const pipelineId = optString(args, "pipelineId");
			if (after === "auto" && !pipelineId)
				throw new McpToolError("after='auto' needs pipelineId so queue_auto_schedule knows the rules.");
			const platforms = Array.isArray(args.platforms) && args.platforms.length
				? args.platforms.filter((p): p is string => typeof p === "string")
				: ["tiktok", "instagram", "youtube"];
			const accountIds = Array.isArray(args.accountIds)
				? args.accountIds.filter((p): p is string => typeof p === "string")
				: undefined;
			const runQc = args.qc !== false;
			const userApproved = optBool(args, "userApproved") === true;
			const budgetPerItem = Math.floor(200_000 / ids.length);
			const savedText = async (id: string) => ((await invoke("queue_get_social_meta", { id })) as { socialMeta?: Result | null } | null)?.socialMeta ?? null;

			const items: Result[] = [];
			for (const id of ids) {
				const item: Result = { queueItemId: id };
				if (runQc) {
					const qc = await invoke("queue_qc_render", {
						queueItemId: id,
						...(pipelineId ? { pipelineId } : {}),
					});
					let qcResult: Result = qc as Result;
					if (isRunning(qc)) {
						const waited = await waitForJob(invoke, qc.jobId, budgetPerItem);
						if (!waited.done) {
							item.status = "running";
							item.jobId = qc.jobId;
							items.push(item);
							continue;
						}
						qcResult = (waited.row.result as Result) ?? waited.row;
					}
					// queue_qc_render returns { ok, verdict: { pass, nsfw, issues[] } };
					// ok:true only means the check ran. pass is the outcome.
					const verdict = (qcResult.verdict ?? {}) as { pass?: unknown; nsfw?: unknown; issues?: unknown };
					const issues = Array.isArray(verdict.issues) ? verdict.issues : Array.isArray(qcResult.issues) ? qcResult.issues : [];
					const passed = verdict.pass === undefined ? qcResult.ok !== false && issues.length === 0 : verdict.pass === true;
					item.qc = { pass: passed, issues, ...(verdict.nsfw !== undefined ? { nsfw: verdict.nsfw } : {}) };
					if (!passed) {
						item.status = "qc_failed";
						items.push(item);
						continue;
					}
				}
				// The text the user approved is the text that goes out: it is not written again over their yes.
				const approvedText = userApproved ? await savedText(id) : null;
				let meta: unknown = hasCaption(approvedText) ? { ok: true, kept: true, socialMeta: approvedText } : null;
				if (!meta) {
					try {
						meta = await invoke("generate_social_meta", { queueItemId: id, platforms });
					} catch (e) {
						// Nothing that can write is on (lib/mcp/own-machine-writing.ts). A clip that has a caption
						// goes on with it; one without stays in review.
						if (!(e instanceof McpToolError) || e.status !== 503) throw e;
						const saved = await savedText(id);
						if (!hasCaption(saved)) {
							item.status = "no_text";
							item.error = e.message;
							items.push(item);
							continue;
						}
						meta = { ok: true, kept: true, socialMeta: saved };
					}
				}
				item.socialMeta = isRunning(meta) ? { status: "running", jobId: meta.jobId } : meta;
				// Where the pipeline posts by itself, the text just written can have sent the clip off already.
				let approved: { item?: { status?: string } } | null;
				try {
					approved = (await invoke("queue_approve", { id, ...(accountIds ? { accountIds } : {}), ...(userApproved ? { userApproved } : {}) })) as typeof approved;
				} catch (e) {
					if (e instanceof ApprovalNeededError) {
						item.status = "needs_approval";
						item.why = e.why;
						items.push(item);
						continue;
					}
					if (!(e instanceof Error) || e.message !== GONE_OUT_MESSAGE) throw e;
					item.status = "posted";
					items.push(item);
					continue;
				}
				item.approved = approved;
				item.status = approved?.item?.status === "scheduled" ? "scheduled" : "approved";
				if (after === "now") {
					// queue_post_now answers { ok:false, status:"failed" } when no
					// account took the post, and throws when it cannot start.
					try {
						const posted = (await invoke("queue_post_now", { id })) as Result | null;
						item.posted = posted;
						item.status = posted?.ok === false || posted?.status === "failed" ? "post_failed" : "posted";
					} catch (e) {
						item.status = "post_failed";
						item.error = e instanceof Error ? e.message : String(e);
					}
				}
				items.push(item);
			}

			const approvedIds = items.filter((i) => i.status === "approved").map((i) => String(i.queueItemId));
			let scheduled: unknown;
			if (after === "auto" && approvedIds.length) {
				// Exactly these clips: without ids it takes the pipeline's oldest approved ones.
				scheduled = await invoke("queue_auto_schedule", { pipelineId, ids: approvedIds, limit: approvedIds.length });
			}

			const running = items.find((i) => i.status === "running");
			const waiting = items.filter((i) => i.status === "needs_approval").map((i) => i.queueItemId);
			const unwritten = items.find((i) => i.status === "no_text");
			const nextStep: McpNextStep | undefined = running
				? {
						...checkStatusStep(String(running.jobId)),
						remaining: `publish ${JSON.stringify({
							// Only the items whose QC is still running: qc:false would skip QC on a failed one.
							queueItemIds: items.filter((i) => i.status === "running").map((i) => i.queueItemId),
							qc: false,
							after,
							...(pipelineId ? { pipelineId } : {}),
							...(accountIds ? { accountIds } : {}),
							...(args.platforms ? { platforms } : {}),
							...(userApproved ? { userApproved } : {}),
						})} once check_status says the QC job is done`,
					}
				: waiting.length
					? {
							workflow: "guided",
							step: 2,
							label: "Checked, and still in review: show the user each needs_approval clip with its text, and let them approve it.",
							args: {},
							askUser: "Do you approve these clips to go out, and to which accounts?",
							alternatives: [
								{
									tool: "publish",
									label: "The user said yes to these clips",
									args: { queueItemIds: waiting, userApproved: true, qc: false, after, ...(pipelineId ? { pipelineId } : {}), ...(accountIds ? { accountIds } : {}) },
								},
							],
						}
				: after === "review" && approvedIds.length
					? {
							workflow: "guided",
							step: 2,
							label: "Approved. Ask the user when to post, then schedule or post now.",
							tool: "queue_schedule",
							args: { id: approvedIds[0], scheduledFor: "<ISO 8601 with timezone>" },
							askUser: "When should these go out? (Or post now.)",
							alternatives: [{ tool: "queue_post_now", label: "Post immediately", args: { id: approvedIds[0] } }],
						}
					: items.some((i) => i.status === "qc_failed")
						? {
								workflow: "guided",
								step: 2,
								label: "QC failed: show the user each item's qc.issues, fix the template and render again.",
								args: {},
							}
						: unwritten
							? {
									workflow: "guided",
									step: 2,
									label: "Nothing that can write was on: write each no_text item's caption and hashtags yourself, save them, then publish those ids again.",
									tool: "queue_set_social_meta",
									args: { id: String(unwritten.queueItemId), platform: "all" },
								}
							: undefined;
			return {
				// Waiting for the user is where after='review' ends without their yes. 'auto' and 'now' were asked for more.
				ok: items.every((i) => !["qc_failed", "post_failed", "no_text", ...(after === "review" ? [] : ["needs_approval"])].includes(String(i.status))),
				items,
				...(scheduled !== undefined ? { scheduled } : {}),
				...(nextStep ? { nextStep } : {}),
			};
		},
	},
	{
		name: "video_from_clips",
		description:
			"Cut a long video into clips and render them: find clip ideas, like the best ones, and generate videos on the pipeline. Returns status 'running' with a jobId for the render; call check_status, then publish.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string", description: "Pipeline whose selected template group renders the clips (pipeline_list)." },
				provider: { type: "string", description: "Where the source video lives: HighLevel, SharedStorage." },
				fileId: { type: "string", description: "The source video's provider file id." },
				maxClips: { type: "number", description: "How many clips to keep (default 3).", default: 3 },
				indices: { type: "array", items: { type: "number" }, description: "Pick these idea indices instead of the first maxClips." },
			},
			required: ["pipelineId", "provider", "fileId"],
		},
		async handler(args, ctx) {
			const invoke = requireInvoke(ctx);
			const pipelineId = reqString(args, "pipelineId");
			const provider = reqString(args, "provider");
			const fileId = reqString(args, "fileId");
			const maxClips = Math.max(1, Math.min(12, optNumber(args, "maxClips") ?? 3));

			let ideas = await invoke("clip_generate_ideas", { provider, fileId, pipelineId, maxClips });
			if (isRunning(ideas)) {
				const waited = await waitForJob(invoke, ideas.jobId, 150_000);
				if (!waited.done) {
					return {
						status: "running",
						jobId: ideas.jobId,
						nextStep: {
							...checkStatusStep(ideas.jobId),
							remaining: `video_from_clips again with the same arguments once the ideas are ready`,
						},
					};
				}
				ideas = waited.row.result ?? waited.row;
			}
			const listed = (await invoke("clip_list_ideas", { provider, fileId })) as Result;
			const list = (Array.isArray(listed.ideas) ? listed.ideas : Array.isArray(listed.items) ? listed.items : []) as Result[];
			const indices = Array.isArray(args.indices) && args.indices.length
				? args.indices.filter((n): n is number => typeof n === "number")
				: list.map((_, i) => i).slice(0, maxClips);
			if (!indices.length) throw new McpToolError("No clip ideas were found for this file.");
			await invoke("clip_choose_ideas", { provider, fileId, indices, liked: true });
			const render = await invoke("generate_videos_from_clips", { pipelineId });
			return {
				chosen: indices.length,
				ideas: list.filter((_, i) => indices.includes(i)).map((x) => ({ title: x.title ?? x.headline ?? x.name, start: x.start ?? x.startSec, end: x.end ?? x.endSec })),
				...pass(render, "publish { queueItemIds: result.videos[].queueItemId }"),
			};
		},
	},
	{
		name: "undo",
		description: "Undo the last change in the open editor (steps: how many).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				steps: { type: "number", description: "How many changes to undo (default 1).", default: 1 },
				...SESSION_PROP,
			},
		},
		async handler(args, ctx) {
			const invoke = requireInvoke(ctx);
			return pass(
				await invoke(
					"editor_history",
					withSession({ op: "undo", steps: optNumber(args, "steps") ?? 1 }, optString(args, "sessionId")),
				),
			);
		},
	},
];
