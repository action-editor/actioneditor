/**
 * The AI Director's router.
 *
 * One message, one path: the storyboard flow for slideshows and anything with
 * a draft open; the open tool loop for Built In AI on the box and for the
 * account's own key; a constrained two-call turn for a browser model. The completion layer lives in
 * `director-complete.ts`, the loop in `agent-loop.ts`, the storyboard in
 * `storyboard-flow.ts`. This module keeps the chat's entry points and
 * re-exports what older callers import from here.
 */

import {
	buildDirectorPrompt,
	buildDirectorSystem,
	clipDirectorTranscript,
	directorAnswerEngine,
	directorPlanInTwoSteps,
	explainDirectorStep,
	localDecksNow,
	openVideoNote,
	pluginToolOfferNow,
	runConstrainedTurn,
	runToolLoop,
} from "./agent-loop";
import { runCanvasLookTurn } from "./canvas-look";
import { asAnOrder } from "./complaints";
import { asksForDeckImport } from "./deck-import";
import { browserAiText, browserAiTexts } from "../i18n/page-text";
import { getEditorHost } from "@/packages/editor-host";
import type { PluginToolMatch } from "../desktop/plugin-tool-match";
import { type DirectorClipFile, workingPipelineId } from "./clip-sources";
import {
	BrowserAnswersError,
	completeDirectorPrompt,
	directorDeckProfile,
	directorToolCatalogText,
	type DirectorCompleteOpts,
} from "./director-complete";
import { detectIntent } from "./intent";
import type { DetectedIntent } from "./storyboard-schema";
import { isBrowserDirectorChoice, resolveDirectorModelChoice } from "./model-choice";
import { type DeckTextSource, wantsNewSlideshow } from "./slide-deck";
import { detectFindRequest, detectLookRequest, runFindTurn, runLookTurn } from "./look";
import { runStoryboardTurn } from "./storyboard-flow";
import { tabDirector } from "./artifact-tools";
import { askedPolitely, inOwnWords, intentByWords, videoOpenHere } from "./open-video";
import { asksAboutTheApp, asksHow, asksSomething } from "./phrasing";
import { asksWhatATitleHas } from "./present-values";
import { queueNow } from "./queue-now";
import { orderAnswered } from "./short-answer";
import { asksForNothing, asksWhatItCan } from "./thanks";
import { runTranslateTurn } from "./translate-turn";
import { filesNamedIn, withoutFileNames } from "./named-files";
import { takeUpgradeNotice } from "./run-mcp-tool";
import { onlyStays, theOrder } from "./what-stays";
import { upgradeFromRequest } from "./entitlement-gate";

/** A tool the turn ran was refused for the plan: put the Upgrade chip on the reply. */
function withUpgradeNotice(turn: DirectorAgentTurn): DirectorAgentTurn {
	if (turn.upgrade) {
		takeUpgradeNotice();
		return turn;
	}
	const refused = takeUpgradeNotice();
	return refused ? { ...turn, upgrade: upgradeFromRequest(refused) } : turn;
}
import type { DirectorAgentTurn } from "./turn";

export {
	completeDirectorPrompt,
	directorDeckProfile,
	directorToolCatalogText,
	ensureDirectorLocalModel,
	setDirectorTurn,
	type DirectorCompleteOpts,
} from "./director-complete";
export {
	BROWSER_TOOL_ALLOW_LIST,
	buildDirectorContinuePrompt,
	buildDirectorDesignPrompt,
	buildDirectorPrompt,
	buildDirectorSystem,
	buildDirectorWritePrompt,
	clipDirectorTranscript,
	decoderSafeSchema,
	DIRECTOR_DESIGN_TEMPERATURE,
	DIRECTOR_DESIGN_TOKENS,
	DIRECTOR_PICK_TOKENS,
	DIRECTOR_WRITE_TOKENS,
	directorAnswerEngine,
	directorDesignKind,
	directorPlanInTwoSteps,
	directorPlanRules,
	directorWaiting,
	explainDirectorStep,
	runConstrainedTurn,
	runToolLoop,
	visibleDirectorReply,
} from "./agent-loop";
export { deckSlidePlanArgs, storyboardCardFromArgs } from "./storyboard-flow";
export type { DirectorAgentTurn, StoryboardCard } from "./turn";

