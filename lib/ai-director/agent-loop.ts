/**
 * The open tool loop: the model names MCP tools in `mcp_tool | tool= | args=`
 * lines over the whole catalog, up to four turns. Qwen 3.8 27B runs it for
 * edits. A browser model never sees the full
 * catalog: `runConstrainedTurn` gives it an allow-list and holds its two
 * replies (pick a tool, write its arguments) to JSON schemas.
 */

import { getEditorHost } from "@/packages/editor-host";
import { matchPluginTools, type PluginToolMatch } from "../desktop/plugin-tool-match";
import { activePluginToolDescriptors, activePluginTools, looksLikePluginTool, pluginToolLines, toolLabelForChat } from "../desktop/plugin-tools";
import { browserAiText } from "../i18n/page-text";
import { isClaudeArtifact } from "../llm/backends/claude-plan-backend";
import { saysNotApproved } from "../pipeline/approval";
import { ARTIFACT_EXTRA_TOOLS, ARTIFACT_MAX_STEPS, artifactLeavesOut, BROWSER_MODEL_MAX_STEPS, tabDirector } from "./artifact-tools";
import { LOOK_FIX_STEPS, LOOK_ROUNDS, type LookStep, lookAtResult, lookTimes } from "./look-check";
import { type ClipsByPlace, clipsByPlace, onTheOthers, whatStayed } from "./clip-places";
import { type DirectorClipFile } from "./clip-sources";
import { filesNamedIn } from "./named-files";
import { completeDirectorPrompt, type DirectorCompleteOpts } from "./director-complete";
import { BUILTIN_AI_ID, getDirectorModelChoice, isBrowserDirectorChoice, resolveDirectorModelChoice } from "./model-choice";
import { OWN_KEY_DIRECTOR_ID } from "../llm/own-keys/uses";
import { backgroundJobsFromDetails } from "./background-jobs";
import { parseDirectorMcpCalls } from "./mcp-lines";
import { chooseDeck, deckFieldsNote, deckImportReply, type LocalDeck, localDecksOf } from "./deck-import";
import { rawToolResult, runDirectorMcpTool } from "./run-mcp-tool";
import { mergeSlideDraft } from "./slide-deck";
import { ARGS_SYSTEM, PICK_SYSTEM, whatIsLeft } from "./step-questions";
import { withDirectorLanguage } from "./reply-language";
import { completeStructuredWith, StructuredOutputError } from "./structured";
import { sameProject, type TimelineState, timelineSince, withoutGone } from "./timeline-since";
import { languageCode, translateInPlace } from "./translate-request";
import type { DirectorAgentTurn } from "./turn";

const DO_SYSTEM = `You are the AI Director inside Action Editor. Do the work in this user's account with MCP tools. Create videos, edit, clip, and post the same way a remote MCP client would. Edits run in this browser on the open video.

Reply with either one question or tool lines, not both:
  mcp_tool | tool=<exact name> | args=<json object>
To learn a tool's fields before calling it:
  mcp_tool | tool=<exact name> | args={"__schema":true}
If a pipeline, video, clip, or the exact edit is missing, ask ONE short question and do not call a tool. Use names from tool results. Do not invent ids.
Clip an existing video only when FILES lists one. Then clip_generate_ideas with that provider and fileId, and the pipelineId when it is set. Like the ideas with clip_choose_ideas, then generate_videos_from_clips. Picked files win. If the note says they come from the pipeline's Sources, use those. Never invent a fileId.
A slideshow or an AI-generated video does not need a source file. Do not ask for a provider or fileId, and do not call clip_list_ideas or clip_generate_ideas. {{PLAN}} Show a returned plan in a few sentences and ask one question. Revise it when they answer. Build with slide_plan commit true only after they agree, then generate_run with narrateSlides true and their voiceId. generate_run returns while the video renders. Tell them they can keep talking in this chat. Do not wait for the file. If a slide needs an AI image, call editor_generate_image and stop. If it needs an AI video, call editor_animate_image (or editor_ai_scene for a talking clip) and stop. Do not poll. A later BACKGROUND JOB note brings the URL. Put an image on mediaUrl and a video on videoUrl, then continue the plan. After generate_run, call queue_qc_render on the new review item the way publish does before approve. If verdict.pass is false, fix the edit and render again. If BRAND is set, use it on the slides and do not ask about a logo, colors, or fonts. If BRAND is none, ask one question at a time: a logo (they can skip), then colors, then fonts. Do not list file names, color hexes, or font names. The chat shows a button per file, a color picker, and font dropdowns. If FILES is none and the user asked to clip footage they already have, ask them to pick that video.
If they give an RSS or Atom URL, call source_add_rss_feed. If they ask for a video from a website, call source_add_website, then write the slides from that result's page text and image URLs (source_get_website_page with pageId when you need the full page). Do not invent the page. Show me opens Sources and highlights that website or feed.
When the message says WORKING IN, use that pipelineId and groupId. Do not ask which pipeline or template group again.
Open a video with editor_open or editor_begin, then edit it with editor_* tools (editor_set_text, editor_edit_clip, editor_add_text, and the rest).
Never put a | inside a value. One or two tools per reply.`;

const SHOW_SYSTEM = `You are the AI Director inside Action Editor. Show the user how to do it themselves. Explain in 1-3 sentences and point them at the walkthroughs listed under this chat. Do not call tools. Do not claim you already did the work.`;

function historyBlock(history: Array<{ role: string; text: string }> | undefined): string {
	return (history ?? [])
		.slice(-4)
		.map((turn) => `${turn.role === "user" ? "User" : "You"}: ${turn.text}`)
		.join("\n");
}

const TRANSCRIPT_LIMIT = 5000;

export function clipDirectorTranscript(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= TRANSCRIPT_LIMIT) return trimmed;
	return trimmed.slice(-TRANSCRIPT_LIMIT);
}

/** True when the reply is waiting on the user, so the next message continues this task. */
export function directorWaiting(reply: string): boolean {
	return reply.includes("?");
}

/** First prompt of a turn, including tool notes from earlier questions. */
export function buildDirectorPrompt(opts: {
	message: string;
	history?: Array<{ role: string; text: string }>;
	transcript?: string;
}): string {
	const notes = opts.transcript?.trim() ? `TOOL NOTES:\n${opts.transcript.trim()}\n\n` : "";
	const prior = historyBlock(opts.history);
	const user = prior ? `${prior}\nUSER: ${opts.message}` : opts.message;
	return `${notes}${user}`;
}

const PLAN_ONE_STEP =
	"For a slideshow or a mix of slides, images, and clips, call slide_plan in this reply with commit false. Invent the slides: order, format (bullets, text_and_image with an imagePrompt, full_image, clip, or video), up to 4 lines, and spoken when the voice explains more than the lines. narration is read or explain, with voiceId and karaoke true when a voice was chosen. An AI talking video with no slides is pipeline_generate_ai_content, or editor_ai_scene when an editor is open, with the prompt in that same reply.";

const PLAN_TWO_STEP =
	"For a slideshow, narration, image prompts, or an AI video, name the tool only, with no args: mcp_tool | tool=slide_plan. The next question writes the slides, the spoken lines, and the prompts. An AI talking video with no slides is named the same way: pipeline_generate_ai_content, or editor_ai_scene when an editor is open.";

/** Qwen 3.8 27B writes the plan in one reply. Qwen 3.5 9B names the tool, then a second question writes it. */
export function directorPlanInTwoSteps(engine: "qwen38" | "qwen9b"): boolean {
	return engine !== "qwen38";
}

