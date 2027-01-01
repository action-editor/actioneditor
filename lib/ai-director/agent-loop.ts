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
import { type Cut, halfOfWhat, partOfTheCut } from "./a-cut";
import { soundAsMeant, wantsMusic } from "./add-sound";
import { afterTheOriginals, asCut, closesGapsAlone, closingUp, cutOut, type Edits, gapsIn, gapsMeant, GONE_WITH_IT, inSeconds, isASound, isFootage, type Row, saysOfTheGap, type Stretch } from "./closing-up";
import { coloursNamed } from "./colour-words";
import { isAllOfIt } from "./all-of-it";
import { captionedClips, captionSteps, forTheCaptions, maybeNotAll, newCaptions, onCaptions, saysItsCaptions } from "./caption-steps";
import { forCaptions } from "./caption-words";
import { namesSomeCaptions, onTheCaptions, stillTheCaptions } from "./captions-there";
import { besides, type ClipsByPlace, clipsByPlace, heldToTheOthers, leftAlone, namedAtAll, notNamed, onTheOthers, onThisClip, putOn, type RunOfClips, runOfClips, speaksOfTheOthers, timeByClips, titlesByClips, titlesInQuotes, whatGoes, whatStayed, worksOn } from "./clip-places";
import { type DirectorClipFile } from "./clip-sources";
import { looksIn, looksNotAskedFor, oneFont, withAWidth } from "./asked-looks";
import { isInThePicture } from "./in-the-picture";
import { lookMissed } from "./look-direction";
import { filesNamedIn } from "./named-files";
import { ordersIn } from "./orders";
import { ordersAnEdit } from "./phrasing";
import { type EditOfAPart, fromAClip, onThePart, onThePieces, partAsked, pieceAt, type Pieces, saysNotWhen, soundAt } from "./part-in-time";
import { partOf, saysATime, saysSomeSeconds, saysTheRest } from "./part-of-time";
import { asksForSeveral, type ClipAsItIs, cutsTimeForAThing, deletesForATime, deletesSomeTime, namesClips, namesSomethingInIt, lookOfTheVideo, ofAnotherKind, onlyAnswer, onlyOn, onTheseClips, isOneEdit, meansTheirSound, takesThemOut, plainForm, type Step, stepByWords, type TimelineClip, type ToolFields, toolByWords, wholeVideo } from "./plain-steps";
import { type OnScreen, pointedAt, saysHere, saysThis, theTitle } from "./pointed-at";
import { asksHowItIs, type ClipDetail, howItIs, howLongEach, presentValues, seenBetween, titlesOverClips, volumeAsMeant } from "./present-values";
import { BrowserAnswersError, completeDirectorPrompt, type DirectorCompleteOpts } from "./director-complete";
import { BUILTIN_AI_ID, getDirectorModelChoice, isBrowserDirectorChoice, resolveDirectorModelChoice } from "./model-choice";
import { OWN_KEY_DIRECTOR_ID } from "../llm/own-keys/uses";
import { backgroundJobsFromDetails } from "./background-jobs";
import { parseDirectorMcpCalls } from "./mcp-lines";
import { ASKED_FOR_ALONE, forbids, laterTools, mayTryAgain, oneUndoStep, onScreenNow, OPEN_VIDEO_TOOLS, soundFiles, type UndoStep, videoOpenHere } from "./open-video";
import {
	asksForOneChange,
	asksOneThingOfIt,
	idsInWords,
	NAMES_AN_ID,
	offeredFor,
	onlyThisPart,
	OPEN_VIDEO_SYSTEM,
	openVideoDesk,
	type ShortIds,
	shortIds,
	WHICH_TOOL,
	whichArguments,
	whetherItGoes,
	whetherItLooksSo,
	whichPlainArguments,
	withoutShortIds,
} from "./open-video-questions";
import { withoutTheEdit } from "./edit-words";
import { asAnOrder } from "./complaints";
import { chooseDeck, deckFieldsNote, deckImportReply, type LocalDeck, localDecksOf } from "./deck-import";
import { type McpToolRun, rawToolResult, runDirectorMcpTool } from "./run-mcp-tool";
import { mergeSlideDraft } from "./slide-deck";
import { ARGS_SYSTEM, PICK_SYSTEM, whatIsLeft } from "./step-questions";
import { withDirectorLanguage } from "./reply-language";
import { type KeptSound, keptClips, playsIn, sparing, without } from "./kept-sound";
import { clipsOfSound, cutsSilences, heardOnlyThen, measuredBy, oneSound, soundOf, soundTrackNamed, soundTracksNamed, soundWanted, trackGoes } from "./sound-words";
import { askedAbout, DELETES, mayWantItGone } from "./stretch-of-time";
import { completeStructuredWith, finishedFields, StructuredOutputError } from "./structured";
import { titleSteps } from "./title-times";
import { sameProject, type TimelineState, timelineSince, withoutGone } from "./timeline-since";
import { asksOfAThing, canSetIt, FOR_FOOTAGE, isOnLetters, otherLength, perhapsLength, perhapsOff, type TakenOff, takenOff, takesAllOffIt, thingThere, toolForIt, whatIsOn, whoHasIt, withoutIt } from "./taken-off";
import { namesAnotherSpeed } from "./told-speed";
import { besideATitle, inLetters, otherLetters, placedBeside, seenInTheVideo, SHOWN_LETTERS, type TitleNow, withoutAllLetters, withoutOldWords } from "./title-words";
import { inOtherLetters, languageCode, plain, translateInPlace } from "./translate-request";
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