export interface DirectorAgentOpts {
	message: string;
	/** What the user typed, without the file and brand notes. */
	request?: string;
	/** Picked files, or the pipeline's selected Sources. */
	files?: DirectorClipFile[];
	/** Whether the user picked `files` or they were only selected on the pipeline. */
	filesFrom?: "picked" | "pipeline" | "none";
	/** Pages, feed items, documents, or pasted text gathered for this request. */
	texts?: DeckTextSource[];
	pipelineId?: string | null;
	groupId?: string | null;
	history?: Array<{ role: string; text: string }>;
	transcript?: string;
	/** The deck drafted on an earlier turn. slide_plan calls patch it. */
	slideDraft?: Record<string, unknown> | null;
	/** What the app's own help says about the message; with `how`, its walkthroughs and shortcuts too. Read for a question. */
	help?: (how: boolean) => Promise<string>;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
}

/**
 * Where a message that refers to a plugin's or a tool server's tool goes
 * (`offer` is `pluginToolOfferNow`'s answer; null is every other message,
 * which is routed as it always was):
 *
 * - `first`: the message names the tool or its owner, so it is a task for
 *   that tool before the look, the find and the storyboard flows can read it
 *   as theirs ("where does deepwiki say…" is otherwise a search of the media).
 *   Not while a storyboard draft is open: its follow-ups keep their flow.
 * - `task`: once those flows have passed on it, it is a task with the tool on
 *   offer. The question-or-task sort is skipped, since that is what sent
 *   "what does the deepwiki say about X" to a plain answer.
 */
export function pluginOfferRoute(offer: PluginToolMatch | null, draftOpen: boolean): "first" | "task" | null {
	if (!offer || offer.names.length === 0) return null;
	return offer.strength === "named" && !draftOpen ? "first" : "task";
}

/**
 * One message from the chat. Storyboards and their follow-ups never reach a
 * tool-choosing prompt. Everything else goes to the loop on the box, or to the
 * constrained turn when a browser model is answering.
 */