export function directorPlanRules(twoStep: boolean): string {
	return twoStep ? PLAN_TWO_STEP : PLAN_ONE_STEP;
}

function buildDoSystem(twoStep: boolean): string {
	return DO_SYSTEM.replace("{{PLAN}}", directorPlanRules(twoStep));
}

export function buildDirectorSystem(twoStep: boolean, catalog: string, locale?: string): string {
	return `${withDirectorLanguage(buildDoSystem(twoStep), locale)}\n\nTOOLS:\n${catalog}`;
}

/**
 * Built In AI on the 27B is one step. The 9B editor box and this browser's 9B are two steps.
 * The account's own key plans in two steps too, as the box does today, and never asks the box.
 */
export async function directorAnswerEngine(
	signal?: AbortSignal,
): Promise<"qwen38" | "qwen9b"> {
	if ((await resolveDirectorModelChoice()) !== BUILTIN_AI_ID) return "qwen9b";
	try {
		const res = await fetch("/api/ai-director/ask?engine=1", {
			credentials: "include",
			signal,
		});
		const data = (await res.json().catch(() => null)) as { engine?: string } | null;
		return data?.engine === "qwen38" ? "qwen38" : "qwen9b";
	} catch {
		return "qwen9b";
	}
}

/** Qwen 3.8 outlines a slideshow or a clip, then the writer uses the outline.
 * Thinking mode spends the whole budget on the trace and returns a blank answer. */
export const DIRECTOR_DESIGN_TOKENS = 1500;
export const DIRECTOR_DESIGN_TEMPERATURE = 0.6;

const DESIGN_SYSTEM = `You design the video before any tool is called. Reply with a short outline of your choices. No tool lines and no question.
For a slideshow, decide the arc, the format of each slide (bullets, text_and_image, full_image, clip, or video), what each image must show, and what the voice says beyond the on-screen lines.
For a clip, decide the moment, the hook, why it stands alone, and what to leave out. Do not paste a long transcript.`;

/** A slideshow or a clip is a design question. A tool follow-up is not. */
export function directorDesignKind(message: string): "slides" | "clips" | null {
	const text = message.trim();
	if (!text) return null;
	if (/\b(slide\s*shows?|slideshows?|slides?|narrat\w*|image prompts?|talking videos?|ai videos?)\b/i.test(text)) {
		return "slides";
	}
	if (/\b(clips?|clipping|short-form|hooks?)\b/i.test(text)) return "clips";
	return null;
}

export function buildDirectorDesignPrompt(message: string): string {
	return `USER: ${message.trim()}\nEnd with a short outline.`;
}

/** Reply budget for naming a tool or asking one question. */
export const DIRECTOR_PICK_TOKENS = 1200;

/** Reply budget for the question that writes slides, narration, and prompts. */
export const DIRECTOR_WRITE_TOKENS = 2000;

const WRITE_SYSTEM = `You fill in one MCP tool the director already chose. Reply with one line and no question:
  mcp_tool | tool=<exact name> | args=<json object>
Invent the plan from what the user asked. For slide_plan, order the slides and pick a format for each — bullets (up to 4 lines), text_and_image (those lines on one half, an image on the other; imageFrom ai with an imagePrompt, or source with a mediaUrl from FILES), full_image, clip (a moment of a real video), or video (the whole source file). commit is false until they have agreed. A voice can read the on-slide lines or explain more than those lines: narration "read" or "explain", voiceId (af_heart, or clone:<id>), and karaoke true. For explain, put the longer script on each slide as spoken. For an AI video, put the prompt in the tool's prompt or script field. Do not invent file ids.`;

/** The question that writes a chosen tool's arguments. The tool list is not repeated. */
export function buildDirectorWritePrompt(opts: {
	message: string;
	transcript?: string;
	tool: string;
	schema: string;
}): string {
	const notes = opts.transcript?.trim() ? `TOOL NOTES:\n${opts.transcript.trim()}\n\n` : "";
	return `${notes}TOOL: ${opts.tool}\nFIELDS:\n${opts.schema}\n\nUSER: ${opts.message}\nWrite one mcp_tool line with the arguments.`;
}

/** Drop a reasoning trace so the chat shows the answer. */
export function visibleDirectorReply(text: string): string {
	return text
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/<think>[\s\S]*$/i, "")
		.trim();
}

/** Prompt after tools ran. A missing choice becomes one question; otherwise keep editing. */
export function buildDirectorContinuePrompt(toolLines: string[]): string {
	return [
		`TOOL RESULTS:\n${toolLines.join("\n")}`,
		"If a slide plan came back and it is not committed, show that plan in a few sentences and ask one question. Offer an AI voice or a clone that either reads the slides or explains more than the lines, with karaoke highlighting each spoken word, unless they already chose. If BRAND is none, ask about a logo (skip is allowed), then colors, then fonts, one question at a time. Do not list the choices. Change the plan when the user answers. Commit it only after they agree, then generate_run with narrateSlides true and that voiceId.",
		"If a tool returned status running, stop. Do not call mcp_job_status. Tell them it is generating and they can ask something else. A message that starts with BACKGROUND JOB means the file is ready: put the URL on the slide (mediaUrl or videoUrl) or the clip and continue. Do not ask a question.",
		"After generate_run, call queue_qc_render before anything is approved. If verdict.pass is false, fix the edit and render again.",
		"If you still need a pipeline, a source video for a clip, or the exact edit, ask one question and do not call a tool. A slideshow or an AI video does not need a source file.",
		"Otherwise call the next tool the user's request needs. Do not start generating, queueing or posting they did not ask for. Edits use editor_open or editor_begin, then editor_* in this browser.",
		"When the edit is done, say what changed in 1-3 sentences.",
	].join("\n");
}

export interface ToolLoopOpts {
	message: string;
	/** The person's own words: the message can carry a file list too. */
	request: string;
	/** Tool notes from earlier turns. */
	transcript: string;
	slideDraft: Record<string, unknown> | null;
	/** The system prompt with the tool catalog. */
	system: string;
	/** The first prompt of this turn. */
	prompt: string;
	twoStep: boolean;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
}

/** Said when a clip in review was held back (lib/mcp/approval.ts). The turn ends on it: the person answers, not the model. */
export const MAY_IT_GO_OUT = "That video is still in review, and nothing goes out before you approve it. You can look at it and its text under To review. May it go out?";

/**
 * The person's words are known in this chat, so a model's `userApproved` counts only when their message is
 * about letting posts out, or answers MAY_IT_GO_OUT. A small model fills in every field it is shown, and a
 * finished job's note is nobody's yes.
 */
function onlyThePersonApproves(args: Record<string, unknown>, request: string, transcript: string): Record<string, unknown> {
	if (args.userApproved === undefined) return args;
	const asked = saysNotApproved(transcript.trim().split("\n").at(-1) ?? "");
	if (!/^\s*BACKGROUND JOB/.test(request) && (asked || /approv|post|publish|schedul/i.test(request))) return args;
	const { userApproved: _guess, ...rest } = args;
	return rest;
}