/** A question about what is there: "How long is my video?", "What is waiting in my review queue?" */
const AS_IT_IS_SYSTEM = `You are the AI Director inside Action Editor. Answer the question in 1-3 sentences. What stands below is as it is now: take what you say from there, in plain words and seconds, never ids. Do not call tools. Do not claim you changed anything.`;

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
	// Written for the cloud's model: every tool by name is more than this browser's can read.
	const ask = (step: DirectorCompleteOpts) =>
		completeDirectorPrompt({ ...step, cloudOnly: true, signal: opts.signal, onStatus: opts.onStatus });
	let prompt = opts.prompt;
	let transcript = opts.transcript;
	let slideDraft = opts.slideDraft;
	if (!twoStep && directorDesignKind(opts.message)) {
		opts.onStatus?.("Designing…");
		const outline = visibleDirectorReply(
			await ask({
				prompt: buildDirectorDesignPrompt(opts.message),
				systemPrompt: DESIGN_SYSTEM,
				maxTokens: DIRECTOR_DESIGN_TOKENS,
				temperature: DIRECTOR_DESIGN_TEMPERATURE,
			}),
		);
		if (outline) prompt = `DESIGN:\n${outline}\n\n${prompt}`;
	}
	let lastProse = "";
	// Everything the model was shown before it answered: a file id it names must be in here.
	const shown = `${opts.message}\n${prompt}`;
	for (let turn = 0; turn < 4; turn++) {
		if (opts.signal?.aborted) throw new Error("Stopped");
		let text: string;
		try {
			text = await ask({ prompt, systemPrompt: system, maxTokens: DIRECTOR_PICK_TOKENS, temperature: 0.3 });
		} catch (err) {
			// The cloud went away after a part was done: the message is not started again from its beginning.
			if (err instanceof BrowserAnswersError && turn > 0) break;
			throw err;
		}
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

/**
 * The video open in this page, as the note a model answers a question about it from, and its answer with the ids of
 * the note in words. The note is empty when none is open.
 */
export async function openVideoNote(question: string): Promise<{ note: string; inWords: (answer: string) => string }> {
	const ids = tabDirector() ? undefined : shortIds(question);
	if (!ids) return { note: (await timelineReader(question)()).note, inWords: (answer) => answer };
	if (!videoOpenHere()) return { note: "", inWords: (answer) => answer };
	const { note, words, duration } = await timelineReader(question, ids)();
	const told = asksHowItIs(question) || asksOfAThing(question) ? words.filter(({ kind }) => kind === "text" || kind === "media").slice(0, MOST_TOLD) : [];
	const details = await Promise.all(told.map(({ id }) => clipDetail(id)));
	const at = askedAbout(question, duration);
	const over = at ? seenBetween(words, at) : namesClips(question) && words.length <= MOST_TOLD * 2 ? titlesOverClips(words) : "";
	return {
		note: ids.shorten([note, over, howLongEach(question, words), ...told.flatMap(({ id }, i) => (details[i] ? [[`${id}: ${howItIs(details[i])}`, ...whatIsOn(id, details[i])].join(", ")] : []))].filter(Boolean).join("\n")),
		inWords: (answer) => withoutShortIds(idsInWords(withoutShortIds(answer), words, ids.shorten)),
	};
}
/** Clips whose looks a question is told. Each is a line to read. */
const MOST_TOLD = 8;

/** Explain the steps. Walkthroughs stay on screen; this reply does not call tools. */
export async function explainDirectorStep(opts: {
	message: string;
	facts?: string;
	/** The open video (openVideoNote) or the queue (queueNow) as it is: the question is about that, not about how the app works. */
	now?: string;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
}): Promise<string> {
	const facts = [opts.facts, opts.now].map((note) => (note?.trim() ? `\n\n${note.trim()}` : "")).join("");
	return completeDirectorPrompt({
		prompt: opts.message,
		systemPrompt: `${withDirectorLanguage(opts.now ? AS_IT_IS_SYSTEM : SHOW_SYSTEM)}${facts}`,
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
	// An account's with a video open in this page has them too, and sees that video: nothing is left to look up.
	const fixed = tabDirector()
		? [...listed.filter((name) => !artifactLeavesOut(name)), ...ARTIFACT_EXTRA_TOOLS.filter((name) => !listed.includes(name))]
		: videoOpenHere()
			? [...listed.filter((name) => name !== "editor_state"), ...OPEN_VIDEO_TOOLS]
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

/** One schema object per list of names, so the decoders' grammar caches still hit while the list stays the same. */
const pickSchemas = new Map<string, Record<string, unknown>>();
function pickSchemaOf(list: readonly string[]): Record<string, unknown> {
	const key = list.join(",");
	let schema = pickSchemas.get(key);
	if (!schema) {
		if (pickSchemas.size >= 8) pickSchemas.clear();
		schema = toolPickSchemaFor(list);
		pickSchemas.set(key, schema);
	}
	return schema;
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

/** For "a handwritten font" Qwen3 4B wrote down Inter, the one the title had. All of these are in lib/fonts/categories.ts. */
const FONTS_BY_LOOK = "fontFamily — such as Montserrat or Poppins (plain), Bebas Neue or Anton (headlines), Playfair Display or Merriweather (elegant, serif), Caveat or Pacifico (handwritten), Bangers (comic), Roboto Mono (typewriter)";

/** Captions go along with their clips by the app's own step (closing-up.ts): the times of it are not for a small model to work out. */
function withoutRetime(schema: Record<string, unknown> | null, lines: string): ToolFields {
	const { parts: _parts, op, ...others } = (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
	const ops = Array.isArray(op?.enum) ? op.enum.filter((one) => one !== "retime") : [];
	const told = lines.split("\n").filter((line) => !line.startsWith("parts "));
	return { inputSchema: schema && { ...schema, properties: { op: { ...op, enum: ops }, ...others } }, lines: told.join("\n").replace("|retime|", "|") };
}

/**
 * A tool's fields: its schema, and the lines a model reads. Without the id of another editor session, which a small
 * model made up in every second answer: the steps here are for the video open in this page. With a `request`, also
 * without the looks it does not speak of (asked-looks.ts). A guest's are as they were tested, whole.
 */
async function toolFields(tool: string, request?: string): Promise<ToolFields> {
	const [whole, answer] = await Promise.all([fetchToolInputSchema(tool), runDirectorMcpTool(tool, { __schema: true })]);
	const { inputSchema: schema, lines: detail } = tool === "editor_captions_io" ? withoutRetime(whole, answer.detail) : { inputSchema: whole, lines: answer.detail };
	if (tabDirector()) return { inputSchema: schema, lines: detail };
	const out = new Set(["sessionId", ...(request === undefined ? [] : looksNotAskedFor(tool, request))]);
	const properties = Object.fromEntries(Object.entries((schema?.properties ?? {}) as Record<string, unknown>).filter(([name]) => !out.has(name)));
	const lines = detail.split("\n").filter((line, i) => i === 0 || !out.has(/^\w+/.exec(line)?.[0] ?? ""));
	const told = request === undefined ? lines : lines.map((line) => (/^fontFamily\b/.test(line) ? FONTS_BY_LOOK : line));
	return { inputSchema: schema && { ...schema, properties }, lines: told.join("\n") };
}

/**
 * A schema the decoders accept: an object with its properties, no `format` or `$ref` surprises. Where a field
 * takes a listed name or a plugin's "owner/name" (builtInOrRegistered in lib/mcp/tools/editor/shared.ts), the
 * list and the ids the person wrote: nothing ends an "owner" but its slash, and a small model wrote a title's
 * animation as "slide-in-up-1s-ease-out-cubic-bezier-0-0-0-1-1-…" until its answer was cut off (2026-12-30).
 */
export function decoderSafeSchema(schema: Record<string, unknown>, request = ""): Record<string, unknown> {
	const ids = request.match(/(?<![\w./-])[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*(?![\w./-])/g) ?? [];
	const strip = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(strip);
		if (!value || typeof value !== "object") return value;
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
			if (key === "format" || key === "$ref" || key === "default" || key === "examples") continue;
			const listed = key === "anyOf" && Array.isArray(inner) && inner.some((branch) => branch?.pattern) ? inner.find((branch) => branch?.enum) : undefined;
			if (listed) out.enum = [...listed.enum, ...ids];
			else out[key] = strip(inner);
		}
		return out;
	};
	const cleaned = strip(schema) as Record<string, unknown>;
	return { ...cleaned, type: "object" };
}

/**
 * "Haz el título rojo" says what to do with the title, not what it is to read: Qwen3 4B made it red and wrote the
 * whole message on it (2026-12-30).
 */
export function withoutTheOrder(args: Record<string, unknown>, request: string, needed: readonly unknown[] = []): Record<string, unknown> {
	const words = (text: string) => plain(text).match(/[\p{L}\p{M}\p{N}]+/gu)?.join(" ");
	if (typeof args.text !== "string" || needed.includes("text") || words(args.text) !== words(request)) return args;
	const { text: _, ...rest } = args;
	return rest;
}

function anObject(raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("the arguments must be a JSON object");
	return raw as Record<string, unknown>;
}

/**
 * One tool's arguments, written by the model under the tool's own schema. Cut off at its length twice, an answer
 * still counts when it has every field the tool needs: the rest was nothing the person asked for.
 */
async function writeArguments(
	complete: (step: DirectorCompleteOpts) => Promise<string>,
	{ tool, inputSchema, request, prompt, system = ARGS_SYSTEM, refused }: { tool: string; inputSchema: Record<string, unknown> | null; request: string; prompt: string; system?: string; refused?: (args: Record<string, unknown>) => string },
): Promise<Record<string, unknown>> {
	const needed = Array.isArray(inputSchema?.required) ? inputSchema.required : [];
	try {
		const args = await completeStructuredWith(complete, {
			prompt,
			systemPrompt: system,
			// A drawing is its markup, which 600 tokens cut off mid-path.
			maxTokens: tool === "editor_add_svg" ? 2400 : 600,
			temperature: 0.2,
			schema: inputSchema ? decoderSafeSchema(inputSchema, request) : { type: "object" },
			validate: (raw) => {
				const written = anObject(raw);
				const cannotBe = refused?.(written);
				if (cannotBe) throw new Error(cannotBe);
				return written;
			},
		});
		return withoutTheOrder(args, request, needed);
	} catch (err) {
		const written = inputSchema && err instanceof StructuredOutputError ? finishedFields(err.raw) : null;
		if (written && needed.every((field) => written[String(field)] !== undefined) && !refused?.(written)) return written;
		throw err;
	}
}

export interface ConstrainedTurnOpts {
	message: string;
	request: string;
	/** Sounds of the open video that no step may touch: "mute it but keep the music" (kept-sound.ts). */
	keeps?: readonly KeptSound[];
	/** What it says of clips and titles that no step may touch: "but leave the last clip as it is". */
	spares?: readonly string[];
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
	const undoStep = oneUndoStep();
	try {
		return await constrainedTurn(opts, undoStep);
	} finally {
		undoStep.end();
	}
}

async function constrainedTurn(opts: ConstrainedTurnOpts, undoStep: UndoStep): Promise<DirectorAgentTurn> {
	const tab = tabDirector();
	// An account's video open in this page is worked on in the same way (open-video.ts).
	const videoOpen = !tab && videoOpenHere();
	const ids = tab ? undefined : shortIds(opts.request);
	let asked = false;
	const complete = async (step: DirectorCompleteOpts) => {
		asked = true;
		const question = { ...step, ...ids?.question(step) };
		const beginning = desk && question.prompt.startsWith(desk) ? { beginning: desk } : {};
		const answer = await completeDirectorPrompt({ ...question, ...beginning, signal: opts.signal, onStatus: opts.onStatus });
		return ids?.restore(answer) ?? answer;
	};
	// An account comes here for a model in its browser alone.
	const small = !tab || (await browserModelNow());
	// A larger model counts for itself.
	const lookAtTimeline = timelineReader(small ? opts.request : "", ids, opts);
	const read = tab || videoOpen ? await lookAtTimeline() : NO_TIMELINE;
	const { note: timeline, words, missing, rest } = read;
	// A file the message names ("the best moments in interview-169.mp4"): that file only.
	// The person's own words: the message also carries the file list.
	const namedFiles = filesNamedIn(opts.request, opts.files ?? []);
	const namedNote = namedFiles.length
		? `THE MESSAGE NAMES ${namedFiles.length === 1 ? "THIS FILE" : "THESE FILES"} (work on ${namedFiles.length === 1 ? "it" : "them"} only):\n${namedFiles.map((f) => `- ${f.name} (provider: ${f.provider}, fileId: ${f.fileId})`).join("\n")}\n\n`
		: "";
	const notes = `${opts.transcript.trim() ? `NOTES:\n${opts.transcript.trim()}\n\n` : ""}${namedNote}${timeline}`;
	const prior = historyBlock(opts.history);
	let pick: ToolPick;
	let goes: TakenOff | null = null;
	/** The clip is told to look wrong, and nothing else is said. */
	let looks = false;
	opts.onStatus?.("Choosing what to do…");
	const host = getEditorHost();
	const pageTools = !host.director.accountTools;
	// A tool can be switched off between the match and here: only the ones still on are offered.
	const all = toolAllowListNow();
	const offered = opts.offer?.names.filter((name) => all.includes(name)) ?? [];
	/** The orders of an account's message that are still to come: each is asked by itself (orders.ts). */
	const orders = videoOpen && opts.offer?.strength !== "named" ? ordersIn(opts.request) : [];
	while (orders.length > 1 && closesGapsAlone(orders[0]) && !gapsIn(words).length) orders.shift();
	/** What was said before, the latest first: "the second half" is one of what was cut there. */
	const saidBefore = (opts.history ?? []).flatMap(({ role, text }) => (role === "user" && text !== opts.message ? [text] : [])).reverse();
	const first = orders.shift() ?? "";
	const captioned = words.some(({ kind }) => kind === "caption");
	let order = first && stillTheCaptions(first, saidBefore[0], false, captioned);
	const side = videoOpen ? sideMeant(order || opts.request, cutBefore, saidBefore, read) : null;
	if (side === "unclear") return { reply: whichSeconds(read.duration).question, transcript: opts.transcript, waiting: true, slideDraft: null };
	/** The order without the words for that side: the clips of it are known. */
	const request = side?.rest ?? (order || (videoOpen ? stillTheCaptions(opts.request, saidBefore[0], false, captioned) : opts.request));
	const onIt = side ? { ...read, runOf: () => side } : read;
	const nowhere = order && read.lacks ? read.lacks(order) : missing;
	const named = opts.offer?.strength === "named" && offered.length > 0;
	// "Make the title bigger, don't export it yet."
	const allow = named ? offered : videoOpen ? offeredFor(request, all).filter((name) => !forbids(name, opts.request)) : all;
	const desk = videoOpen ? openVideoDesk(all, pluginToolsNote()) : "";
	const opening = `${desk}${notes}${prior ? `${prior}\n` : ""}USER: ${opts.message}\n\n`;
	const begin = `${opening}${order && onlyThisPart(order)}`;
	const closesGaps = videoOpen && closesGapsAlone(request);
	if (closesGaps && !orders.length && !gapsMeant(request, words).length) {
		// None beside the clip that is named, but elsewhere.
		const others = inSeconds(gapsIn(words));
		return { reply: others ? browserAiText("director.gap", { times: others }) : browserAiText("director.noGap"), transcript: opts.transcript, waiting: false, slideDraft: null };
	}
	if (desk && !named && isInThePicture(request, words)) return { reply: browserAiText("director.inThePicture"), transcript: opts.transcript, waiting: true, slideDraft: null };
	const byWords = closesGaps || takesThemOut(side) ? "editor_edit_clip" : desk && !named ? (quietByClips(request, read) ?? toolByWords(request, read.duration, words)) : null;
	const likely = !named && offered.length > 0 ? `The message reads like ${offered.join(" or ")}.\n` : "";
	// The format line names no real tool: with "editor_set_text" there, Qwen 3.5 4B answered "add a
	// new text clip" with editor_set_text on an empty project, twice (2026-12-06).
	if (opts.tool && all.includes(opts.tool)) pick = { tool: opts.tool, question: "" };
	else if (byWords && allow.includes(byWords)) pick = { tool: byWords, question: "" };
	else try {
		const off = desk && !named ? await saidToGo(complete, begin, request, all) : null;
		const look = desk && !named && !off ? await saidToLook(complete, begin, request, all) : null;
		if (off === "same" || look === "same") return { reply: browserAiText("director.welcome"), transcript: opts.transcript, waiting: false, slideDraft: null };
		goes = off;
		looks = look === "change";
		pick = goes ? { tool: toolForIt(goes), question: "" } : looks ? { tool: "editor_set_effects", question: "" } : desk && !named ? await pickTool(complete, begin, allow, likely) : await completeStructuredWith(complete, {
			prompt: named
				? `${begin}${offeredToolsNote(allow)}TOOLS: ${allow.join(", ")}\nPick the one tool that does this, or set tool to null and ask one short question when none of them does what was asked. Reply with JSON only: {"tool":"${allow[0]}","question":null}`
				: `${begin}${pluginToolsNote()}${likely}TOOLS: ${allow.join(", ")}\n${tab ? await artifactToolLines(allow) : ""}${NEW_VIDEO_RULE}${tab ? `${ARTIFACT_SLIDESHOW_RULE}${VOICE_CLONE_RULE}` : ""}${pageTools ? `${LOOK_AT_CANVAS_RULE}${DECK_RULE}` : ""}\nPick the one tool that does this, or set tool to null and ask one short question when ${pageTools ? "a file or the exact edit is missing (a pipeline never is: the tools use the one open in this browser, or make one)" : "a pipeline, a file, or the exact edit is missing"}. Reply with JSON only: {"tool":"<one name from TOOLS>","question":null}`,
			// The question it may ask is shown to the user, so it is in their language.
			systemPrompt: desk ? OPEN_VIDEO_SYSTEM : withDirectorLanguage(PICK_SYSTEM),
			maxTokens: 120,
			temperature: 0.2,
			schema: pickSchemaOf(allow),
			validate: validateToolPickFor(allow),
		});
	} catch (err) {
		if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
		const reply = "I couldn't work out which step that is. Say which video or slide, and what to change.";
		return { reply, transcript: opts.transcript, waiting: true, slideDraft: null };
	}
	const right = desk && !named && !byWords && !goes && !looks && pick.tool ? await forWhatIsThere(request, pick.tool, read) : null;
	if (right && all.includes(right.tool)) [pick, goes] = [{ tool: right.tool, question: "" }, right.goes];
	if (!pick.tool) {
		const whatToChange = videoOpen ? "What should I change in this video?" : "Which video should I work on, and what should change?";
		return { reply: withoutToolTalk(pick.question, allow, whatToChange) || whatToChange, transcript: opts.transcript, waiting: true, slideDraft: null };
	}
	const captions = !desk ? pick.tool : forTheCaptions(pick.tool, request) ? "editor_captions_io" : forCaptions(pick.tool, request);
	let tool = all.includes(captions) ? captions : pick.tool;
	// The person approves and picks the time, on the card of a video that waits for it.
	if (videoOpen && (tool === "queue_approve" || tool === "queue_schedule")) {
		const { publishCardTurn } = await import("./storyboard-flow");
		return (await publishCardTurn(opts, opts.transcript)) ?? { reply: browserAiText("director.nothingWaiting"), transcript: opts.transcript, waiting: false, slideDraft: null };
	}
	// A guest's deck is a file on This computer, named to the model by its id.
	const deckImport = !host.storage.account && tool === "editor_import_pptx";
	const decks = deckImport ? await localDecksNow() : [];
	if (deckImport && decks.length === 0) {
		return { reply: chooseDeckReply(decks, opts.message), transcript: opts.transcript, waiting: true, slideDraft: null };
	}
	const tellNow = desk ? noSuchClip(nowhere, tool) : "";
	if (tellNow) return { reply: tellNow, transcript: opts.transcript, waiting: true, slideDraft: null };
	opts.onStatus?.(`Writing ${toolLabelForChat(tool)}…`);
	const { inputSchema, lines } = await toolFields(tool, desk ? request : undefined);
	const known = `${deckFieldsNote(decks)}${opts.pipelineId && /pipelineId/.test(lines) ? `pipelineId: ${opts.pipelineId}\n` : ""}`;
	let args: Record<string, unknown>;
	let says: string | undefined;
	let ofAPart: boolean | undefined;
	/** The same for the other clips of "every clip". */
	let others: Step[] = [];
	try {
		if (desk) {
			const [first, ...more] = await openVideoSteps(complete, { tool, inputSchema, lines, known, begin, request, timeline: onIt, goes, looks, before: saidBefore[0] });
			if (!first) throw new StructuredOutputError("no step", "");
			[{ tool, args, says, ofAPart }, others] = [first, more];
		} else
			args = await writeArguments(complete, {
				tool,
				inputSchema,
				request: opts.request,
				prompt: `${notes}USER: ${opts.message}\n\nTOOL: ${tool}\nFIELDS:\n${lines}\n${known}Write the arguments as one JSON object. Leave out fields you do not know.`,
			});
	} catch (err) {
		if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
		const reply = err instanceof AsksBack ? err.question : (desk && whichClip(nowhere, tool, { clipId: "" })) || "I couldn't work out the details of that change. Tell me exactly what to change, one thing at a time.";
		return { reply, transcript: opts.transcript, waiting: true, slideDraft: null };
	}
	if (opts.pipelineId && args.pipelineId == null && /pipelineId/.test(lines)) {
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
	if (tool === "translate") args = translateInPlace(args, opts.request, words, read.title);
	// The tab Director has no review queue on our server: social copy is written for the open video.
	if (tab && tool === "generate_social_meta" && !String(args.queueItemId ?? "").trim()) {
		args = await artifactSocialMetaArgs(args, opts.message);
	}
	if (tool === "editor_edit_clip") args = onTheOthers(args, rest);
	if (!desk && tool === "editor_add_sound") args = soundAsMeant(args, request);
	const which = whichClip(nowhere, tool, args);
	if (which) return { reply: which, transcript: opts.transcript, waiting: true, slideDraft: null };
	// A plugin's tool is named with its plugin, every time it runs.
	opts.onStatus?.(`Running ${toolLabelForChat(tool)}…`);
	args = onlyThePersonApproves(args, opts.request, opts.transcript);
	// What each step was given and answered, for the look at the result after the last one.
	const ran: RanStep[] = [];
	const captionsFit: CaptionsFit = { rows: read.words, from: 0, trimmed: new Map() };
	const run = async (name: string, given: Record<string, unknown>) => {
		if (!desk) return runDirectorMcpTool(name, given, { detailLimit: 4000 });
		await undoStep.before(name);
		const lost = await lostOfItsStart(name, given);
		const run = await runOnTheVideo(name, given);
		if (run.ok && lost !== null) captionsFit.trimmed.set(String(given.clipId), (captionsFit.trimmed.get(String(given.clipId)) ?? 0) + lost);
		// "Speed up the first clip, close the gap and speed up the second one": they are right again for what is there now.
		if (run.ok && timesCaptions(name, given)) Object.assign(captionsFit, { rows: (await lookAtTimeline()).words, from: ran.length + 1, trimmed: new Map() });
		await undoStep.after(name);
		return run;
	};
	const result = await run(tool, args);
	const running = turnGoesOnLater(opts, [], result);
	if (running) return running;
	// Refused for the plan, or until the person says yes: that is the answer, as it is written.
	if (!result.ok && (result.upgrade || saysNotApproved(result.summary))) {
		const transcript = clipDirectorTranscript([opts.transcript, result.detail].filter(Boolean).join("\n"));
		return { reply: result.upgrade ? result.summary : MAY_IT_GO_OUT, transcript, waiting: true, slideDraft: null };
	}
	// It goes on until the message is done, as the cloud's tool loop does.
	const done = [artifactStepLine(tool, args, result, says)];
	ran.push({ tool, ok: result.ok, args, detail: result.detail });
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
	/** What stood where before the message changed how long something is. */
	const before = read.words;
	/** What the orders were for: "the rest", "it". */
	const pieces: Pieces = { edited: new Set(), latest: [], from: new Map(), before: saidBefore, ...(side && cutBefore ? { cut: cutBefore } : {}) };
	let piecesNow: string[] = [];
	const ranOn = (step: Pick<Step, "args" | "ofAPart">, { detail }: McpToolRun) => {
		const id = String(step.args.clipId);
		const second = splitOff(step.args, detail);
		if (second) {
			pieces.from.set(second, pieces.from.get(id) ?? id);
			const ordered = order || opts.request;
			if (!step.ofAPart) pieces.cut = { pieces: [...(pieces.cut?.now && pieces.cut.order === ordered ? pieces.cut.pieces : []), { first: id, second }], order: ordered, now: true };
		} else if (step.args.clipId) {
			if (step.ofAPart) pieces.edited.add(id);
			piecesNow.push(id);
		}
	};
	ranOn({ args, ofAPart }, result);
	const wasSo = (run: McpToolRun) => !run.ok && run.detail.includes(NOTHING_CHANGED);
	const asItWas = () => wasSo(last);
	const onTheOtherClips = async (steps: readonly Step[]) => {
		let cut: readonly Row[] | undefined;
		for (const step of steps) {
			// Without its cut the edit would be made on the whole clip.
			if (step.ofAPart && !last.ok && !asItWas()) {
				done.push("- the rest of it -> NOT DONE: the step before it was not done");
				break;
			}
			if (step.at && !cut) cut = (await lookAtTimeline()).words;
			const piece = step.at && pieceAt(step.at, cut ?? []);
			const given = piece ? { ...step.args, clipId: piece.id } : step.args;
			const other = await run(step.tool, given);
			ranOn({ args: given, ofAPart: step.ofAPart }, other);
			done.push(artifactStepLine(step.tool, given, other, step.says));
			ran.push({ tool: step.tool, ok: other.ok, args: given, detail: other.detail, room: step.room });
			// Of several, one may have been like that already.
			if (other.ok ? asItWas() : !(last.ok && wasSo(other))) last = other;
		}
	};
	await onTheOtherClips(others);
	const maxSteps = Math.max(small ? BROWSER_MODEL_MAX_STEPS : ARTIFACT_MAX_STEPS, orders.length + 2);
	/** Every order so far is done to its end: what is left of them need not be asked. */
	let settled = !tab && (looks || (goes ? !ordersAnEdit(goes.rest) : side ? isOneEdit(request) || asksForOneChange(request) : isAllOfIt(request, [{ tool, args, ofAPart }, ...others], read)));
	/** One change that was refused may be tried once more. */
	let mayRetry = !tab;
	let again = !last.ok && mayRetry && mayTryAgain(tool, args) && !asItWas();
	// An account's first step may have opened the video the others are for.
	const goesOn = !tab && videoOpenHere() && (orders.length > 0 || (last.ok ? !settled : again));
	// What an order of its own is offered goes by its own words (artifactNextStep).
	const later = laterTools(toolAllowListNow(), opts.request);
	const stepTools = tab ? allow : goesOn ? [...(orders.length ? later : offeredFor(opts.request, later)), ...ASKED_FOR_ALONE] : [];
	let ask = "";
	let shuts = desk !== "" && saysOfTheGap(opts.request) === "close" && !saysATime(opts.request);
	for (let step = 1; step < maxSteps && stepTools.length; step++) {
		// What was like that already does not keep the next order from being done; what was refused may.
		if (!last.ok && !again && !(asItWas() && orders.length)) break;
		if (last.ok && !orders.length && settled) break;
		const refused = again ? done[done.length - 1] : "";
		if (refused) mayRetry = false;
		else {
			if (order) saidBefore.unshift(order);
			order = stillTheCaptions(orders.shift() ?? "", saidBefore[0], true, captioned);
		}
		if (order && closesGapsAlone(order)) {
			// What a clip that is shorter now says is still heard: its captions leave the gap before it goes.
			await onTheOtherClips((await stillOpen(before, ran, (await lookAtTimeline()).words, "stay", captionsFit)).steps);
			const { words: rows } = await lookAtTimeline();
			await onTheOtherClips(heldTo(opts.keeps, cutOut(gapsMeant(order, rows), rows), rows));
			continue;
		}
		// "It is boring, get rid of it and close the gap": how that is done, the model is not asked. A time in the message is one from before.
		if (shuts && !order && !refused && ran.some(CHANGES_LENGTHS)) {
			shuts = false;
			const { words: rows } = await lookAtTimeline();
			await onTheOtherClips(heldTo(opts.keeps, (await stillOpen(before, ran, rows, "close", captionsFit)).steps, rows));
		}
		if (!refused) [pieces.latest, piecesNow] = [piecesNow, []];
		const next = await artifactNextStep(complete, opts, stepTools, done, ran, lookAtTimeline, desk, order, pieces);
		if (!next) {
			if (order) done.push(`- ${order} -> NOT DONE: it could not be worked out`);
			break;
		}
		// A refused step that is done now may have been all there was to do.
		settled = refused ? isAllOfIt(order || opts.request, [next, ...(next.others ?? [])], read) : settled && (next.settled ?? false);
		if (next.alone) {
			done.push("- approving, posting or generating videos -> NOT DONE: it is done when the person asks for it in a message of its own");
			break;
		}
		ask = next.ask ?? "";
		if (ask) break;
		opts.onStatus?.(`Running ${toolLabelForChat(next.tool)}…`);
		const nextArgs = namedFiles.length ? pinNamedFiles(next.args, namedFiles, schemaFields(await fetchToolInputSchema(next.tool))) : next.args;
		last = await run(next.tool, nextArgs);
		const started = turnGoesOnLater(opts, done, last);
		if (started) return started;
		done.push(artifactStepLine(next.tool, nextArgs, last, next.says));
		ran.push({ tool: next.tool, ok: last.ok, args: nextArgs, detail: last.detail });
		ranOn({ args: nextArgs, ofAPart: next.ofAPart }, last);
		// Refused and then done: the person is told of what was done.
		if (refused && last.ok) done.splice(done.indexOf(refused), 1);
		last = await openMade(last, next.tool);
		await onTheOtherClips(next.others ?? []);
		again = !last.ok && mayRetry && mayTryAgain(next.tool, next.args) && !asItWas();
	}
	if (desk) cutBefore = pieces.cut ? { ...pieces.cut, now: false } : null;
	const gap = desk ? await closeUp(opts.request, before, ran, lookAtTimeline, done, run, captionsFit) : "";
	done.push(...orders.map((left) => `- ${left} -> NOT DONE: ${ask ? "it comes after the question" : "the step before it was not done"}`));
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
	const told = [steps, whatStayed(ran, rest), read.alone?.length ? `So ${read.alone.join(" and ")} stayed as before, as the user wanted.` : ""].filter(Boolean).join("\n");
	const speeds = ran.flatMap((step) => (step.ok && step.tool === "editor_set_speed" && typeof step.args.speed === "number" ? [step.args.speed] : []));
	const inWords = (text: string) => withoutSentences(ids ? idsInWords(withoutShortIds(text), read.words, ids.shorten) : text, (sentence) => namesAnotherSpeed(sentence, speeds) || (Boolean(desk) && tool !== "translate" && inOtherLetters(opts.request, sentence)));
	// What the words alone settled is on the screen: nobody waits for a model to say so. Where a copy went is told.
	// Where a clip was left alone a model told that all of them had changed (Qwen 3.5 4B, 2026-12-31). After "Undo that" it
	// told of the gap that was gone again with the undo (Qwen3 4B, live, 2026-12-31).
	const plainlyDone = desk && (!asked || (last.ok && Boolean(read.alone?.length)) || ran.every(({ tool: one }) => one === "editor_history")) && ran.every(({ ok, args: given }) => ok && given.op !== "duplicate") && !steps.includes("-> NOT DONE") && !steps.includes(GONE_WITH_IT);
	const reply = plainlyDone ? browserAiText("director.done") : await artifactToolReply(complete, opts.request, done.length > 1 ? "these steps" : tool, told, inPlainWords(last.ok ? result : last), desk && opening, inWords);
	return {
		reply: [reply, gap, ask].filter(Boolean).join("\n\n"),
		transcript: clipDirectorTranscript([opts.transcript, steps].filter(Boolean).join("\n")),
		waiting: !last.ok || Boolean(ask),
		slideDraft: null,
	};
}

interface RanStep extends LookStep {
	room?: Step["room"];
}
/** Steps after which clips can lie apart, or over each other. */
const CHANGES_LENGTHS = ({ tool, ok, args }: LookStep) => ok && (tool === "editor_set_speed" || (tool === "editor_edit_clip" && /^(?:delete$|trim)/.test(String(args.op))));

const movesAClip = ({ tool, args, room }: RanStep) => tool === "editor_edit_clip" && args.op === "move" && !room;
const copiesOf = (ran: readonly LookStep[]) =>
	ran.flatMap(({ tool, ok, args, detail }) => {
		const copy = tool === "editor_edit_clip" && args.op === "duplicate" && ok ? /"newClipId":"([^"]+)"/.exec(detail)?.[1] : undefined;
		return copy ? [{ of: String(args.clipId), copy }] : [];
	});
/** The captions are written anew, or went along with their clips. */
const timesCaptions = (tool: string, { op }: Record<string, unknown>) => /^editor_(?:add_captions|captions_from_audio)$/.test(tool) || (tool === "editor_captions_io" && /^(?:import|retime)$/.test(String(op)));
/** What stood where when the captions were last right for it: as the message began, or once they were written or went along. */
interface CaptionsFit {
	rows: readonly Row[];
	/** The first of the steps since. */
	from: number;
	/** The clips that were trimmed since, with the seconds that their beginning lost. */
	trimmed: Map<string, number>;
}

/** What the steps so far left open, or laid over something, and what the captions stand over. */
async function stillOpen(before: readonly Row[], ran: readonly RanStep[], rows: readonly Row[], wanted: "close" | "stay" | null, captions: CaptionsFit) {
	// "Delete the second clip and close the gap": what stood behind it has moved up already.
	const cutsOf = (steps: readonly RanStep[]) => steps.flatMap(({ ok, args, detail, room }) => (ok && (room || args.op === "rippleDeleteRange" || splitOff(args, detail)) ? [{ args, second: splitOff(args, detail), room }] : []));
	const moved = new Set(ran.filter(movesAClip).map(({ args }) => String(args.clipId)));
	// A clip that makes room does not take captions along by itself.
	const said = asCut(captions.rows, cutsOf(ran.slice(captions.from)).filter(({ room }) => !room));
	const edits: Edits = { said, trimmed: captions.trimmed, copies: copiesOf(ran), silent: await silentClips(rows) };
	return closingUp(asCut(before, cutsOf(ran)), rows, moved, wanted === "close" ? "all" : (wanted ?? "ours"), edits);
}

/** The clips that nobody hears, where captions may be of another sound: one whose name does not say that it is music. */
async function silentClips(rows: readonly Row[]): Promise<Set<string>> {
	if (!rows.some(({ kind }) => kind === "caption") || !rows.some((row) => isASound(row) && soundOf(row.name) === null)) return new Set();
	const heard = await Promise.all(rows.filter(isFootage).map(async ({ id }) => ({ id, detail: await clipDetail(id) })));
	return new Set(heard.flatMap(({ id, detail }) => (detail && (detail.volume === 0 || detail.mediaType === "image") ? [id] : [])));
}

/** The seconds of the video that a trim takes off the beginning of a clip. Null: it is no trim of one. */
async function lostOfItsStart(tool: string, { op, clipId, inPoint }: Record<string, unknown>): Promise<number | null> {
	if (tool !== "editor_edit_clip" || op !== "trim") return null;
	const { inPoint: was, startTime, speed, mediaType } = (await clipDetail(String(clipId))) ?? {};
	if (typeof inPoint !== "number") return 0;
	// A picture has no seconds of its own: its in point is where it begins in the video.
	if (mediaType === "image") return inPoint - (Number(startTime) || 0);
	return typeof was === "number" ? (inPoint - was) / (Number(speed) || 1) : null;
}

/** What the steps of a message left open is closed (closing-up.ts). A gap that stays is told in the sentence this answers. */
async function closeUp(
	request: string,
	before: readonly Row[],
	ran: readonly RanStep[],
	lookAtTimeline: TimelineReader,
	done: string[],
	run: (tool: string, args: Record<string, unknown>) => Promise<McpToolRun>,
	captions: CaptionsFit,
): Promise<string> {
	const copies = copiesOf(ran);
	const all = [...ran];
	if (copies.length) {
		const steps = afterTheOriginals(request, copies, (await lookAtTimeline()).words);
		if (!steps) done.push("- the copy lies right over the original, at the same time, on a row of its own -> done");
		for (const { tool, args, says, room } of steps ?? []) {
			const { ok, detail } = await run(tool, args);
			if (!ok) break;
			all.push({ tool, ok, args, detail, room });
			if (says) done.push(`- ${says} -> done`);
		}
	}
	const lengths = ran.some(CHANGES_LENGTHS);
	if (!lengths && !copies.length && !ran.some(movesAClip)) return "";
	const { words: rows, keeps } = await lookAtTimeline();
	const { steps, left: stay } = await stillOpen(before, all, rows, lengths ? saysOfTheGap(request) : "stay", captions);
	for (const { tool, args, says } of heldTo(keeps, steps, rows)) {
		const { ok } = await run(tool, args);
		if (ok && says) done.push(`- ${says} -> done`);
		// A locked track keeps it open.
		if (!ok && args.op === "rippleDeleteRange") {
			stay.push({ start: Number(args.start), end: Number(args.end) });
			break;
		}
	}
	return stay.length ? browserAiText("director.gap", { times: inSeconds(stay) }) : "";
}

/** The turn's end when a step only started its work, with the steps `before` it: the chat waits for the job and goes on then. */
function turnGoesOnLater(opts: ConstrainedTurnOpts, before: readonly string[], run: McpToolRun): DirectorAgentTurn | null {
	const backgroundJobs = backgroundJobsFromDetails([run.detail]);
	if (backgroundJobs.length === 0) return null;
	return {
		reply: "That's running. Ask me anything else — I'll pick it up when it's ready.",
		transcript: clipDirectorTranscript([opts.transcript, ...before, run.detail].filter(Boolean).join("\n")),
		waiting: false,
		backgroundJobs,
		slideDraft: null,
	};
}

/** What a tool answered, for a person: without the tool's name, which "Ran editor_set_text." was all of. */
function inPlainWords({ ok, summary }: McpToolRun): string {
	const said = summary.replace(/^Couldn't run \w+: /, "");
	const short = browserAiText(ok ? "director.done" : "director.failed");
	return withoutToolTalk(said, toolAllowListNow(), short) || short;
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

/** Known before the model writes a step: the first clip that the message names is not there, and this tool works on clips alone. */
const noSuchClip = (missing: ClipsByPlace["missing"], tool: string): string => (/^editor_(?:edit_clip|set_audio|set_speed)$/.test(tool) && missing && !missing.later ? whichClip(missing, tool, { clipId: "" }) : "");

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
function artifactStepLine(tool: string, args: Record<string, unknown>, run: { ok: boolean; detail: string }, says = ""): string {
	const given = says || `${tool} ${JSON.stringify(args).slice(0, 800)}`;
	const back = run.ok && says ? `done${twoParts(args, run.detail)}` : run.detail.replace(/^[a-z0-9_]+:\s*/, "").slice(0, 1200);
	return `- ${given} -> ${run.ok ? "" : "FAILED: "}${back}`;
}

/** The clip after the cut, when the step was a split: "and delete the first part" may come next. */
const splitOff = ({ op }: Record<string, unknown>, detail: string): string => (op === "split" && /"clipIds":\["[^"]+","([^"]+)"/.exec(detail)?.[1]) || "";
function twoParts(args: Record<string, unknown>, detail: string): string {
	const second = splitOff(args, detail);
	return second && `: its first part is ${args.clipId} now, its second part ${second}`;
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

/** "The zoom is annoying": what is to go, when the model says that it is. "same": it is fine as it is. Null: something else. */
async function saidToGo(complete: (step: DirectorCompleteOpts) => Promise<string>, begin: string, request: string, tools: readonly string[]): Promise<TakenOff | "same" | null> {
	const off = perhapsOff(request);
	if (!off || !tools.includes(toolForIt(off))) return null;
	const wants = await oneOf(complete, `${begin}${whetherItGoes(off.what === "box" ? "box behind the text" : off.what === "bars" ? "black bars beside the picture" : off.what)}`, ["none", "other", "same"]);
	return wants === "none" ? off : wants === "same" ? "same" : null;
}

/** The same of a clip that is told to look wrong: whether that is to be put right. */
async function saidToLook(complete: (step: DirectorCompleteOpts) => Promise<string>, begin: string, request: string, tools: readonly string[]): Promise<"change" | "same" | null> {
	const look = tools.includes("editor_set_effects") ? lookMissed(request) : null;
	const wants = look === null ? null : await oneOf(complete, `${begin}${whetherItLooksSo(look)}`, ["change", "same", "other"]);
	return wants === "change" || wants === "same" ? wants : null;
}

/** What the user wants, out of a few words. */
async function oneOf(complete: (step: DirectorCompleteOpts) => Promise<string>, prompt: string, answers: readonly string[]): Promise<string> {
	const { wants } = await completeStructuredWith(complete, {
		prompt,
		systemPrompt: OPEN_VIDEO_SYSTEM,
		maxTokens: 20,
		temperature: 0.2,
		schema: { type: "object", additionalProperties: false, required: ["wants"], properties: { wants: { type: "string", enum: [...answers] } } },
		validate: (raw) => ({ wants: String(anObject(raw).wants) }),
	});
	return wants;
}

/** Which tool does an order about an account's open video, or the question to ask back. */
function pickTool(complete: (step: DirectorCompleteOpts) => Promise<string>, begin: string, allow: readonly string[], likely = ""): Promise<ToolPick> {
	return completeStructuredWith(complete, {
		prompt: `${begin}${likely}${withDirectorLanguage(WHICH_TOOL)}`,
		systemPrompt: OPEN_VIDEO_SYSTEM,
		maxTokens: 120,
		temperature: 0.2,
		schema: pickSchemaOf(allow),
		validate: validateToolPickFor(allow),
	});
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
	desk = "",
	/** The order of the message that is next (orders.ts). Without one the model is asked what is left of it. */
	order = "",
	pieces?: Pieces,
): Promise<(Step & { others?: Step[]; ask?: string; alone?: boolean; settled?: boolean }) | null> {
	const read = await lookAtTimeline();
	const { note: timeline, gone, words, rest } = read;
	const missing = order && read.lacks ? read.lacks(order) : read.missing;
	const progress = `DONE SO FAR for this message:\n${done.join("\n")}\n\n`;
	const request = order || opts.request;
	const begin = `${desk}${timeline}USER: ${opts.message}\n\n${progress}${order && onlyThisPart(order)}`;
	const latest = ran.at(-1);
	// "Slow down the first 5 seconds and speed up the rest" is no part of a cut that was asked for.
	const side = order && pieces && !(pieces.edited.size && saysTheRest(order)) ? sideMeant(order, pieces.cut, pieces.before, read) : null;
	if (side === "unclear") return { tool: "", args: {}, ask: whichSeconds(read.duration).question };
	if (order && isInThePicture(order, words)) return { tool: "", args: {}, ask: browserAiText("director.inThePicture") };
	try {
		const byWords = order && (takesThemOut(side) ? "editor_edit_clip" : (quietByClips(order, read) ?? toolByWords(side?.rest ?? order, read.duration, words)));
		const onAText = latest?.tool === "editor_add_text" || words.some(({ id, kind }) => id === latest?.args.clipId && kind === "text");
		const off = byWords || !order ? null : await saidToGo(complete, begin, side?.rest ?? order, allow);
		const look = byWords || !order || off ? null : await saidToLook(complete, begin, order, allow);
		const goes = off === "same" ? null : off;
		const looks = look === "change";
		const picked = goes ? { tool: toolForIt(goes), question: "" } : looks ? { tool: "editor_set_effects", question: "" } : byWords || !order ? null : await pickTool(complete, begin, offeredFor(order, allow, onAText));
		if (picked && !picked.tool) return { tool: "", args: {}, ask: withoutToolTalk(picked.question, allow, "") || browserAiText("director.failed") };
		const right = picked?.tool && !goes && !looks ? await forWhatIsThere(order, picked.tool, read) : null;
		const chosen = byWords || right?.tool || picked?.tool || await completeStructuredWith(complete, {
			...whatIsLeft({
				timeline,
				message: opts.message,
				done,
				tools: allow,
				toolNotes: desk ? "" : `${await artifactToolLines(allow)}${tabDirector() ? `${ARTIFACT_SLIDESHOW_RULE.trim()}${VOICE_CLONE_RULE}` : ""}`,
				desk,
			}),
			systemPrompt: desk ? OPEN_VIDEO_SYSTEM : withDirectorLanguage(PICK_SYSTEM),
			temperature: 0,
		});
		const tool = !desk || !chosen ? chosen : forTheCaptions(chosen, request) ? "editor_captions_io" : forCaptions(chosen, request);
		if (!tool || (tool !== chosen && !allow.includes(tool))) return null;
		// "Lower the sound in the first half" is done, and that half was cut in two once more: it is all the message asks this tool for.
		if (!order && pieces?.edited.size && ran.some((one) => one.ok && one.tool === tool) && partOf(request)) return null;
		if (!tabDirector() && ASKED_FOR_ALONE.includes(tool)) return { tool, args: {}, alone: true };
		const { inputSchema, lines } = await toolFields(tool, desk ? request : undefined);
		const known = opts.pipelineId && /pipelineId/.test(lines) ? `pipelineId: ${opts.pipelineId}\n` : "";
		if (desk) {
			// "Mute the last clip and remove its captions".
			const on = pieces && order && !side ? (tool === "editor_captions_io" ? (saysItsCaptions(order) ? pieces.latest : null) : onThePieces(tool, order, words, pieces, (text) => read.worksOn?.(text) ?? null)) : null;
			const steps = await openVideoSteps(complete, { tool, inputSchema, lines, known, begin, request: side?.rest ?? request, timeline: side ? { ...read, runOf: () => side } : read, label: order ? tool : `${tool} (the next part)`, on, goes: goes ?? right?.goes, looks, before: pieces?.before[0] });
			const [first, ...others] = steps.flatMap((step) => {
				const args = withoutGone(step.tool === "translate" ? translateInPlace(step.args, opts.request, words, read.title) : step.tool === "editor_edit_clip" ? onTheOthers(step.args, rest) : step.args, gone);
				return !args || (step.tool === "translate" && alreadyTranslated(args, ran)) ? [] : [{ ...step, args }];
			});
			if (!first) return null;
			if (known && first.args.pipelineId == null) first.args.pipelineId = opts.pipelineId;
			return { ...first, others, ask: whichClip(missing, first.tool, first.args), settled: order !== "" && (looks || (goes ? !ordersAnEdit(goes.rest) : on || side ? isOneEdit(side?.rest ?? order) || asksForOneChange(side?.rest ?? order) : isAllOfIt(order, [first, ...others], read))) };
		}
		const written = await writeArguments(complete, {
			tool,
			inputSchema,
			request: opts.request,
			prompt: `${begin}TOOL: ${tool} (the next part)\nFIELDS:\n${lines}\n${known}Write the arguments as one JSON object. Leave out fields you do not know.`,
		});
		// Aimed at what an earlier step deleted, or at words it translated: that part is done.
		const meant = tool === "translate" ? translateInPlace(written, opts.request, words, read.title) : tool === "editor_edit_clip" ? onTheOthers(written, rest) : tool === "editor_add_sound" ? soundAsMeant(written, opts.request) : written;
		const args = withoutGone(meant, gone);
		if (!args || (tool === "translate" && alreadyTranslated(args, ran))) return null;
		if (known && args.pipelineId == null) args.pipelineId = opts.pipelineId;
		if (tool === "generate_social_meta" && !String(args.queueItemId ?? "").trim()) {
			return { tool, args: await artifactSocialMetaArgs(args, opts.message) };
		}
		return { tool, args, ask: whichClip(missing, tool, args) };
	} catch (err) {
		if (opts.signal?.aborted) throw err;
		if (err instanceof AsksBack) return { tool: "", args: {}, ask: err.question };
		// Every answer was for another clip than the one named, which is not there.
		const nowhere = order && err instanceof StructuredOutputError ? whichClip(missing, "editor_edit_clip", {}) : "";
		return nowhere ? { tool: "", args: {}, ask: nowhere } : null;
	}
}

/** The cut that the last message made: the next one may be about a part of it. */
let cutBefore: Cut | null = null;
/** "The second half", "the rest": of what was cut just now, or of a clip that was spoken of. */
const sideMeant = (order: string, cut: Cut | null | undefined, before: readonly string[], { words }: TimelineNote): RunOfClips | "unclear" | null => (cut ? partOfTheCut(order, cut, words) : null) ?? halfOfWhat(order, before, words);

/** The words do not say enough for a step, and this is what the person is asked. */
class AsksBack extends StructuredOutputError {
	constructor(readonly question: string) {
		super("asks back", "");
	}
}

/** "Mute the music on the last clip", "no sound after the first one": what is heard, and when. Null: no clip says when, or its own sound is meant ("the sound of the last clip"). */
function trackByClips(request: string, { words, duration, timeByClips }: TimelineNote) {
	const when = timeByClips?.(request);
	// "I want to hear the music only on the last clip".
	const only = when && when !== "unclear" && heardOnlyThen(when.rest);
	if (!when || (!only && measuredBy(request))) return null;
	const tracks = soundTracksNamed(when === "unclear" ? request : when.rest);
	const track = tracks.join(" and the ");
	if (!track && (when === "unclear" || when.itself || namesSomethingInIt(when.rest))) return null;
	const heard = track ? tracks.flatMap((one) => clipsOfSound(one, words)) : words.filter(({ kind, on = "" }) => kind === "media" && /^(?:video|audio)$/.test(on)).map(({ id }) => id);
	// "On the last clip the music is too loud": without the place it is a complaint like any other.
	const rest = when === "unclear" ? request : (asAnOrder(when.rest) ?? when.rest);
	// "Play the music only on the last clip": it goes quiet everywhere else.
	if (track && only && heard.length) return { heard, when: { ...when, at: besides(when.at, duration) }, rest, quiet: `mute the ${track}` };
	return heard.length ? { heard, when, rest, quiet: !track ? (soundWanted(rest) === 0 ? "mute the sound" : "") : trackGoes(rest) ? `mute the ${track}` : "" } : null;
}
/** "Music for the first 5 seconds", "on the last clip". */
function whenToAdd(request: string, { duration, timeByClips }: TimelineNote): readonly Stretch[] | "unclear" | null {
	const part = partOf(request);
	// "The first 2 seconds of the last clip".
	if (part) return part.ofTheClip && namesClips(part.rest) ? "unclear" : part.within({ start: 0, end: duration });
	const by = timeByClips?.(request);
	return by === "unclear" ? by : (by?.at ?? null);
}
/** "Remove the music from the last clip": it goes quiet there, and a model could delete the whole of it. */
const quietByClips = (request: string, timeline: TimelineNote): string | null => (trackByClips(request, timeline)?.quiet ? "editor_set_audio" : null);
/** The music is cut where such a clip begins and ends, as a person does it. */
function soundByClips(tool: string, request: string, timeline: TimelineNote): EditOfAPart | null {
	const one = tool === "editor_set_audio" ? trackByClips(request, timeline) : null;
	if (one?.when === "unclear") throw whichSeconds(timeline.duration);
	return one ? soundAt(one.quiet || one.rest, timeline.words, one.when.at, one.heard) : null;
}
/**
 * "Mute the music", "lower the voiceover": the clips that are it, on a track of their own. One voice or noise in a
 * clip cannot go alone, and the whole sound of the clip went (2026-12-31).
 */
function soundMeant(request: string, { words, worksOn, keeps = [] }: TimelineNote, ofAPart = false): string[] | null {
	const one = oneSound(request);
	// "Mute the voice from 4 to 6 seconds": all that the clips say there.
	if (one === "sound" && ofAPart) return worksOn?.(request) ?? words.filter(({ kind, on }) => kind === "media" && on !== "audio").map(({ id }) => id);
	const track = one === "sound" ? null : (one ?? soundTrackNamed(request));
	// "The clips are too loud over the music": the music went down (Qwen 3.5 4B, 2026-12-31).
	const than = measuredBy(request);
	if (!one && than && meansTheirSound(than.rest)) return words.filter(({ id, kind }) => kind === "media" && !clipsOfSound(than.track, words).includes(id)).map(({ id }) => id);
	// "Make everything quieter but leave the music", "mute all the clips, not the music": all the others. What is to stay is taken out of them in `heldTo`.
	// Of "mute it" the model reads which one that is.
	if (!one && keeps.some((sound) => sound !== "its") && !saysThis(request) && (!namesSomethingInIt(request) || meansTheirSound(request) || (saysTheRest(request) && !worksOn?.(request)))) return words.filter(({ kind }) => kind === "media").map(({ id }) => id);
	const heard = track && !keeps.includes(track) ? clipsOfSound(track, words) : [];
	const named = worksOn?.(request) ?? [];
	const beside = named.some((id) => words.find((clip) => clip.id === id)?.on !== "audio");
	if (one && (beside || !heard.length)) throw new AsksBack(browserAiText("director.oneSound"));
	return heard.length && !named.length ? heard : null;
}

interface OneOrder extends ToolFields {
	tool: string;
	known: string;
	begin: string;
	request: string;
	timeline: TimelineNote;
	label?: string;
	/** The clips it is for, all of them. */
	on?: readonly string[] | null;
	ofAPart?: boolean;
	/** What is to go, as the model understood a message that only seems to say so. */
	goes?: TakenOff | null;
	/** It tells how a clip looks, and the model understood that this is to be put right. */
	looks?: boolean;
	/** The order or message before it. */
	before?: string;
}
const whichSeconds = (duration: number) => new AsksBack(browserAiText("director.whichSeconds", { length: Number(duration.toFixed(1)) }));

/**
 * The calls that one part of an account's message about its open video comes to: in the plain fields plain-steps.ts
 * has them for the tool, else in the tool's own fields.
 */
async function openVideoSteps(complete: (step: DirectorCompleteOpts) => Promise<string>, given: OneOrder): Promise<Step[]> {
	const { tool, request, timeline } = given;
	const cuts = tool === "editor_edit_clip" && !timeline.worksOn?.(request);
	const run = timeline.runOf?.(request);
	// "Everything after the last clip": nothing is there.
	if (run && !run.ids.length && !(run.stretch && run.stretch.end - run.stretch.start > 0.05)) throw whichSeconds(timeline.duration);
	if (tool === "editor_edit_clip" && !given.on) {
		const titles = titleSteps(request, timeline.duration, timeline.words, { title: timeline.title, several: asksForSeveral(request) });
		if (titles === "when") throw whichSeconds(timeline.duration);
		if (titles === "none") throw new AsksBack(browserAiText("director.noTitleThen"));
		if (titles && !Array.isArray(titles)) throw new AsksBack(browserAiText("director.titleAround", { start: Number(titles.start.toFixed(1)), end: Number(titles.end.toFixed(1)) }));
		if (titles) return titles;
	}
	if (cuts && !cutsSilences(request) && (deletesSomeTime(request) || (DELETES.test(plain(request)) && saysSomeSeconds(request)))) throw whichSeconds(timeline.duration);
	const steps = (await stepsOf(complete, given)).flatMap((step) => onCaptions(step, timeline.words));
	// "Remove 5 seconds from the video": a whole clip is not what is meant.
	if (cuts && deletesForATime(request, steps, timeline.words)) throw whichSeconds(timeline.duration);
	if (steps.some((step) => step.tool === "editor_captions_io" && maybeNotAll(request, step))) throw new AsksBack(browserAiText("director.failed"));
	if (cutsTimeForAThing(request, steps)) throw new AsksBack(browserAiText("director.failed"));
	// "The music is too much on the last clip, take it out there": all of it went (2026-12-31).
	const gone = steps.flatMap(({ args }) => (/^(?:ripple)?delete$/i.test(String(args.op)) ? [args.clipIds, args.clipId].flat() : []));
	if (timeline.words.some(({ id, on }) => on === "audio" && gone.includes(id)) && trackByClips(request, timeline)) throw whichSeconds(timeline.duration);
	return heldTo(timeline.keeps, without(steps, timeline.alone, timeline.words), timeline.words);
}

/** The steps without those on a sound that the message wants to stay. */
function heldTo(keeps: readonly KeptSound[] | undefined, steps: Step[], rows: readonly Row[]): Step[] {
	const held = keeps?.length ? sparing(steps, keeps, rows) : steps;
	if (typeof held === "string") throw new AsksBack(browserAiText(held === "mixed" ? "director.oneSound" : "director.failed"));
	return held;
}

async function stepsOf(complete: (step: DirectorCompleteOpts) => Promise<string>, given: OneOrder): Promise<Step[]> {
	const { tool, inputSchema, lines, known, begin, request, timeline, label = tool } = given;
	const { words, duration } = timeline;
	if (cutsSilences(request)) throw new AsksBack(browserAiText("director.silences"));
	const part = given.on ? null : (partAsked(tool, request, words, duration, (text) => timeline.worksOn?.(text) ?? null) ?? soundByClips(tool, request, timeline) ?? fromAClip(tool, words, timeline.runOf?.(request) ?? null));
	if (part?.ids?.length === 0 || (!part && !given.on && saysNotWhen(tool, request))) {
		// "Mute the cough at 5 seconds" is not told that the whole sound goes there otherwise.
		throw tool === "editor_set_audio" && oneSound(request) ? new AsksBack(browserAiText("director.oneSound")) : whichSeconds(duration);
	}
	if (part) return onThePart(await openVideoSteps(complete, { ...given, request: part.request, on: part.ids, ofAPart: true }), part, words);
	const on = given.on ?? (tool === "editor_set_audio" ? soundMeant(request, timeline, given.ofAPart) : null);
	if (tool === "editor_edit_clip" && closesGapsAlone(request)) return cutOut(gapsMeant(request, words), words);
	if (tool === "editor_captions_io" && onTheCaptions(request)) {
		const named = captionedClips(request, words, given.on ?? [], timeline);
		if (named?.length === 0) throw new AsksBack(browserAiText("director.failed"));
		const those = captionSteps(request, duration, words, named, timeline);
		// "Make the captions bigger", where there are none: the titles are not what is meant.
		if (those === "none" || (looksIn(request).size > 0 && !words.some(({ kind }) => kind === "caption"))) throw new AsksBack(browserAiText("director.noCaptions"));
		if (those === "when") throw whichSeconds(duration);
		if (those) return those;
		// "Make the caption about bread red": all of them would be.
		if (looksIn(request).size > 0 && namesSomeCaptions(request)) throw new AsksBack(browserAiText("director.failed"));
	}
	if (tool === "editor_captions_from_audio" && !namesClips(request)) {
		const alone = timeline.alone ?? [];
		// "Add captions, but not on the first clip".
		if (alone.length) return words.filter(({ id, kind, on }) => kind === "media" && on !== "image" && on !== "background" && !alone.includes(id)).map(({ id }) => ({ tool, args: { clipId: id } }));
		const made = newCaptions(request, duration);
		if (made === "when") throw whichSeconds(duration);
		if (made) return made;
	}
	const said = given.goes ? null : stepByWords(tool, request, duration, words, timeline);
	if (said) return said;
	const off = given.goes ?? takenOff(request) ?? otherLength(request);
	if (off && toolForIt(off) === tool) {
		const title = isOnLetters(off) && !off.several && timeline.title ? [timeline.title] : null;
		const named = on ?? timeline.worksOn?.(request) ?? timeline.worksOn?.(off.rest) ?? (given.goes ? timeline.namesAtAll?.(request) : null) ?? title;
		// "From the seventh clip", of three: the model reads it, and which clip is meant is asked.
		const steps = named || ((off.plain || given.goes) && !off.names) ? await withoutIt(off, named, words, clipDetail) : null;
		if (steps) return steps;
	}
	const letters = tool === "editor_set_text" ? otherLetters(request, words.map(({ text = "" }) => text)) : null;
	/** Its own words, in the letters that are asked for. */
	const inThose = async (clipId: unknown): Promise<Record<string, unknown>> => {
		const text = letters && typeof clipId === "string" ? (await clipDetail(clipId))?.text : undefined;
		return letters && typeof text === "string" ? { text: inLetters(text, letters.letters) } : {};
	};
	if (letters?.alone && asksForOneChange(request)) {
		const texts = words.filter(({ kind }) => kind === "text").map(({ id }) => id);
		const named = timeline.worksOn?.(request)?.filter((id) => texts.includes(id)) ?? [];
		const titles = named.length ? named : texts.length === 1 || asksForSeveral(withoutAllLetters(request)) ? texts : timeline.title ? [timeline.title] : [];
		const steps = await Promise.all(titles.map(async (clipId) => ({ tool, args: { clipId, ...(await inThose(clipId)) }, says: `${clipId} is in ${letters.letters} case now` })));
		if (steps.length && steps.every(({ args }) => "text" in args)) return steps;
	}
	const goes = tool === "editor_edit_clip" ? timeline.goes?.(request) : null;
	if (goes) return [{ tool, args: { op: "delete", clipIds: goes }, says: `deleted ${goes.join(", ")}` }];
	const copied = tool === "editor_edit_clip" ? timeline.goes?.(request, true) : null;
	if (copied) return copied.map((clipId) => ({ tool, args: { op: "duplicate", clipId }, says: `duplicated ${clipId}` }));
	// From one clip to another there is no run of them: "Add a crossfade from the second clip on".
	const run = tool === "editor_set_transition" ? null : timeline.runOf?.(request);
	const those = on ?? (run?.ids.length ? run.ids : null) ?? wholeVideo(tool, request, words);
	// "Every clip except the first": all of the others, and none that is kept.
	const rest = speaksOfTheOthers(request) ? timeline.rest : undefined;
	const have = those ? null : ((await thoseWithIt(tool, request, timeline)) ?? thoseItIsPutOn(tool, request, timeline) ?? titlesThen(tool, request, timeline));
	const all = those ?? (have ? null : lookOfTheVideo(tool, request, words, timeline, given.before));
	const held = (answer: Record<string, unknown>) =>
		have?.sure ? { ...answer, ...(answer.clips ? { clips: have.sure } : have.sure.length === 1 && "clipId" in answer ? { clipId: have.sure[0] } : {}) } : all && answer.clips ? { ...answer, clips: all } : rest && Array.isArray(answer.clips) ? { ...answer, clips: heldToTheOthers(answer.clips, rest, asksForOneChange(request) || /delete/i.test(String(answer.op))) } : answer;
	let doubted = false;
	/** Why a step cannot be: a delete takes nothing that the message does not name. Any other step on another clip than the one it names is asked for once more. */
	const refused = ({ op, clips, clip, clipId, clipIds, from, to }: Record<string, unknown>): string => {
		// `held` puts them right.
		if (on || (have?.sure && (clips || (typeof clipId === "string" && have.sure.length === 1)))) return "";
		const through = op === "deleteTime" ? playsIn(timeline.alone ?? [], Number(from), Number(to), words) : [];
		if (through.length) return `the user wants ${through.map(({ id }) => id).join(" and ")} left alone, and that is a part of this time: "delete" the clips they do not want`;
		const ids = [clips, clip, clipId, clipIds].flat().filter((id): id is string => typeof id === "string" && !timeline.selected?.includes(id));
		const alone = ids.filter((id) => timeline.alone?.includes(id));
		if (alone.length && alone.length === ids.length) return `the user wants ${alone.join(" and ")} left alone`;
		const elsewhere = have && !doubted ? ids.filter((id) => !have.among.includes(id)) : [];
		if (elsewhere.length && have) {
			doubted = true;
			return `what the user speaks of is not on ${elsewhere.join(" or ")}, it is on ${have.among.join(" and ")}`;
		}
		const { others: besides = [], only = [] } = timeline.notNamed?.(request, ids) ?? {};
		// "Mute the last clip and the music" names both.
		const track = besides.length ? soundTrackNamed(request) : null;
		const others = track ? besides.filter((id) => !clipsOfSound(track, words).includes(id)) : besides;
		if (/delete/i.test(String(op))) {
			if (!mayWantItGone(request) && !saysSomeSeconds(request)) return "the user did not ask to delete anything: every clip and title stays";
			// "Remove everything from the last clip but keep the logo".
			if (takesAllOffIt(request)) return "the user wants what was put on the clip gone, and the clip itself stays";
			if (only.length) return `the user does not want ${only.join(" or ")} deleted, only a part of it or something beside it`;
			const stay = [...new Set([...ofAnotherKind(request, ids, words), ...others])];
			return stay.length ? `the user did not name ${stay.join(" or ")}: name only what they want to delete` : "";
		}
		if (!others.length || doubted) return "";
		doubted = true;
		return `the user did not name ${others.join(" or ")}. ${timeline.counted ?? ""}`.trim();
	};
	const form = plainForm(tool, request, words, duration, given.goes, tool === "editor_add_sound" ? whenToAdd(request, timeline) : null);
	// "From this clip into the one after it" is another clip than the one that is named at times.
	const bare = off?.rest || withoutTheEdit(request);
	const meant = on ?? all ?? have?.sure ?? (given.looks ? (timeline.worksOn?.(request) ?? timeline.namesAtAll?.(request)) : tool !== "editor_set_transition" && (isOneEdit(request) || asksForOneChange(request)) ? (timeline.worksOn?.(request) ?? (bare ? timeline.worksOn?.(bare) : null)) : null);
	// "Louder" is counted in percent there.
	const now = form?.fromNow || (!form && tool !== "editor_set_audio") ? await presentValues(tool, words, clipDetail, request, asksForOneChange(request)) : null;
	// "Lower the clips, the music stays", "louder than the music": the music is no clip to choose.
	const than = tool === "editor_set_audio" ? measuredBy(request) : null;
	const kept = new Set([...keptClips([...(timeline.keeps ?? []), ...(than ? [than.track] : [])], words), ...(timeline.alone ?? [])]);
	const choice = meant ?? have?.among ?? (kept.size ? words.filter(({ id }) => !kept.has(id)).map(({ id }) => id) : null);
	if (form) {
		const schema = onlyOn(form.schema, choice);
		const known = onlyAnswer(schema, meant);
		const answer = known && !form.cannotBe?.(known) ? known : await completeStructuredWith(complete, {
			prompt: `${begin}${whichPlainArguments(label, `${form.lines}${now?.line ? `\n${now.line.trim()}` : ""}`)}`,
			systemPrompt: OPEN_VIDEO_SYSTEM,
			maxTokens: 300,
			temperature: 0.2,
			schema,
			validate: (raw) => {
				const written = anObject(raw);
				const cannotBe = form.cannotBe?.(written) || refused(written);
				if (cannotBe) throw new Error(cannotBe);
				return written;
			},
		});
		const nothing = form.asksBack?.(answer);
		if (nothing) throw new AsksBack(browserAiText(nothing));
		const steps = await form.steps(held(answer), clipDetail);
		if (steps?.length) return steps;
	}
	const inFull = tool === "editor_set_text" ? await wordsInFull(words) : new Map<string, string>();
	const fields = onTheseClips(tool, { inputSchema, lines }, words, Boolean(all) || asksForSeveral(request) || (meant?.length ?? 0) > 1);
	const present = form ? "" : (now?.line ?? "");
	const args = oneFont(await writeArguments(complete, {
		tool,
		inputSchema: fields.inputSchema && onlyOn(fields.inputSchema, choice),
		request,
		system: OPEN_VIDEO_SYSTEM,
		// "The ending feels abrupt" was given a "custom" motion: nothing moved, and it was told as done.
		refused: (one) => (tool === "editor_set_motion" && one.motion === "custom" ? '"custom" alone moves nothing: name the knobs, or leave this tool' : refused(one)),
		prompt: `${begin}${whichArguments(label, fields.lines, `${known}${present}${/colou?r|\bfill\b/i.test(fields.lines) ? coloursNamed(request) : ""}${[...inFull].map(([id, text]) => `The whole text of ${id}: ${JSON.stringify(text)}\n`).join("")}`)}`,
	}));
	if (tool === "editor_add_text") {
		const title = timeline.title && besideATitle(request) ? await clipDetail(timeline.title) : null;
		return [{ tool, args: title ? placedBeside(args, request, title, timeline.frame) : seenInTheVideo(args, request, { playhead: timeline.playhead ?? 0, duration, here: saysHere(request) }) }];
	}
	const onScreen = [...words.map(({ text = "" }) => text), ...inFull.values()];
	const corrected = (one: Record<string, unknown>) => (form || !now ? one : now.corrected(one));
	const ofASound = async (one: Record<string, unknown>) =>
		tool === "editor_set_audio" && typeof one.volume === "number" && typeof one.clipId === "string" ? volumeAsMeant(one, request, (await clipDetail(one.clipId))?.volume) : one;
	const ofATitle = async (one: Record<string, unknown>) =>
		tool === "editor_set_text" && typeof one.strokeColor === "string" && typeof one.clipId === "string" ? withAWidth(one, (await clipDetail(one.clipId))?.style, request) : one;
	return Promise.all(fields.each(held(args)).map(async (one) => ({ tool, args: { ...(await ofATitle(await ofASound(corrected(tool === "editor_set_text" ? withoutOldWords(one, request, onScreen) : one)))), ...(await inThose(one.clipId)) } })));
}

/** "Make the titles after the first clip red": those that are there then. */
function titlesThen(tool: string, request: string, { titlesByClips, alone = [] }: TimelineNote): { sure: string[]; among: string[] } | null {
	const ids = titlesByClips?.(request, tool === "editor_set_text")?.ids.filter((id) => !alone.includes(id));
	return ids?.length ? { sure: ids, among: ids } : null;
}
/** "Zoom in on the last clip", "put a blur on it": that clip, for a tool that works on footage alone. The first one got it from a model, and nothing said that another was named. */
function thoseItIsPutOn(tool: string, request: string, { putOn, onThisClip, alone = [] }: TimelineNote): { sure: string[]; among: string[] } | null {
	const ids = (FOR_FOOTAGE.test(tool) || tool === "editor_captions_from_audio") && !(tool === "editor_set_audio" && soundTrackNamed(request)) && asksForOneChange(request) ? (putOn?.(request) ?? onThisClip?.(request))?.filter((id) => !alone.includes(id)) : null;
	return ids?.length ? { sure: ids, among: ids } : null;
}
/** Of a message about something that is there, the clips or titles that have it: `sure` where it is plain which of them. */
async function thoseWithIt(tool: string, request: string, { words, worksOn, namesAtAll, selected, alone = [] }: TimelineNote): Promise<{ sure: string[] | null; among: string[] } | null> {
	const thing = thingThere(request);
	if (!thing?.tools.includes(tool)) return null;
	const having = (await whoHasIt(thing, words, clipDetail)).filter((id) => !alone.includes(id));
	if (!having.length) return null;
	const kinds = new Set(words.filter(({ id }) => having.includes(id)).map(({ kind }) => kind));
	// "The outline of the title on the last clip" names no title.
	const named = (worksOn?.(request) ?? namesAtAll?.(request) ?? []).filter((id) => words.some((row) => row.id === id && kinds.has(row.kind)));
	const both = named.filter((id) => having.includes(id));
	if (named.length) return { sure: both.length ? both : named, among: both.length ? both : named };
	const shown = having.filter((id) => selected?.includes(id));
	return { sure: having.length === 1 || thing.several ? having : shown.length === 1 ? shown : null, among: having };
}
/**
 * The tool for a message about something that is there, where a model picked one that cannot change it: "The zoom is a
 * bit fast for me" was given to the speed of a clip, "I don't like the red outline, make it black" to its colours.
 */
async function forWhatIsThere(request: string, picked: string, { words }: TimelineNote): Promise<{ tool: string; goes: TakenOff | null } | null> {
	if (picked === "editor_set_audio" && wantsMusic(request) && !clipsOfSound("music", words).length) return { tool: "editor_add_sound", goes: null };
	const thing = thingThere(request);
	if (!thing || canSetIt(thing, picked) || !asksOneThingOfIt(request) || !(await whoHasIt(thing, words, clipDetail)).length) return null;
	const goes = thing.what === "zoom" && picked === "editor_set_speed" ? perhapsLength(request) : null;
	return { tool: goes ? toolForIt(goes) : thing.tools[0], goes };
}

/** The texts of which the timeline shows the beginning alone. "Fix the typo in it" would leave no more than that. */
async function wordsInFull(clips: readonly TimelineClip[]): Promise<Map<string, string>> {
	const long = clips.filter(({ kind, text }) => kind === "text" && (text?.length ?? 0) >= SHOWN_LETTERS).slice(0, 4);
	const details = await Promise.all(long.map(({ id }) => clipDetail(id)));
	return new Map(long.flatMap(({ id }, i) => (typeof details[i]?.text === "string" ? [[id, details[i].text.slice(0, 600)] as const] : [])));
}

/** What `editor_get_clip` shows of the fields a tool sets. With any other, whether something changed is not known. */
const SHOWN_BY_THE_CLIP: Readonly<Record<string, RegExp>> = {
	editor_set_text: /./,
	editor_set_audio: /^volume$/,
	editor_set_speed: /^(speed|reversed|affectLinkedAudio)$/,
	editor_set_props: /^(pipPreset|fit|x|y|scale|scaleX|scaleY|rotation|opacity|align|emphasis|emphasisIntensity)$/,
	editor_edit_clip: /^(op|time|inPoint|outPoint)$/,
	editor_set_effects: /^effects$/,
	editor_set_crop: /^(?:reset|x|y|width|height|ratio)$/,
	// "The zoom is too strong" was given the zoom it had.
	editor_set_keyframes: /^(?:keyframes|clear|units|replace)$/,
	// Between two clips. "Give the crossfades more time" set the same one again, and it was told as longer (Qwen3 4B, 2026-12-31).
	editor_set_transition: /^(?:nextClipId|type|duration)$/,
};
const NOTHING_CHANGED = "nothing changed: it was like that already";

/** A step of an account's turn. One that left everything as it was is not told as done: a title went from 48 to 48 for "bigger". */
async function runOnTheVideo(tool: string, args: Record<string, unknown>): Promise<McpToolRun> {
	const { clipId, ...given } = args;
	const shown = SHOWN_BY_THE_CLIP[tool];
	const seen = tool !== "editor_edit_clip" || given.op === "move" || given.op === "trim";
	const cut = tool !== "editor_set_transition" || typeof given.nextClipId === "string";
	const watched = typeof clipId === "string" && shown && seen && cut && Object.keys(given).every((field) => shown.test(field)) ? clipId : "";
	// The effects of a chain that is written again have new ids.
	const asItIs = async () => JSON.stringify(await clipDetail(watched), (name, value) => (name === "id" ? undefined : value));
	const before = watched && (await asItIs());
	const run = await runDirectorMcpTool(tool, args, { detailLimit: 4000 });
	if (!run.ok) return run;
	const answer = rawToolResult(run) as { stepsApplied?: unknown; changed?: unknown; cleared?: unknown } | undefined;
	const same = watched ? before === (await asItIs()) : tool === "editor_history" ? answer?.stepsApplied === 0 : tool === "editor_captions_io" && (answer?.changed === false || answer?.cleared === 0);
	return same ? { ok: false, summary: "", detail: `${tool}: ${tool === "editor_history" ? "nothing changed: there is no step to take back or do again" : NOTHING_CHANGED}` } : run;
}

/** The same words into the same language again: small models repeat a translation that is on the timeline already. */
function alreadyTranslated(args: Record<string, unknown>, ran: readonly LookStep[]): boolean {
	const asked = (a: Record<string, unknown>) => `${languageCode(a.target)} ${JSON.stringify([a.clipIds, a.text].flat())}`;
	return ran.some((step) => step.tool === "translate" && step.ok && asked(step.args) === asked(args));
}

interface TimelineNote {
	/** The sounds that no step may touch, and the clips and titles. */
	keeps?: readonly KeptSound[];
	alone?: readonly string[];
	note: string;
	gone: ReadonlySet<string>;
	/** Its clips, with what is written on them. */
	words: Row[];
	duration: number;
	frame: { width: number; height: number };
	playhead?: number;
	/** What is selected in the editor. "This clip" can be a title. */
	selected?: readonly string[];
	/** The text that "the title" is. */
	title?: string;
	/** A clip the message names by a place that is not there, and those it sets against the ones it names. */
	missing?: ClipsByPlace["missing"];
	rest?: ClipsByPlace["rest"];
	/** "The last clip is video-3", as the model reads it. */
	counted?: string;
	/** `missing`, of one order of the message alone. */
	lacks?: (order: string) => ClipsByPlace["missing"];
	/** All that an order says is to go, when it says nothing else. */
	goes?: (order: string, copied?: boolean) => string[] | null;
	/** Those of a step's clips that an order does not mean, and the ones it works on (clip-places.ts). */
	notNamed?: (order: string, ids: readonly string[]) => ReturnType<typeof notNamed>;
	worksOn?: (order: string) => string[] | null;
	/** Those it names, whatever else it says of them. */
	namesAtAll?: (order: string) => string[] | null;
	/** Those a movement or a look is put on: "zoom in on the last clip". */
	putOn?: (order: string) => string[] | null;
	/** When a sound is meant, where clips say so: "mute the music on the last clip". */
	timeByClips?: (order: string) => ReturnType<typeof timeByClips>;
	/** "Mute this clip": what is selected. */
	onThisClip?: (order: string) => string[] | null;
	/** "The titles after the first clip". */
	titlesByClips?: (order: string, letters?: boolean) => ReturnType<typeof titlesByClips>;
	/** "From the second clip on". */
	runOf?: (order: string) => ReturnType<typeof runOfClips>;
}
type TimelineReader = () => Promise<TimelineNote>;
const NO_TIMELINE: TimelineNote = { note: "", gone: new Set(), words: [], duration: 0, frame: { width: 1080, height: 1920 } };

/** The timeline with the files of its sounds: "the music" is one of them. */
const withNames = (state: TimelineState, files: ReadonlyMap<string, string>): TimelineState =>
	files.size ? { ...state, tracks: state.tracks?.map((track) => ({ ...track, clips: track.clips?.map((clip) => (files.has(clip.id) ? { ...clip, name: files.get(clip.id) } : clip)) })) } : state;

type Detail = ClipDetail & ClipAsItIs & TitleNow;
async function clipDetail(clipId: string): Promise<Detail | null> {
	const run = await runDirectorMcpTool("editor_get_clip", { clipId }, { detailLimit: 200 });
	return run.ok ? ((rawToolResult(run) as Detail | undefined) ?? null) : null;
}

/**
 * Reads the open project's tracks and clips (ids, kinds, times, text) for the
 * tab Director's steps: the model can then name the clip "that title" means
 * and read the words to translate, as the account's open tool loop does by
 * calling editor_state itself. "The third clip" is counted here, on the
 * timeline the message was written for (clip-places.ts). Each later reading of
 * the same turn is told against the first (timeline-since.ts). The note is
 * empty when no project is open. With `ids`, for an account, it names the clips
 * by short ones and says what the message points at (pointed-at.ts).
 */
function timelineReader(request: string, ids?: ShortIds, { keeps, spares = [] }: Pick<ConstrainedTurnOpts, "keeps" | "spares"> = {}): TimelineReader {
	let asked: TimelineState | undefined;
	let screen: OnScreen | undefined;
	return async () => {
		try {
			const run = await runDirectorMcpTool("editor_state", {}, { detailLimit: 8000 });
			const seen = run.ok ? (rawToolResult(run) as TimelineState | undefined) : undefined;
			if (!seen) return NO_TIMELINE;
			const now = ids ? withNames(seen, await soundFiles()) : seen;
			if (!asked || !sameProject(asked, now)) asked = now;
			const { state, gone } = timelineSince(asked, now);
			ids?.learn(now);
			// textClips says again what stands on the tracks.
			// Beside "name", the project's was taken for the title.
			const text = ids ? ids.shorten(JSON.stringify({ project: state.name, ...state, name: undefined, ...(state.tracks ? { textClips: undefined } : {}) })) : JSON.stringify(state);
			const itself = titlesInQuotes(request, asked);
			const { line, ...counted } = clipsByPlace(itself, asked, now);
			const rows = ({ tracks = [] }: TimelineState) => tracks.flatMap(({ id: track, type: on, clips = [] }) => clips.map((clip) => ({ ...clip, track, on })));
			if (ids) screen ??= await onScreenNow();
			// As the message was written: "the title" is still the one that was meant after another is added.
			const pointed = screen ? pointedAt(itself, rows(asked), screen) : "";
			const title = screen && theTitle(itself, rows(asked), screen)?.id;
			const written = asked;
			const plainly = (order: string) => titlesInQuotes(order, written);
			const alone = leftAlone(spares, written, (clause) => screen && theTitle(clause, rows(written), screen)?.id);
			return {
				keeps,
				alone,
				note: `TIMELINE (the project open in the editor; use these ids):\n${text.length > 8000 ? `${text.slice(0, 8000)}…` : text}\n${line}${pointed}${alone.length ? `The user wants ${alone.join(" and ")} left alone.\n` : ""}\n`,
				gone,
				words: rows(now),
				duration: now.duration ?? 0,
				frame: { width: now.width ?? 1080, height: now.height ?? 1920 },
				playhead: screen?.playhead,
				selected: screen?.selected,
				title,
				counted: line.trim(),
				...(ids ? { goes: (order: string, copied = false) => whatGoes(plainly(order), written, title, copied, screen), lacks: (order: string) => clipsByPlace(plainly(order), written, now).missing, notNamed: (order: string, step: readonly string[]) => notNamed(plainly(order), step, written), worksOn: (order: string) => worksOn(plainly(order), written, screen), namesAtAll: (order: string) => namedAtAll(plainly(order), written), putOn: (order: string) => putOn(plainly(order), written), timeByClips: (order: string) => timeByClips(plainly(order), written, screen), titlesByClips: (order: string, letters = false) => titlesByClips(plainly(order), written, letters, screen), onThisClip: (order: string) => (screen ? onThisClip(plainly(order), written, screen) : null), runOf: (order: string) => runOfClips(plainly(order), written) } : {}),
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

const WHAT_WAS_DONE =
	"Tell the user in one or two short sentences what was done. If the result holds text they asked for (social copy, a translation, an answer), give that text in full. If a step FAILED, say plainly what could not be done and why, and what they can do instead, as its result says (for a website or feed the browser could not read: the site does not let a browser read it, and the Action Editor desktop app can). Never mention tool names, ids or JSON.";
/** With room for two sentences Qwen3 4B filled the second: a title it had made red was "centered, bold, and white, as specified". */
const ALL_DONE =
	"Tell the user in one short sentence that what they asked for is done. If the result holds text they asked for (social copy, a translation, an answer), give that text in full. Never mention tool names, ids or JSON.";

/** What the person reads after a tool ran in the artifact: Claude says it plainly, with any text the tool produced. */
async function artifactToolReply(
	complete: (step: DirectorCompleteOpts) => Promise<string>,
	message: string,
	tool: string,
	detail: string,
	fallback: string,
	/** How the questions about an account's open video begin. */
	begin = "",
	/** The reply with its ids in words. */
	inWords = (text: string) => text,
): Promise<string> {
	const role = "You are the AI Director inside Action Editor, telling the user what just happened in their editor.";
	const wentWell = begin && !/-> (?:FAILED|NOT DONE):/.test(detail);
	try {
		const text = await complete({
			prompt: `${begin || `USER: ${message}\n\n`}The editor ran ${tool}. Its result:\n${detail.slice(0, 4000)}\n\n${wentWell ? ALL_DONE : WHAT_WAS_DONE}${begin && withDirectorLanguage("")}`,
			systemPrompt: begin ? OPEN_VIDEO_SYSTEM : withDirectorLanguage(role),
			maxTokens: 500,
			temperature: 0.3,
		});
		return withoutToolTalk(inWords(text), toolAllowListNow(), fallback) || fallback;
	} catch {
		return fallback;
	}
}

/**
 * A reply with the sentences that name a tool (editor_begin), an id field (pipelineId, "pipeline ID"),
 * a made-up id (local_123) or a short one (video-2) taken out. The prompts already say never to; a small browser model
 * (Qwen 3.5 4B) still did, and told a guest to "pass the pipeline ID to editor_begin" (2026-12-21).
 * When every sentence goes, `fallback` is the reply.
 */
export function withoutToolTalk(text: string, tools: readonly string[], fallback: string): string {
	const names = new Set(tools);
	const internal = (sentence: string) =>
		NAMES_AN_ID.test(sentence) ||
		[...sentence.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)].some((m) => names.has(m[0])) ||
		/\b(pipeline|template|file|group|clip|track|session|queueItem)Ids?\b|\b(pipeline|template|group) IDs?\b|\blocal_[\w-]+|`[a-z]+(_[a-z]+)+`/i.test(sentence);
	return withoutSentences(withoutShortIds(text).trim(), internal) || fallback;
}

/** A reply without the sentences that are `wrong`. */
function withoutSentences(text: string, wrong: (sentence: string) => boolean): string {
	// "e.g." and "i.e." do not end a sentence, nor does the dot in "video-2.mp4" and "1.5x".
	const held = text.replace(/\b(?:e\.g|i\.e|etc|vs)\.|\.(?=\w)/gi, (m) => m.replace(/\./g, "\u2024"));
	const parts = (held.match(/[^.!?\n]+(?:[.!?]+|$)\s*|\n+/g) ?? []).map((part) => part.replace(/\u2024/g, "."));
	return parts.some(wrong) ? parts.filter((part) => !wrong(part)).join("").trim() : text;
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