export async function runDirectorAgent(opts: DirectorAgentOpts): Promise<DirectorAgentTurn> {
	const request = opts.request ?? opts.message;
	// A message that refers to a plugin's tool (word matching, no model; null
	// when no plugin tool is switched on). Only a model in this browser takes
	// the short way: the box reads the whole catalog as before.
	const offer = pluginToolOfferNow(request);
	const offerRoute = pluginOfferRoute(offer, Boolean(opts.slideDraft && Array.isArray(opts.slideDraft.slides)));
	const offeredTurn = async () =>
		withUpgradeNotice(
			await runConstrainedTurn({
				message: opts.message,
				request,
				transcript: clipDirectorTranscript(opts.transcript ?? ""),
				history: opts.history,
				pipelineId: opts.pipelineId,
				files: opts.files,
				offer,
				signal: opts.signal,
				onStatus: opts.onStatus,
			}),
		);
	if (offerRoute === "first" && (isBrowserDirectorChoice(await resolveDirectorModelChoice()) || (await directorDeckProfile()) !== "box")) {
		return offeredTurn();
	}
	// "Make a video from my Rutland deck": a guest's deck on This computer is
	// imported, before the storyboard reads it as a new video to plan.
	if (!getEditorHost().storage.account && !(opts.slideDraft && Array.isArray(opts.slideDraft.slides))) {
		const decks = await localDecksNow();
		if (asksForDeckImport(request, decks)) {
			return withUpgradeNotice(
				await runConstrainedTurn({
					message: opts.message,
					request,
					transcript: clipDirectorTranscript(opts.transcript ?? ""),
					history: opts.history,
					pipelineId: opts.pipelineId,
					files: opts.files,
					tool: "editor_import_pptx",
					signal: opts.signal,
					onStatus: opts.onStatus,
				}),
			);
		}
	}
	// "Make a slideshow from my notes": the tab Director builds it with editor_make_slideshow (the
	// Generate Ideas Now designs). Settled here, not left to the pick, which asked about a logo instead.
	if (tabDirector() && !(opts.slideDraft && Array.isArray(opts.slideDraft.slides)) && wantsNewSlideshow(request)) {
		return withUpgradeNotice(
			await runConstrainedTurn({
				message: opts.message,
				request,
				transcript: clipDirectorTranscript(opts.transcript ?? ""),
				history: opts.history,
				pipelineId: opts.pipelineId,
				files: opts.files,
				tool: "editor_make_slideshow",
				signal: opts.signal,
				onStatus: opts.onStatus,
			}),
		);
	}
	// "What is in this video?" goes to the vision model before any flow can
	// read the link as a page to make a video from.
	const look = detectLookRequest(request, opts.files);
	if (look) {
		return withUpgradeNotice(
			await runLookTurn(look, { transcript: clipDirectorTranscript(opts.transcript ?? ""), onStatus: opts.onStatus }),
		);
	}
	// "Find the shot with the coffee cup" or "where does she say free
	// shipping" is a search over the media: the moments come back as a list,
	// with no model call. Pipeline files were not picked, so they scope the
	// search through the pipeline, not as a file list.
	// A file the message names is searched alone, whichever list it came from, and its name is not searched for.
	const named = filesNamedIn(request, opts.files ?? []);
	const picked = named.length ? named : opts.filesFrom === "pipeline" ? [] : (opts.files ?? []);
	const findText = named.length ? withoutFileNames(request, named) : request;
	const found = detectFindRequest(findText, picked);
	const find = found && named.length ? { ...found, scope: "picked" as const, pinned: true } : found;
	if (find) {
		return withUpgradeNotice(
			await runFindTurn(find, {
				transcript: clipDirectorTranscript(opts.transcript ?? ""),
				picked,
				pipelineId: opts.pipelineId ?? workingPipelineId(),
				onStatus: opts.onStatus,
			}),
		);
	}
	// The tab Director (the Claude artifact's, a website guest's) has no slide_plan (a server tool):
	// a slideshow there is the tab's own editor_make_slideshow, which the constrained turn below picks (agent-loop.ts).
	const storyboard = tabDirector() ? null : await runStoryboardTurn({
		message: opts.message,
		request,
		files: opts.files,
		filesFrom: opts.filesFrom,
		texts: opts.texts,
		pipelineId: opts.pipelineId,
		groupId: opts.groupId,
		transcript: opts.transcript,
		slideDraft: opts.slideDraft,
		signal: opts.signal,
		onStatus: opts.onStatus,
	});
	if (storyboard) return withUpgradeNotice(storyboard);

	const transcript = clipDirectorTranscript(opts.transcript ?? "");
	const browserTurn = async (request: string, isAnswer = false): Promise<DirectorAgentTurn> => {
		if (offerRoute) return offeredTurn();
		const lastSaid = opts.history?.filter(({ role }) => role !== "user").at(-1)?.text;
		// "4 to 8", behind "From which second to which second?".
		const answered = !isAnswer && !tabDirector() && videoOpenHere() ? orderAnswered(request, opts.history ?? [], browserAiTexts) : null;
		if (answered === "nothing" || (!tabDirector() && videoOpenHere() && (asksForNothing(request, lastSaid) || onlyStays(request, lastSaid)))) {
			return { reply: browserAiText("director.welcome"), transcript, waiting: false, slideDraft: null };
		}
		if (!isAnswer && !tabDirector() && videoOpenHere() && asksWhatItCan(request)) return { reply: browserAiText("director.whatICan"), transcript, waiting: false, slideDraft: null };
		if (answered === "again") return { reply: lastSaid?.split("\n\n").at(-1) ?? "", transcript, waiting: true, slideDraft: null };
		if (answered) return browserTurn(answered.order, true);
		// Two requests the words alone settle, and that every model tried in a browser got wrong (2026-12-30):
		// "Translate the title into Spanish" and "Does the title cover her face?".
		const settled =
			(await runTranslateTurn(request, { transcript, history: opts.history, onStatus: opts.onStatus })) ??
			(!tabDirector() && videoOpenHere() && asksWhatATitleHas(request) ? null : await runCanvasLookTurn(request, { transcript, onStatus: opts.onStatus }));
		if (settled) return withUpgradeNotice(settled);
		const complete = (step: DirectorCompleteOpts) =>
			completeDirectorPrompt({ ...step, signal: step.signal ?? opts.signal, onStatus: opts.onStatus });
		// "The title is too small" is an order here, and so is "Can you delete the last clip?".
		const { order: wanted, ...stays } = !tabDirector() && videoOpenHere() ? theOrder(asAnOrder(request) ?? askedPolitely(request) ?? request) : { order: request };
		const byWords = tabDirector() ? null : intentByWords(wanted);
		const intent: DetectedIntent = byWords
			? { intent: byWords }
			: await detectIntent(
					wanted,
					{
						transcript: opts.transcript,
						hasFiles: (opts.files?.length ?? 0) > 0,
						hasTextSources: (opts.texts?.length ?? 0) > 0,
						hasPipeline: Boolean(opts.pipelineId),
					},
					complete,
				);
		// A search no pattern caught ("find the moment in my files where …"): the same search, with what the model read as the thing to find.
		const sought = intent.intent === "find" ? (intent.sourceHint ?? "").trim() : "";
		if (sought) {
			return withUpgradeNotice(
				await runFindTurn(
					{ query: sought, visual: false, scope: picked.length ? "picked" : "pipeline" },
					{ transcript, picked, pipelineId: opts.pipelineId ?? workingPipelineId(), onStatus: opts.onStatus },
				),
			);
		}
		// The notes under an account's message are for a new video: what is about the open one goes by its words.
		const aboutOpenVideo = !tabDirector() && videoOpenHere() ? inOwnWords({ ...opts, request: wanted }) : opts.message;
		if (intent.intent === "question" || intent.intent === "help") {
			const how = intent.intent === "help" || asksHow(request) || !asksSomething(request);
			// A question about what a file holds, in the tab Director: its transcript goes with the question.
			let facts = "";
			if (tabDirector()) {
				const [{ asksAboutFiles, filesSayFacts }, { invokeDirectorServerTool }] = await Promise.all([import("./file-facts"), import("./run-mcp-tool")]);
				const about = (named.length ? named : (opts.files ?? [])).filter((f) => f.provider === "Local");
				if (about.length && asksAboutFiles(request, named.length)) facts = await filesSayFacts(about, invokeDirectorServerTool);
			}
			const queue = how || facts ? "" : await queueNow(request, opts.pipelineId);
			const video = how || facts || queue ? null : await openVideoNote(request);
			const reply = await explainDirectorStep({
				message: how ? request : aboutOpenVideo,
				facts: facts || (await opts.help?.(how || asksAboutTheApp(request))),
				now: queue || video?.note,
				signal: opts.signal,
				onStatus: opts.onStatus,
			});
			return { reply: video?.inWords(reply) ?? reply, transcript, waiting: false, slideDraft: null };
		}
		return withUpgradeNotice(
			await runConstrainedTurn({
				message: aboutOpenVideo,
				request: wanted,
				...stays,
				transcript,
				history: opts.history,
				pipelineId: opts.pipelineId,
				files: opts.files,
				signal: opts.signal,
				onStatus: opts.onStatus,
			}),
		);
	};
	// A browser model, or Built In AI answering from this browser after a
	// fallback. The account's own key is a cloud model: it gets the open loop.
	if (isBrowserDirectorChoice(await resolveDirectorModelChoice()) || (await directorDeckProfile()) !== "box") return browserTurn(request);

	const catalog = await directorToolCatalogText();
	const engine = await directorAnswerEngine(opts.signal);
	const twoStep = directorPlanInTwoSteps(engine);
	try {
		const turn = await runToolLoop({
			message: opts.message,
			request,
			transcript,
			slideDraft: opts.slideDraft ?? null,
			system: buildDirectorSystem(twoStep, catalog),
			prompt: buildDirectorPrompt({ message: opts.message, history: opts.history, transcript }),
			twoStep,
			signal: opts.signal,
			onStatus: opts.onStatus,
		});
		// It hands the open plan back, unless it built that.
		return withUpgradeNotice(opts.slideDraft && !turn.slideDraft ? { ...turn, planBuilt: true } : turn);
	} catch (err) {
		// No cloud model for this message, and nothing was run: it is this browser's, from the start.
		if (err instanceof BrowserAnswersError) return browserTurn(request);
		throw err;
	}
}