/** Do the asked work with MCP, one model turn at a time so the queue can switch users. */
export async function runToolLoop(opts: ToolLoopOpts): Promise<DirectorAgentTurn> {
	const { system, twoStep } = opts;
	let prompt = opts.prompt;
	let transcript = opts.transcript;
	let slideDraft = opts.slideDraft;
	if (!twoStep && directorDesignKind(opts.message)) {
		opts.onStatus?.("Designing…");
		const outline = visibleDirectorReply(
			await completeDirectorPrompt({
				prompt: buildDirectorDesignPrompt(opts.message),
				systemPrompt: DESIGN_SYSTEM,
				maxTokens: DIRECTOR_DESIGN_TOKENS,
				temperature: DIRECTOR_DESIGN_TEMPERATURE,
				signal: opts.signal,
				onStatus: opts.onStatus,
			}),
		);
		if (outline) prompt = `DESIGN:\n${outline}\n\n${prompt}`;
	}
	let lastProse = "";
	// Everything the model was shown before it answered: a file id it names must be in here.
	const shown = `${opts.message}\n${prompt}`;
	for (let turn = 0; turn < 4; turn++) {
		if (opts.signal?.aborted) throw new Error("Stopped");
		const text = await completeDirectorPrompt({
			prompt,
			systemPrompt: system,
			maxTokens: DIRECTOR_PICK_TOKENS,
			temperature: 0.3,
			signal: opts.signal,
			onStatus: opts.onStatus,
		});
		const parsed = parseDirectorMcpCalls(text);
		if (parsed.calls.length === 0) {
			const reply = visibleDirectorReply(parsed.prose || text.trim() || lastProse);
			return { reply, transcript, waiting: directorWaiting(reply), slideDraft };
		}
		lastProse = visibleDirectorReply(parsed.prose);
		const lines: string[] = [];
		for (const call of parsed.calls) {
			if (opts.signal?.aborted) throw new Error("Stopped");
			let tool = call.tool;
			let args = call.args;
			if (twoStep && (call.argsOmitted || args.__schema === true)) {
				opts.onStatus?.(`Writing ${toolLabelForChat(tool)}…`);
				const schema = await runDirectorMcpTool(tool, { __schema: true });
				const written = await completeDirectorPrompt({
					prompt: buildDirectorWritePrompt({
						message: opts.message,
						transcript,
						tool,
						schema: schema.detail,
					}),
					systemPrompt: WRITE_SYSTEM,
					maxTokens: DIRECTOR_WRITE_TOKENS,
					temperature: 0.3,
					signal: opts.signal,
					onStatus: opts.onStatus,
				});
				const filled = parseDirectorMcpCalls(written);
				const next = filled.calls.find((item) => !item.argsOmitted);
				if (!next) {
					lastProse = visibleDirectorReply(filled.prose || written.trim());
					continue;
				}
				tool = next.tool;
				args = next.args;
			}
			if (tool === "slide_plan" && slideDraft) args = mergeSlideDraft(slideDraft, args);
			// A small model asked for a new video sometimes reaches for the clip tools with a file it made up.
			const invented = inventedClipSource(tool, args, `${shown}\n${transcript}`);
			if (invented) {
				lines.push(invented);
				continue;
			}
			args = onlyThePersonApproves(args, opts.request, opts.transcript);
			// A plugin's tool is named with its plugin, every time it runs.
			opts.onStatus?.(`Running ${toolLabelForChat(tool)}…`);
			const result = await runDirectorMcpTool(tool, args);
			lines.push(result.detail);
			if (!result.ok && saysNotApproved(result.summary)) {
				return { reply: MAY_IT_GO_OUT, transcript: clipDirectorTranscript([transcript, ...lines].filter(Boolean).join("\n")), waiting: true, slideDraft };
			}
			if (!result.ok) lastProse = result.summary;
			if (tool === "slide_plan" && result.ok) {
				slideDraft = /"committed":true/.test(result.detail) ? null : { ...args, commit: false };
			}
		}
		if (lines.length === 0) {
			const reply = lastProse || "I need one more detail before I can write that.";
			return { reply, transcript, waiting: directorWaiting(reply), slideDraft };
		}
		transcript = clipDirectorTranscript([transcript, ...lines].filter(Boolean).join("\n"));
		const backgroundJobs = backgroundJobsFromDetails(lines);
		if (backgroundJobs.length > 0) {
			const checking = backgroundJobs.every((job) => job.tool === "queue_qc_render");
			const reply = checking
				? "Checking that against the rules. Ask me anything else — I'll fix it if the check fails."
				: "That's generating. Ask me anything else — I'll add it when it's ready.";
			return { reply, transcript, waiting: false, backgroundJobs, slideDraft };
		}
		prompt = buildDirectorContinuePrompt(lines);
	}
	const reply = lastProse || "I started that. Ask me to continue if something is still open.";
	return { reply, transcript, waiting: directorWaiting(reply), slideDraft };
}

const CLIP_SOURCE_TOOLS = new Set(["clip_generate_ideas", "clip_list_ideas"]);

/**
 * The correction for a clip tool called on a file the model was never shown
 * (no fileId, or one that appears nowhere in the request, the FILES list or
 * the tool results so far). Null when the call may run. The tool is not run:
 * the next turn reads this line and picks again.
 */
export function inventedClipSource(tool: string, args: Record<string, unknown>, shown: string): string | null {
	if (!CLIP_SOURCE_TOOLS.has(tool) || args.__schema === true) return null;
	const fileId = typeof args.fileId === "string" ? args.fileId.trim() : "";
	if (fileId && shown.includes(fileId)) return null;
	// Listing ideas can go by pipeline alone; only a made-up file is turned back there.
	if (!fileId && tool === "clip_list_ideas") return null;
	return `${tool} was not run: ${fileId ? `no file ${fileId} is listed` : "no file was named"}. Clip tools need a video from FILES. A new video with no source file (slides, a voiceover, AI pictures) starts with slide_plan.`;
}

/** Explain the steps. Walkthroughs stay on screen; this reply does not call tools. */
export async function explainDirectorStep(opts: {
	message: string;
	facts?: string;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
}): Promise<string> {
	const facts = opts.facts?.trim() ? `\n\n${opts.facts.trim()}` : "";
	return completeDirectorPrompt({
		prompt: opts.message,
		systemPrompt: `${withDirectorLanguage(SHOW_SYSTEM)}${facts}`,
		maxTokens: 280,
		temperature: 0.4,
		signal: opts.signal,
		onStatus: opts.onStatus,
	});
}

// ─── Constrained turn for browser models ─────────────────────────────────────

/**
 * The tools a browser model may call. Short enough for an enum, wide enough for
 * the edits, clips, renders, and posts the chat is asked for. Everything else
 * stays with Built In AI on the box.
 */
export const BROWSER_TOOL_ALLOW_LIST = [
	"editor_open",
	"editor_begin",
	"editor_state",
	"editor_set_text",
	"editor_add_text",
	"editor_edit_clip",
	"editor_add_media",
	"editor_add_svg",
	"editor_add_captions",
	"editor_set_transition",
	"editor_set_speed",
	"editor_set_crop",
	"editor_add_sound",
	"editor_set_audio",
	"editor_set_motion",
	"template_component_insert",
	"editor_export_video",
	"clip_generate_ideas",
	"clip_list_ideas",
	"clip_choose_ideas",
	// A find's reply offers to keep a moment as a clip idea.
	"clip_add_idea",
	"media_search",
	"media_find_similar",
	// Cards by what they mean ("every video with a red car in it"): the query's vector is made in this tab.
	"source_cards",
	"generate_videos_from_clips",
	"generate_run",
	"queue_list",
	"queue_qc_render",
	"queue_approve",
	"queue_schedule",
	"generate_social_meta",
	"social_accounts_list",
	// What to post, for whom and by which rules: asked for by name, or before a new video is planned.
	"content_plan_get",
	"pipeline_generate_ai_content",
	"source_add_website",
	"source_add_rss_feed",
] as const;

/**
 * Said with the tool list. A 4B model asked for "a new video with a voiceover"
 * picked clip_generate_ideas and made up a file (2026-11-21): nothing in the
 * list said what a new video starts with.
 */
const NEW_VIDEO_RULE =
	"A picture, logo, icon or shape you are asked to draw: editor_add_svg, with SVG markup you write. editor_add_media is only for a file that already exists. clip_generate_ideas and clip_list_ideas are only for a video file named in NOTES; never for a new video. A new video with a voiceover and no source file: editor_add_voiceover, with a script you write for the length asked.";

/**
 * The tab Director builds a slideshow in the tab: the storyboard flow needs slide_plan, a server tool.
 * editor_make_slideshow builds it from the slide designs Generate Ideas Now uses.
 */
const ARTIFACT_SLIDESHOW_RULE =
	" A slideshow, slide deck or video made of slides from notes or a topic: editor_make_slideshow, with a title, a hook and the points you write from the notes (it saves the new video and opens it); then a voiceover (editor_add_voiceover) only when asked.";

/**
 * The tab Director clones a voice in this browser (lib/tts/local-clone.ts). Without
 * this line a model told "clone my voice" said it could not (2026-12-20).
 */
const VOICE_CLONE_RULE =
	" Voices: editor_add_voiceover takes a Kokoro voiceId or a cloned one (clone:...); ai_list_voices lists both. To clone the person's voice: ai_create_cloned_voice with a recording from FILES (about 10 seconds of clear speech); it runs in this browser.";

/** For a guest's list, whose media_understand can look at the canvas (lib/ai-director/guest-tools.ts: canvasTimes). */
const LOOK_AT_CANVAS_RULE =
	" To look at the video being edited (what the canvas shows at a time, to check an edit or say how it looks): media_understand with canvasTimes.";

/** For a guest's list: a deck on This computer becomes a new video (lib/ai-director/deck-import.ts). */
const DECK_RULE = " A PowerPoint deck (.pptx) to turn into a video, or a slide show to import: editor_import_pptx.";

/** The decks on This computer, for a guest's import. Empty when the store cannot be read. */
export async function localDecksNow(): Promise<LocalDeck[]> {
	try {
		const { listLocalSources } = await import("@/packages/actioneditor-editor/services/local-sources");
		return localDecksOf(await listLocalSources());
	} catch {
		return [];
	}
}

/** What the Director says when the model still picked a clip tool for a file nobody named. Nothing is run. */
export const NO_CLIP_SOURCE_REPLY =
	"That needs a video file to cut clips from, and none is picked. For a new video I can write and add a voiceover with captions, add titles and text, and add pictures or footage you give me. Tell me the topic and length and I'll start with the voiceover, or add a video under Sources and I'll find clips in it.";

/**
 * The tools a guest's browser model may pick: the edits, captions, clip
 * ideas, social copy and the export, which the tab does itself, plus the
 * tools over what this browser holds. Queues, posting and account sources
 * stay with an account.
 */
export const GUEST_TOOL_ALLOW_LIST = [
	"editor_open",
	"editor_state",
	"editor_set_text",
	"editor_add_text",
	"editor_edit_clip",
	"editor_add_media",
	"editor_add_svg",
	"editor_add_captions",
	"editor_captions_from_audio",
	"editor_set_transition",
	"editor_set_speed",
	"editor_set_crop",
	"editor_add_sound",
	"editor_set_audio",
	"editor_set_motion",
	"template_component_insert",
	"editor_add_voiceover",
	"editor_export_video",
	"editor_import_pptx",
	"editor_make_slideshow",
	"clip_generate_ideas",
	"clip_list_ideas",
	"generate_social_meta",
	"source_list_files",
	"source_get_transcript",
	"source_transcribe",
	"source_vision_status",
	"source_search_vision",
	"media_search",
	"media_find_similar",
	"media_understand",
	"editor_compare_media",
	"template_list",
	"pipeline_list",
	"pipeline_create",
	"source_add_rss_feed",
	"source_list_rss_feeds",
	"source_get_rss_item",
	"source_add_website",
	"source_list_websites",
	"source_get_website_page",
	"translate",
] as const;

/**
 * The allow-list for whoever is editing now: the fixed list, then the tools
 * that plugins in the desktop app registered and the person has switched on
 * (lib/desktop/plugin-tools.ts; at most 32). They are read at each turn, since
 * they come and go with their plugins.
 */
export function toolAllowListNow(): readonly string[] {
	const listed: readonly string[] = !getEditorHost().director.accountTools ? GUEST_TOOL_ALLOW_LIST : BROWSER_TOOL_ALLOW_LIST;
	// The Claude artifact refuses the tools that need the internet: they are not offered there.
	// The tab Director (the artifact's, a website guest's) offers the tab's other editing tools as well,
	// each with a line on what it does.
	const fixed = tabDirector()
		? [...listed.filter((name) => !artifactLeavesOut(name)), ...ARTIFACT_EXTRA_TOOLS.filter((name) => !listed.includes(name))]
		: listed;
	const plugins = activePluginToolDescriptors().map((t) => t.name);
	return plugins.length ? [...fixed, ...plugins.filter((name) => !fixed.includes(name))] : fixed;
}

/** Said above the tool list when plugins added tools: each one's name, whose it is and what it does. */
function pluginToolsNote(): string {
	const plugins = activePluginToolDescriptors();
	return plugins.length ? `PLUGIN TOOLS (added by plugins the person installed; pick one when its description is what was asked):\n${pluginToolLines(plugins)}\n` : "";
}

/**
 * The plugins' and tool servers' tools a message refers to, among the ones
 * switched on now, or null (lib/desktop/plugin-tool-match.ts has the rules).
 * Word matching only: no model is asked. With no such tool switched on it is
 * always null, and the router does what it did before.
 */
export function pluginToolOfferNow(request: string): PluginToolMatch | null {
	const tools = activePluginTools();
	return tools.length ? matchPluginTools(request, tools) : null;
}

/** Said in place of the whole list when the message named a plugin's tool or its owner: only those tools. */
function offeredToolsNote(names: readonly string[]): string {
	const offered = activePluginToolDescriptors().filter((tool) => names.includes(tool.name));
	offered.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
	return `PLUGIN TOOLS (added by plugins the person installed; the message refers to ${offered.length === 1 ? "this one" : "these"}):\n${pluginToolLines(offered)}\n`;
}

/** One schema object per list of names, so the decoders' grammar caches still hit while the plugins' tools stay the same. */
const pickSchemas = new Map<string, Record<string, unknown>>();
function pluginPickSchema(list: readonly string[], fixedLength: number): { schema?: Record<string, unknown> } {
	if (list.length === fixedLength) return {};
	const key = list.join(",");
	let schema = pickSchemas.get(key);
	if (!schema) {
		if (pickSchemas.size >= 8) pickSchemas.clear();
		schema = toolPickSchemaFor(list);
		pickSchemas.set(key, schema);
	}
	return { schema };
}

/** The allow-list as an enum, plus a short reason and the question to ask when nothing fits. */
export function toolPickSchemaFor(list: readonly string[]): Record<string, unknown> {
	return Object.freeze({
		type: "object",
		properties: {
			tool: { type: ["string", "null"], enum: [...list, null] },
			question: { type: ["string", "null"] },
		},
		required: ["tool", "question"],
		additionalProperties: false,
	});
}

/** Built once: the signed-in list. Guests get theirs from `toolPickSchemaFor`. */
export const TOOL_PICK_SCHEMA: Record<string, unknown> = toolPickSchemaFor(BROWSER_TOOL_ALLOW_LIST);
const GUEST_TOOL_PICK_SCHEMA: Record<string, unknown> = toolPickSchemaFor(GUEST_TOOL_ALLOW_LIST);

interface ToolPick {
	tool: string | null;
	question: string;
}

function validateToolPickFor(list: readonly string[]): (raw: unknown) => ToolPick {
	return (raw) => {
		if (!raw || typeof raw !== "object") throw new Error("the reply was not an object");
		const r = raw as Record<string, unknown>;
		const tool = typeof r.tool === "string" ? r.tool : null;
		if (tool && !list.includes(tool)) {
			throw new Error(`tool must be one of the listed tools or null`);
		}
		const question = typeof r.question === "string" ? r.question.trim().slice(0, 240) : "";
		if (!tool && !question) throw new Error("give a tool, or a question when a detail is missing");
		return { tool, question };
	};
}

/** One tool's JSON Schema from the server, or null when the tool has none. */
async function fetchToolInputSchema(tool: string): Promise<Record<string, unknown> | null> {
	// A desktop plugin's tool is known to this page alone: its name goes to no server.
	if (looksLikePluginTool(tool)) {
		const found = activePluginToolDescriptors().find((t) => t.name === tool);
		return found ? (found.inputSchema as Record<string, unknown>) : null;
	}
	if (!getEditorHost().director.accountTools) {
		const { guestToolInputSchema } = await import("./guest-tools");
		return guestToolInputSchema(tool);
	}
	try {
		const res = await fetch(
			`/api/ai-director/tools?name=${encodeURIComponent(tool)}&json=1`,
			{ credentials: "include" },
		);
		if (!res.ok) return null;
		const data = (await res.json().catch(() => null)) as { inputSchema?: unknown } | null;
		return data?.inputSchema && typeof data.inputSchema === "object"
			? (data.inputSchema as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** A schema the decoders accept: an object with its properties, no `format` or `$ref` surprises. */
export function decoderSafeSchema(schema: Record<string, unknown>): Record<string, unknown> {
	const strip = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(strip);
		if (!value || typeof value !== "object") return value;
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
			if (key === "format" || key === "$ref" || key === "default" || key === "examples") continue;
			out[key] = strip(inner);
		}
		return out;
	};
	const cleaned = strip(schema) as Record<string, unknown>;
	return { ...cleaned, type: "object" };
}

export interface ConstrainedTurnOpts {
	message: string;
	request: string;
	transcript: string;
	history?: Array<{ role: string; text: string }>;
	pipelineId?: string | null;
	/**
	 * The plugins' tools the message refers to (`pluginToolOfferNow`). `named`:
	 * the model picks among these alone. `described`: the whole list, with a
	 * line that points at them.
	 */
	offer?: PluginToolMatch | null;
	/** The files on offer for this message (picked, the pipeline's, or This computer's): a file the message names is used alone. */
	files?: readonly DirectorClipFile[];
	/** The tool the message already settles (a guest's deck import, `asksForDeckImport`): no pick is asked for. */
	tool?: string;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
}

/**
 * A browser model's edit, clip, render, or post: pick one tool from the
 * allow-list, write its arguments under the tool's own schema, run it, and
 * say what happened. Two constrained completions, no catalog, no free JSON.
 */
export async function runConstrainedTurn(opts: ConstrainedTurnOpts): Promise<DirectorAgentTurn> {
	const complete = (step: DirectorCompleteOpts) =>
		completeDirectorPrompt({ ...step, signal: opts.signal, onStatus: opts.onStatus });
	const tab = tabDirector();
	const small = tab && (await browserModelNow());
	// A larger model counts for itself.
	const lookAtTimeline = timelineReader(small ? opts.request : "");
	const { note: timeline, words, missing, rest } = tab ? await lookAtTimeline() : NO_TIMELINE;
	// A file the message names ("the best moments in interview-169.mp4"): that file only.
	// The person's own words: the message also carries the file list.
	const namedFiles = filesNamedIn(opts.request, opts.files ?? []);
	const namedNote = namedFiles.length
		? `THE MESSAGE NAMES ${namedFiles.length === 1 ? "THIS FILE" : "THESE FILES"} (work on ${namedFiles.length === 1 ? "it" : "them"} only):\n${namedFiles.map((f) => `- ${f.name} (provider: ${f.provider}, fileId: ${f.fileId})`).join("\n")}\n\n`
		: "";
	const notes = `${opts.transcript.trim() ? `NOTES:\n${opts.transcript.trim()}\n\n` : ""}${namedNote}${timeline}`;
	const prior = historyBlock(opts.history);
	let pick: ToolPick;
	opts.onStatus?.("Choosing what to do…");
	const host = getEditorHost();
	const pageTools = !host.director.accountTools;
	const fixedAllow: readonly string[] = pageTools ? GUEST_TOOL_ALLOW_LIST : BROWSER_TOOL_ALLOW_LIST;
	// A tool can be switched off between the match and here: only the ones still on are offered.
	const all = toolAllowListNow();
	const offered = opts.offer?.names.filter((name) => all.includes(name)) ?? [];
	const named = opts.offer?.strength === "named" && offered.length > 0;
	const allow = named ? offered : all;
	const likely = !named && offered.length > 0 ? `The message reads like ${offered.join(" or ")}.\n` : "";
	// The format line names no real tool: with "editor_set_text" there, Qwen 3.5 4B answered "add a
	// new text clip" with editor_set_text on an empty project, twice (2026-12-06).
	if (opts.tool && all.includes(opts.tool)) pick = { tool: opts.tool, question: "" };
	else try {
		pick = await completeStructuredWith(complete, {
			prompt: named
				? `${notes}${prior ? `${prior}\n` : ""}USER: ${opts.message}\n\n${offeredToolsNote(allow)}TOOLS: ${allow.join(", ")}\nPick the one tool that does this, or set tool to null and ask one short question when none of them does what was asked. Reply with JSON only: {"tool":"${allow[0]}","question":null}`
				: `${notes}${prior ? `${prior}\n` : ""}USER: ${opts.message}\n\n${pluginToolsNote()}${likely}TOOLS: ${allow.join(", ")}\n${tab ? await artifactToolLines(allow) : ""}${NEW_VIDEO_RULE}${tab ? `${ARTIFACT_SLIDESHOW_RULE}${VOICE_CLONE_RULE}` : ""}${pageTools ? `${LOOK_AT_CANVAS_RULE}${DECK_RULE}` : ""}\nPick the one tool that does this, or set tool to null and ask one short question when ${pageTools ? "a file or the exact edit is missing (a pipeline never is: the tools use the one open in this browser, or make one)" : "a pipeline, a file, or the exact edit is missing"}. Reply with JSON only: {"tool":"<one name from TOOLS>","question":null}`,
			// The question it may ask is shown to the user, so it is in their language.
			systemPrompt: withDirectorLanguage(PICK_SYSTEM),
			maxTokens: 120,
			temperature: 0.2,
			schema: pageTools ? GUEST_TOOL_PICK_SCHEMA : TOOL_PICK_SCHEMA,
			// With plugins' tools on the list, the schema is the one for this list.
			...(named ? { schema: toolPickSchemaFor(allow) } : pluginPickSchema(allow, fixedAllow.length)),
			validate: validateToolPickFor(allow),
		});
	} catch (err) {
		if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
		const reply = "I couldn't work out which step that is. Say which video or slide, and what to change.";
		return { reply, transcript: opts.transcript, waiting: true, slideDraft: null };
	}
	if (!pick.tool) {
		const reply = withoutToolTalk(pick.question, allow, "Which video should I work on, and what should change?") || "Which video should I work on?";
		return { reply, transcript: opts.transcript, waiting: true, slideDraft: null };
	}
	const tool = pick.tool;
	// A guest's deck is a file on This computer, named to the model by its id.
	const deckImport = !host.storage.account && tool === "editor_import_pptx";
	const decks = deckImport ? await localDecksNow() : [];
	if (deckImport && decks.length === 0) {
		return { reply: chooseDeckReply(decks, opts.message), transcript: opts.transcript, waiting: true, slideDraft: null };
	}
	opts.onStatus?.(`Writing ${toolLabelForChat(tool)}…`);
	const inputSchema = await fetchToolInputSchema(tool);
	const fields = await runDirectorMcpTool(tool, { __schema: true });
	let args: Record<string, unknown>;
	try {
		args = await completeStructuredWith(complete, {
			prompt: `${notes}USER: ${opts.message}\n\nTOOL: ${tool}\nFIELDS:\n${fields.detail}\n${deckFieldsNote(decks)}${opts.pipelineId ? `pipelineId: ${opts.pipelineId}\n` : ""}Write the arguments as one JSON object. Leave out fields you do not know.`,
			systemPrompt: ARGS_SYSTEM,
			// A drawing is its markup, which 600 tokens cut off mid-path.
			maxTokens: tool === "editor_add_svg" ? 2400 : 600,
			temperature: 0.2,
			schema: inputSchema ? decoderSafeSchema(inputSchema) : { type: "object" },
			validate: (raw) => {
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
					throw new Error("the arguments must be a JSON object");
				}
				return raw as Record<string, unknown>;
			},
		});
	} catch (err) {
		if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
		const reply = `I know this is ${tool.replace(/_/g, " ")}, but I couldn't fill in its details. Tell me the exact change.`;
		return { reply, transcript: opts.transcript, waiting: true, slideDraft: null };
	}
	if (opts.pipelineId && args.pipelineId == null && /pipelineId/.test(fields.detail)) {
		args.pipelineId = opts.pipelineId;
	}
	// The one tool a small model reaches for wrongly: a clip job on a file it was never shown.
	if (inventedClipSource(tool, args, `${opts.message}\n${opts.request}\n${opts.transcript}\n${prior}`)) {
		return { reply: NO_CLIP_SOURCE_REPLY, transcript: opts.transcript, waiting: true, slideDraft: null };
	}
	if (deckImport) {
		const choice = chooseDeck(args, opts.message, decks);
		if ("reply" in choice) return { reply: choice.reply, transcript: opts.transcript, waiting: true, slideDraft: null };
		return runDeckImport(choice.args, opts);
	}
	if (namedFiles.length) args = pinNamedFiles(args, namedFiles, schemaFields(inputSchema));
	if (tab && tool === "translate") args = translateInPlace(args, opts.request, words);
	// The tab Director has no review queue on our server: social copy is written for the open video.
	if (tab && tool === "generate_social_meta" && !String(args.queueItemId ?? "").trim()) {
		args = await artifactSocialMetaArgs(args, opts.message);
	}
	if (tool === "editor_edit_clip") args = onTheOthers(args, rest);
	const which = whichClip(missing, tool, args);
	if (which) return { reply: which, transcript: opts.transcript, waiting: true, slideDraft: null };
	// A plugin's tool is named with its plugin, every time it runs.
	opts.onStatus?.(`Running ${toolLabelForChat(tool)}…`);
	args = onlyThePersonApproves(args, opts.request, opts.transcript);
	const result = await runDirectorMcpTool(tool, args, tab ? { detailLimit: 4000 } : undefined);
	const transcript = clipDirectorTranscript([opts.transcript, result.detail].filter(Boolean).join("\n"));
	const backgroundJobs = backgroundJobsFromDetails([result.detail]);
	if (backgroundJobs.length > 0) {
		return {
			reply: "That's running. Ask me anything else — I'll pick it up when it's ready.",
			transcript,
			waiting: false,
			backgroundJobs,
			slideDraft: null,
		};
	}
	if (!tab) return { reply: !result.ok && saysNotApproved(result.summary) ? MAY_IT_GO_OUT : result.summary, transcript, waiting: !result.ok, slideDraft: null };
	// The tab Director goes on until the message is done, as the website's tool loop does.
	const done = [artifactStepLine(tool, args, result)];
	// What each step was given and answered, for the look at the result after the last one.
	const ran: LookStep[] = [{ tool, ok: result.ok, args, detail: result.detail }];
	let last = result;
	// A new slideshow is saved, then opened here: the steps after it edit it.
	const openMade = async (made: typeof result, madeBy: string) => {
		if (madeBy !== "editor_make_slideshow" || !made.ok) return made;
		const raw = rawToolResult(made) as { templateId?: unknown } | undefined;
		const templateId = typeof raw?.templateId === "string" ? raw.templateId : "";
		if (!templateId) return made;
		opts.onStatus?.(`Running ${toolLabelForChat("editor_open")}…`);
		const openArgs = { templateId, ...(opts.pipelineId ? { pipelineId: opts.pipelineId } : {}) };
		const opened = await runDirectorMcpTool("editor_open", openArgs, { detailLimit: 4000 });
		done.push(artifactStepLine("editor_open", openArgs, opened));
		ran.push({ tool: "editor_open", ok: opened.ok, args: openArgs, detail: opened.detail });
		return opened;
	};
	last = await openMade(result, tool);
	const maxSteps = small ? BROWSER_MODEL_MAX_STEPS : ARTIFACT_MAX_STEPS;
	let ask = "";
	for (let step = 1; last.ok && step < maxSteps; step++) {
		const next = await artifactNextStep(complete, opts, allow, done, ran, lookAtTimeline);
		if (!next) break;
		ask = next.ask ?? "";
		if (ask) break;
		opts.onStatus?.(`Running ${toolLabelForChat(next.tool)}…`);
		const nextArgs = namedFiles.length ? pinNamedFiles(next.args, namedFiles, schemaFields(await fetchToolInputSchema(next.tool))) : next.args;
		last = await runDirectorMcpTool(next.tool, nextArgs, { detailLimit: 4000 });
		done.push(artifactStepLine(next.tool, nextArgs, last));
		ran.push({ tool: next.tool, ok: last.ok, args: nextArgs, detail: last.detail });
		last = await openMade(last, next.tool);
	}
	// Claude looks at what it made (look-check.ts): a frame of each changed moment, then a step or two to
	// fix what it saw, then one more look at the same moments, so a fix that did not work is not passed
	// off as done. What is still wrong after that is said in the reply (the summary reads `done`).
	const times = last.ok && isClaudeArtifact() ? lookTimes(ran) : [];
	const at = times.join(" s and ");
	for (let look = 0; times.length && look < LOOK_ROUNDS; look++) {
		opts.onStatus?.(look === 0 ? "Checking how it looks…" : "Checking the fix…");
		const problems = await lookAtResult(opts.message, done.join("\n"), times, opts.signal);
		if (!problems) {
			done.push(`- looked at the video at ${at} s -> ${look === 0 ? "it shows what was asked" : "the fix worked"}`);
			break;
		}
		if (look === LOOK_ROUNDS - 1) {
			done.push(`- looked again at ${at} s -> still needs fixing: ${problems} (not fixed: tell the person plainly what is still wrong)`);
			break;
		}
		done.push(`- looked at the video at ${at} s -> needs fixing: ${problems}`);
		const fixOpts = { ...opts, message: `${opts.message}\n\nA look at the result found: ${problems} Fix that by changing what the steps above made. Do not add anything new.` };
		let fixed = 0;
		for (let step = 0; last.ok && step < LOOK_FIX_STEPS; step++) {
			const next = await artifactNextStep(complete, fixOpts, allow, done, ran, lookAtTimeline);
			if (!next || next.ask) break;
			opts.onStatus?.(`Running ${toolLabelForChat(next.tool)}…`);
			last = await runDirectorMcpTool(next.tool, next.args, { detailLimit: 4000 });
			done.push(artifactStepLine(next.tool, next.args, last));
			fixed++;
		}
		// Nothing was changed, or a fix failed: another look would see the same frame.
		if (!fixed || !last.ok) break;
	}
	const steps = done.join("\n");
	const told = [steps, whatStayed(ran, rest)].filter(Boolean).join("\n");
	const reply = await artifactToolReply(complete, opts.request, done.length > 1 ? "these steps" : tool, told, last.ok ? result.summary : last.summary);
	return {
		reply: ask ? `${reply}\n\n${ask}` : reply,
		transcript: clipDirectorTranscript([opts.transcript, steps].filter(Boolean).join("\n")),
		waiting: !last.ok || Boolean(ask),
		slideDraft: null,
	};
}

/** Steps that can leave more clips than there were. */
const MAKES_CLIPS = /^(split|duplicate|copy|paste|rippleDeleteRange|separateAudio|splitOnBeats|cutSilence)$/;

/**
 * What the person is asked when the message names a clip by a place the
 * timeline does not have. A small model takes another clip then: of four, it
 * deleted the first for "the fifth" (2026-12-30). Empty when the step may run.
 */
function whichClip(missing: ClipsByPlace["missing"], tool: string, args: Record<string, unknown>): string {
	const onClips = tool === "editor_edit_clip" || (/^(editor_|translate$)/.test(tool) && (args.clipId !== undefined || args.clipIds !== undefined));
	if (!missing || !onClips) return "";
	// "Split the clip at 5 seconds and delete the second one": after this step there are two.
	if (missing.later && MAKES_CLIPS.test(String(args.op))) return "";
	return browserAiText("clipPlaces.missing", { kind: missing.kind, count: missing.count });
}

/** A model in this browser answers this turn (not Claude in the artifact, nor a guest's own key). */
async function browserModelNow(): Promise<boolean> {
	if (isClaudeArtifact()) return false;
	return isBrowserDirectorChoice(await resolveDirectorModelChoice());
}

/**
 * The files a message named, put in the arguments the model wrote: a clip job
 * takes one file, a search a list. Arguments without a file field stay as written.
 */
export function pinNamedFiles(
	args: Record<string, unknown>,
	named: readonly DirectorClipFile[],
	fields: ReadonlySet<string>,
): Record<string, unknown> {
	if (!named.length) return args;
	const out = { ...args };
	if (fields.has("fileIds")) out.fileIds = [...new Set(named.map((f) => f.fileId))];
	if (fields.has("fileId")) {
		out.fileId = named[0].fileId;
		if (fields.has("provider") && named[0].provider) out.provider = named[0].provider;
		delete out.sourceVideoUrl;
		if (fields.has("sourceVideoName")) out.sourceVideoName = named[0].name;
	}
	return out;
}

/** The argument names a tool's input schema lists. */
function schemaFields(schema: Record<string, unknown> | null): ReadonlySet<string> {
	const props = schema?.properties;
	return new Set(props && typeof props === "object" ? Object.keys(props) : []);
}

/** One step the artifact's Director took: the tool, what it was given, and what came back. */
function artifactStepLine(tool: string, args: Record<string, unknown>, run: { ok: boolean; detail: string }): string {
	const given = JSON.stringify(args).slice(0, 800);
	const back = run.detail.replace(/^[a-z0-9_]+:\s*/, "").slice(0, 1200);
	return `- ${tool} ${given} -> ${run.ok ? "" : "FAILED: "}${back}`;
}

let artifactToolBlurbs: Map<string, string> | null = null;

/** What each offered tool does, one short line each: Claude picks by what a tool does, not its name alone. */
async function artifactToolLines(allow: readonly string[]): Promise<string> {
	try {
		if (!artifactToolBlurbs) {
			const { guestToolDescriptors } = await import("./guest-tools");
			artifactToolBlurbs = new Map(
				(await guestToolDescriptors()).map((t) => [t.name, t.description.replace(/\s+/g, " ").split(/(?<=\.)\s/)[0].slice(0, 160)]),
			);
		}
		const blurbs = artifactToolBlurbs;
		const lines = allow.filter((name) => blurbs.has(name)).map((name) => `- ${name}: ${blurbs.get(name)}`);
		return lines.length ? `WHAT EACH TOOL DOES:\n${lines.join("\n")}\n` : "";
	} catch {
		return "";
	}
}

/**
 * The next tool the message still needs in the artifact, with its arguments,
 * or null when it is done (or the next step cannot be worked out: what ran
 * stays, and the reply says what was done).
 */
async function artifactNextStep(
	complete: (step: DirectorCompleteOpts) => Promise<string>,
	opts: ConstrainedTurnOpts,
	allow: readonly string[],
	done: readonly string[],
	ran: readonly LookStep[],
	lookAtTimeline: TimelineReader,
): Promise<{ tool: string; args: Record<string, unknown>; ask?: string } | null> {
	const { note: timeline, gone, words, missing, rest } = await lookAtTimeline();
	const progress = `DONE SO FAR for this message:\n${done.join("\n")}\n\n`;
	try {
		const tool = await completeStructuredWith(complete, {
			...whatIsLeft({
				timeline,
				message: opts.message,
				done,
				tools: allow,
				toolNotes: `${await artifactToolLines(allow)}${ARTIFACT_SLIDESHOW_RULE.trim()}${VOICE_CLONE_RULE}`,
			}),
			systemPrompt: withDirectorLanguage(PICK_SYSTEM),
			temperature: 0,
		});
		if (!tool) return null;
		const inputSchema = await fetchToolInputSchema(tool);
		const fields = await runDirectorMcpTool(tool, { __schema: true });
		const written = await completeStructuredWith(complete, {
			prompt: `${timeline}USER: ${opts.message}\n\n${progress}TOOL: ${tool} (the next part)\nFIELDS:\n${fields.detail}\n${opts.pipelineId ? `pipelineId: ${opts.pipelineId}\n` : ""}Write the arguments as one JSON object. Leave out fields you do not know.`,
			systemPrompt: ARGS_SYSTEM,
			maxTokens: tool === "editor_add_svg" ? 2400 : 600,
			temperature: 0.2,
			schema: inputSchema ? decoderSafeSchema(inputSchema) : { type: "object" },
			validate: (raw) => {
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the arguments must be a JSON object");
				return raw as Record<string, unknown>;
			},
		});
		// Aimed at what an earlier step deleted, or at words it translated: that part is done.
		const meant = tool === "translate" ? translateInPlace(written, opts.request, words) : tool === "editor_edit_clip" ? onTheOthers(written, rest) : written;
		const args = withoutGone(meant, gone);
		if (!args || (tool === "translate" && alreadyTranslated(args, ran))) return null;
		if (opts.pipelineId && args.pipelineId == null && /pipelineId/.test(fields.detail)) args.pipelineId = opts.pipelineId;
		if (tool === "generate_social_meta" && !String(args.queueItemId ?? "").trim()) {
			return { tool, args: await artifactSocialMetaArgs(args, opts.message) };
		}
		return { tool, args, ask: whichClip(missing, tool, args) };
	} catch (err) {
		if (opts.signal?.aborted) throw err;
		return null;
	}
}

/** The same words into the same language again: small models repeat a translation that is on the timeline already. */
function alreadyTranslated(args: Record<string, unknown>, ran: readonly LookStep[]): boolean {
	const asked = (a: Record<string, unknown>) => `${languageCode(a.target)} ${JSON.stringify([a.clipIds, a.text].flat())}`;
	return ran.some((step) => step.tool === "translate" && step.ok && asked(step.args) === asked(args));
}

interface TimelineNote {
	note: string;
	gone: ReadonlySet<string>;
	/** What is written on it, by clip. */
	words: Array<{ id: string; text?: string }>;
	/** A clip the message names by a place that is not there, and those it sets against the ones it names. */
	missing?: ClipsByPlace["missing"];
	rest?: ClipsByPlace["rest"];
}
type TimelineReader = () => Promise<TimelineNote>;
const NO_TIMELINE: TimelineNote = { note: "", gone: new Set(), words: [] };

/**
 * Reads the open project's tracks and clips (ids, kinds, times, text) for the
 * tab Director's steps: the model can then name the clip "that title" means
 * and read the words to translate, as the account's open tool loop does by
 * calling editor_state itself. "The third clip" is counted here, on the
 * timeline the message was written for (clip-places.ts). Each later reading of
 * the same turn is told against the first (timeline-since.ts). The note is
 * empty when no project is open.
 */
function timelineReader(request: string): TimelineReader {
	let asked: TimelineState | undefined;
	return async () => {
		try {
			const run = await runDirectorMcpTool("editor_state", {}, { detailLimit: 8000 });
			const now = run.ok ? (rawToolResult(run) as TimelineState | undefined) : undefined;
			if (!now) return NO_TIMELINE;
			if (!asked || !sameProject(asked, now)) asked = now;
			const { state, gone } = timelineSince(asked, now);
			const text = JSON.stringify(state);
			const { line, ...counted } = clipsByPlace(request, asked, now);
			return {
				note: `TIMELINE (the project open in the editor; use these ids):\n${text.length > 8000 ? `${text.slice(0, 8000)}…` : text}\n${line}\n`,
				gone,
				words: (now.tracks ?? []).flatMap((track) => track.clips ?? []),
				...counted,
			};
		} catch {
			return NO_TIMELINE;
		}
	};
}

/** generate_social_meta for the open video: its words on screen go in, the copy comes back in the reply. */
async function artifactSocialMetaArgs(args: Record<string, unknown>, message: string): Promise<Record<string, unknown>> {
	const words: string[] = [];
	let durationSec = 0;
	try {
		const state = await runDirectorMcpTool("editor_state", {}, { detailLimit: 20000 });
		const raw = state.detail.replace(/^editor_state:\s*/, "");
		for (const m of raw.matchAll(/"text":"((?:[^"\\]|\\.)*)"/g)) words.push(JSON.parse(`"${m[1]}"`));
		const d = raw.match(/"duration":([0-9.]+)/);
		durationSec = d ? Number(d[1]) : 0;
	} catch {
		/* the request alone, then */
	}
	const platforms = Array.isArray(args.platforms) ? args.platforms.map(String) : undefined;
	return {
		inline: true,
		transcript: [words.join("\n"), `Asked for: ${message}`].filter(Boolean).join("\n\n"),
		durationSec,
		...(platforms?.length ? { targetPlatforms: platforms, suggestedPlatform: platforms[0] } : {}),
	};
}

/** What the person reads after a tool ran in the artifact: Claude says it plainly, with any text the tool produced. */
async function artifactToolReply(
	complete: (step: DirectorCompleteOpts) => Promise<string>,
	message: string,
	tool: string,
	detail: string,
	fallback: string,
): Promise<string> {
	try {
		const text = await complete({
			prompt: `USER: ${message}\n\nThe editor ran ${tool}. Its result:\n${detail.slice(0, 4000)}\n\nTell the user in one or two short sentences what was done. If the result holds text they asked for (social copy, a translation, an answer), give that text in full. If a step FAILED, say plainly what could not be done and why, and what they can do instead, as its result says (for a website or feed the browser could not read: the site does not let a browser read it, and the Action Editor desktop app can). Never mention tool names, ids or JSON.`,
			systemPrompt: withDirectorLanguage("You are the AI Director inside Action Editor, telling the user what just happened in their editor."),
			maxTokens: 500,
			temperature: 0.3,
		});
		return withoutToolTalk(text, toolAllowListNow(), fallback) || fallback;
	} catch {
		return fallback;
	}
}

/**
 * A reply with the sentences that name a tool (editor_begin), an id field (pipelineId, "pipeline ID")
 * or a made-up id (local_123) taken out. The prompts already say never to; a small browser model
 * (Qwen 3.5 4B) still did, and told a guest to "pass the pipeline ID to editor_begin" (2026-12-21).
 * When every sentence goes, `fallback` is the reply.
 */
export function withoutToolTalk(text: string, tools: readonly string[], fallback: string): string {
	const names = new Set(tools);
	const internal = (sentence: string) =>
		[...sentence.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)].some((m) => names.has(m[0])) ||
		/\b(pipeline|template|file|group|clip|track|session|queueItem)Ids?\b|\b(pipeline|template|group) IDs?\b|\blocal_[\w-]+|`[a-z]+(_[a-z]+)+`/i.test(sentence);
	// "e.g." and "i.e." do not end a sentence.
	const held = text.trim().replace(/\b(e\.g|i\.e|etc|vs)\./gi, (m) => m.replace(/\./g, "\u2024"));
	const parts = held.match(/[^.!?\n]+(?:[.!?]+|$)\s*|\n+/g) ?? [];
	if (!parts.some(internal)) return text.trim();
	const kept = parts.filter((part) => !internal(part)).join("").replace(/\u2024/g, ".").trim();
	return kept || fallback;
}

function chooseDeckReply(decks: readonly LocalDeck[], message: string): string {
	const choice = chooseDeck({}, message, decks);
	return "reply" in choice ? choice.reply : "";
}

/**
 * A guest's deck import, then the new template opened in this page
 * (editor_open loads it in place: no page load, which the Claude artifact's
 * single page could not follow).
 */
async function runDeckImport(args: Record<string, unknown>, opts: ConstrainedTurnOpts): Promise<DirectorAgentTurn> {
	opts.onStatus?.(`Running ${toolLabelForChat("editor_import_pptx")}…`);
	const result = await runDirectorMcpTool("editor_import_pptx", args);
	const raw = rawToolResult(result) as { templateId?: unknown } | undefined;
	const templateId = typeof raw?.templateId === "string" ? raw.templateId : "";
	if (!result.ok || !templateId) {
		const transcript = clipDirectorTranscript([opts.transcript, result.detail].filter(Boolean).join("\n"));
		return { reply: result.summary, transcript, waiting: true, slideDraft: null };
	}
	opts.onStatus?.(`Running ${toolLabelForChat("editor_open")}…`);
	const opened = await runDirectorMcpTool("editor_open", {
		templateId,
		...(opts.pipelineId ? { pipelineId: opts.pipelineId } : {}),
	});
	const transcript = clipDirectorTranscript([opts.transcript, result.detail, opened.detail].filter(Boolean).join("\n"));
	return { reply: deckImportReply(raw, opened.ok), transcript, waiting: false, slideDraft: null };
}

/** Whether the model answering now is one of this browser's, not the box. */
export function browserModelAnswering(lastTierBrowser: boolean): boolean {
	const choice = getDirectorModelChoice();
	// An account's key is as able as the box. A guest's key keeps the browser's paths: a guest's tools run in the tab.
	if (choice === OWN_KEY_DIRECTOR_ID) return !getEditorHost().director.accountTools;
	return isBrowserDirectorChoice(choice) || lastTierBrowser;
}
