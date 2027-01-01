/**
 * A signed-in person's video, open in this page, for a Director that answers with a model in this browser.
 *
 * The cloud's open loop calls editor_state by itself, so nothing here showed an account's browser model the
 * timeline: it made up a row for a new title, asked for a file that no title needs, and gave the title the
 * brand's green where the message said red. Two models did none of nine plain edits (live, 2026-12-30). With a
 * video open it now reads the timeline and goes on until the message is done, as a guest's does (agent-loop.ts).
 * What is different for an account is in this file.
 */

import { visibleEditorOpen } from "@/lib/mcp/visible-editor";
import { heldEditorSession, isSessionProjectReady } from "@/packages/actioneditor-editor/services/editor-session-realm";
import { ARTIFACT_EXTRA_TOOLS } from "./artifact-tools";
import { captionsToLook } from "./captions-there";
import { type DirectorClipFile, formatDirectorClipFiles } from "./clip-sources";
import { closesGapsAlone } from "./closing-up";
import { couldItBe } from "./could-it-be";
import { detectIntentHeuristic, wantsPipeline } from "./intent";
import { lookMissed } from "./look-direction";
import { asksAboutTheApp, asksElsewhere, ordersAnEdit, politeOrder, politeOrderElsewhere, said } from "./phrasing";
import { readPlaces } from "./place-words";
import type { OnScreen } from "./pointed-at";
import { brandNoteFrom } from "./slide-deck";
import type { Intent } from "./storyboard-schema";
import { perhapsOff, takenOff } from "./taken-off";
import { saidWords } from "./translate-request";
import { turnedRound } from "./turned-round";
import { wishes } from "./wishes";

/** This page has a video to edit: the editor on screen, or a project opened in the page by a step or an AI app. */
export function videoOpenHere(): boolean {
	return visibleEditorOpen() || (heldEditorSession() !== null && isSessionProjectReady());
}

/** What is selected in the editor, and where its playhead stands. */
export async function onScreenNow(): Promise<OnScreen> {
	const [{ useUIStore }, { useTimelineStore }] = await Promise.all([import("@/packages/actioneditor-editor/stores/ui-store"), import("@/packages/actioneditor-editor/stores/timeline-store")]);
	return { selected: useUIStore.getState().getSelectedClipIds(), playhead: useTimelineStore.getState().playheadPosition };
}

/** The files of the clips on tracks for sound: `editor_state` does not tell the music from the voice-over. */
export async function soundFiles(): Promise<ReadonlyMap<string, string>> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const { project, getMediaItem } = useProjectStore.getState();
	const heard = project.timeline.tracks.filter(({ type }) => type === "audio").flatMap(({ clips }) => clips);
	return new Map(heard.flatMap(({ id, mediaId }) => ((name) => (name ? [[id, name.slice(0, 40)] as const] : []))(getMediaItem(mediaId)?.name)));
}

/** What changes the open video at once. A clip that is made first, or a video that is opened, has its own step. */
const CHANGED_AT_ONCE = /^editor_(?:set_|edit_|captions_io$|animate_text$|add_(?:text|shape|svg|marker|track)$)/;

/** The editor keeps its edits on two undo stacks, in order by the millisecond: of two in the same one, undo took the wrong one first. */
const theNextMillisecond = () => new Promise((resolve) => setTimeout(resolve, 2));

export interface UndoStep {
	before(tool: string): Promise<void>;
	after(tool: string): Promise<void>;
	end(): void;
}

/** The two undo stacks, and what was put on them last. */
async function undoStacks() {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const { actionHistory, clipUndoStack } = useProjectStore.getState();
	const [action, edit] = [actionHistory.peekUndo(), clipUndoStack.at(-1)];
	return { actionHistory, last: action && edit ? (edit.timestamp > action.timestamp ? edit : action) : (action ?? edit) };
}

/** The changes of one message are one step to take back: "undo" gave one of three muted clips its sound again. */
export function oneUndoStep(): UndoStep {
	let close: (() => void) | undefined;
	/** What was there before a tool that takes a while (music is uploaded first), and the group it made. The person may edit in the meantime. */
	let [earlier, made]: Array<string | undefined> = [];
	const end = () => {
		close?.();
		close = undefined;
	};
	return {
		before: async (tool) => {
			if (!CHANGED_AT_ONCE.test(tool)) {
				end();
				earlier = (await undoStacks()).last?.groupId;
				return;
			}
			await theNextMillisecond();
			if (close) return;
			const { actionHistory, last } = await undoStacks();
			// "Replace the music": the old one goes in the step that the new one came in.
			actionHistory.beginGroup(undefined, made && last?.groupId === made ? made : undefined);
			close = () => actionHistory.endGroup();
		},
		after: async (tool) => {
			if (CHANGED_AT_ONCE.test(tool)) return;
			const group = (await undoStacks()).last?.groupId;
			made = group === earlier ? undefined : group;
		},
		end,
	};
}

/** A new video, clips of a recording and a post go into a pipeline or come out of one. */
const NEEDS_A_PIPELINE: ReadonlySet<Intent> = new Set(["slideshow", "talking_avatar", "broll_vo", "clip_wrap", "screen_steps", "clip", "publish"]);
const THIS_VIDEO = /\b(the|this|my|our) (\w+ )?(video|clip|reel|short)s?\b/i;

/** "The clip", "each clip", "all my clips", in the languages that write the word this way. */
const A_CLIP_HERE =
	/\b(?:the|this|that|these|those|my|every|each|both|all|other|el|los|este|esta|estos|cada|ambos|otros?|le|les|ce|ces|chaque|mon|mes|autres?|il|i|questo|questi|ogni|altr[io]|o|os|esse|esses|meu|meus) (?:[\p{L}\p{N}]+ ){0,2}clip(?:e?s)?\b/iu;
/** "Which clip is the longest?" */
const ASKS_OF_A_CLIP = /^\W*(?:which|what|who|how|when|where|why|(?:is|are|was|were|does|do|did|has|have)(?:n['’]?t)?)\b.*\bclip\b.*\?\s*$/i;
/** A clip cut out of a recording is a new video. */
const OUT_OF_A_RECORDING =
	/\b(?:best|highlights?|hooks?|viral|moments?|momentos?|momenti|shorts|reels|podcast|interview|entrevista|interviu|intervista|webinar|episode|episodio|episódio|recording|ideas?|liked|mejor(?:es)?|meilleure?s?|miglior[ie]|melhor(?:es)?)\b|\bclip(?:e?s)? (?:from|out of|about|de mi|de mon|del mio|do meu)\b|\b(?:make|create|generate|find|get|pull|extract|crea|genera|crée|génère|cria|gera) (?:me )?(?:the |my |all |los |mis |les |mes |i |os |meus )*clip(?:e?s)?\W*$/iu;

/**
 * "Split the second clip at 9 seconds". By its words that is a clip to be cut out of a recording, which goes into a
 * pipeline: with a video open, the chat asked which one before it did any edit that names a clip (2026-12-30).
 */
function meansAClipHere(request: string): boolean {
	const words = said(request);
	return (A_CLIP_HERE.test(words) || ASKS_OF_A_CLIP.test(words) || readPlaces(request).named.length > 0) && !OUT_OF_A_RECORDING.test(words);
}

/** The message is about the video open in this page: the chat does not ask for a pipeline first. */
export function aboutTheOpenVideo(request: string): boolean {
	if (!videoOpenHere()) return false;
	const intent = detectIntentHeuristic(request)?.intent;
	if (intent === "clip" && meansAClipHere(request)) return true;
	return intent ? !NEEDS_A_PIPELINE.has(intent) : !wantsPipeline(request) || THIS_VIDEO.test(request);
}

const NOT_ON_THE_VIDEO = /\bset ?up\b|\b(?:accounts?|plans?|billing|subscription|password|e-?mail|invoices?|keys?)\b/i;
/** "Write me a script" is answered here; 'Write "Sale" at the top' goes on the video. */
const WRITES_FOR_READING = /^\W*(?:please )?write (?!["“„«「『])(?!.*\b(?:screen|picture|middle|top|bottom|corner|cent(?:er|re)|left|right|(?:on|over|onto) (?:the|this|my) (?:\w+ )?(?:video|clip))\b)/i;

/**
 * A change to the open video, or a question about it, where the words alone say so and `detectIntentHeuristic` does
 * not. The model is not asked what the message is: in a tab that took seven seconds, for "Put a title …", "Make the
 * video square" and everything in another language (2026-12-30).
 */
export function intentByWords(request: string): "edit" | "question" | null {
	if (!aboutTheOpenVideo(request)) return null;
	const sorted = detectIntentHeuristic(request)?.intent;
	// "Which clip is the longest?" has the word of clips to be cut out, and a tool was picked for it.
	if (sorted) return sorted === "clip" && ASKS_OF_A_CLIP.test(said(request)) ? "question" : null;
	if (asksElsewhere(request)) return "question";
	const order = politeOrder(request) ?? request;
	const elsewhere = asksAboutTheApp(order) || NOT_ON_THE_VIDEO.test(said(order)) || WRITES_FOR_READING.test(order);
	return (ordersAnEdit(order) || wishes(order) || closesGapsAlone(order) || lookMissed(order) || takenOff(order) || perhapsOff(order) || captionsToLook(order)) && !elsewhere ? "edit" : null;
}

/** "Can you get rid of the last clip?" as the order it is: its words say all there is to say, and no model is asked. */
export function askedPolitely(request: string): string | null {
	const order = politeOrder(request) ?? couldItBe(request) ?? politeOrderElsewhere(request);
	return order && ordersAnEdit(order) ? order : null;
}

/** Offered with a video open, after the fixed list. A voice is cloned on the Voices page. */
export const OPEN_VIDEO_TOOLS: readonly string[] = [
	"editor_add_voiceover",
	"editor_captions_from_audio",
	"translate",
	...ARTIFACT_EXTRA_TOOLS.filter((name) => name !== "ai_create_cloned_voice"),
];

/** Adds to the open video or changes what is on it, and does nothing else. */
const CHANGES_THE_VIDEO = /^(editor_(add|set|edit)_\w+|editor_animate_text|editor_captions_from_audio|template_component_insert|translate)$/;
const ABOUT_CAPTIONS = /caption|subt[ií]t|sous-?titr|l[eé]gend|sottotitol|didascali|leyenda|कैप्शन|सबटाइटल|उपशीर्षक|字幕|キャプション|テロップ/i;
/** What takes minutes, or writes over what is said and heard, goes on after another step only where the words ask for it. */
const ASKED_FOR_BY: Readonly<Record<string, RegExp>> = {
	editor_export_video: /expor|render|download|書き出|エクスポート|导出|導出|एक्सपोर्ट|निर्यात/i,
	editor_add_voiceover: /voice|narrat|speak|spoken|aloud|\bread\b|voz|narra|locu|voix|\blis\b|lire|voce|leggi|fala|आवाज|वॉइस|बोल|पढ|声|ナレ|読み|喋|しゃべ|話し|配音|旁白|[朗念][读讀]?/i,
	editor_captions_from_audio: ABOUT_CAPTIONS,
	editor_captions_io: ABOUT_CAPTIONS,
};
/** "No captions please" asks for the tool that takes them off. "Don't touch the captions" does not. */
const WANTS_NONE_OF_THEM = new RegExp(
	`(?<!\\p{L})(?:no|without|zero|sin|sans|pas de|plus de|aucuns?|senza|niente|sem|chega de) (?:(?:more|any|the|m[aá]s|los|las|les|i|gli|as|os|pi[uù]|mais|closed|open) )*(?:${ABOUT_CAPTIONS.source})|(?:कोई|बिना) (?:${ABOUT_CAPTIONS.source})|(?:${ABOUT_CAPTIONS.source})[\\p{L}\\p{M}]{0,3} ?(?:नहीं चाहिए|なし|無し|いらない|要らない|不要)|(?:不要|没有|沒有|无|無)(?:任何|再有)?(?:${ABOUT_CAPTIONS.source})`,
	"iu",
);
const stays = (names: string, elsewhere: string) =>
	new RegExp(
		`(?<!\\p{L})(?:keep|leave|save|dej[ae]\\p{L}*|manten\\p{L}*|conserv\\p{L}*|guarda|gard\\p{L}*|laiss\\p{L}*|lascia\\p{L}*|tieni|mantieni|deix\\p{L}*) (?:(?:the|all|only|just|my|our|her|his|their|its|these|those|original|el|la|las|los|solo|su|sus|mi|mis|le|les|l|sa|ses|ma|il|lo|i|gli|o|a|os|as|sua|suas|minha) )*(?:${names})(?!\\p{L})|(?:${elsewhere})[\\p{L}\\p{M}]{0,3} ?(?:को |तो |भी )?(?:रख|रहने|छोड|残|キープ|そのまま)|(?:保留|保持|留下|留着)(?:所有|原来|原來|原有)?的?(?:${elsewhere})`,
		"iu",
	);
/**
 * What makes something new, and the words that leave what is there. "Get rid of the music and keep the voices" had a
 * voice written and put over the video (Qwen 3.5 4B, 2026-12-31).
 */
const IS_THERE: Readonly<Record<string, RegExp>> = {
	editor_add_voiceover: stays("voices?|voice ?-?overs?|narrations?|speech|talking|voz|voces|vozes|narracion|narracao|voix|voc[ei]|narrazione", "आवाज|वॉ[इय]स ?ओवर|वॉइस|声|話し声|ナレーション|人[声聲]|原[声聲]|配音|旁白"),
	editor_captions_from_audio: stays("captions?|subtitles?|subtitulos?|sous[- ]titres?|legendes?|sottotitoli|legendas?", "कैप्शन|सबटाइटल|字幕|キャプション|テロップ"),
};
/** Whether a message, in one of its parts, asks for it: "Make the title bigger, don't export it yet" does not. */
const asksForIt = (name: string, request: string): boolean =>
	(name === "editor_captions_io" && WANTS_NONE_OF_THEM.test(request)) ||
	request.split(/[,.;!?。、，；]|\b(?:but|and|then|pero|y|mais|et|ma|e|mas)\b|(?<![\p{L}\p{M}])(?:और|लेकिन|फिर)(?![\p{L}\p{M}])/iu).some((part) => {
		if (!ASKED_FOR_BY[name].test(part)) return false;
		// "I can't read the captions" asks for bigger ones.
		return turnedRound(part) ? name === "editor_captions_io" && captionsToLook(part) !== null : !IS_THERE[name]?.test(saidWords(part));
	});
/** "Don't export the video yet", and nothing that asks for it. */
export const forbids = (name: string, request: string): boolean => (ASKED_FOR_BY[name]?.test(request) ?? false) && !asksForIt(name, request);

/**
 * What an account's Director may go on with after the first step of a message. A small model asked what is left
 * finds something: that must not be a post to approve or to give a time, or a picture to pay for. Those run as
 * the first step only, picked from the person's own words. An export, a voice-over and captions go on when those words
 * ask for them.
 */
export function laterTools(offered: readonly string[], request: string): readonly string[] {
	return offered.filter((name) => (name in ASKED_FOR_BY ? asksForIt(name, request) : CHANGES_THE_VIDEO.test(name)));
}

/**
 * A change that the editor refused ("clip not found") may be tried once more, with its reason. Not what takes minutes
 * or fails for want of something else, and not a deletion: the second try would be at another clip.
 */
export function mayTryAgain(tool: string, args: Record<string, unknown>): boolean {
	return CHANGES_THE_VIDEO.test(tool) && !/voiceover|captions_from_audio|^translate$/.test(tool) && !/delete/i.test(String(args.op));
}

/**
 * Named by the model as what is left, these are told to the person and not run. Without them on the list, "Make the
 * title red and post it on Instagram" had the project renamed to "Instagram promo" (Qwen3 4B, 2026-12-30).
 */
export const ASKED_FOR_ALONE: readonly string[] = ["queue_approve", "queue_schedule", "generate_run", "pipeline_generate_ai_content"];

const OF_THE_BRAND = /brand|logo|marca|marque|charte|ब्रांड|लोगो|ブランド|ロゴ|品牌|标志|商标/i;

/**
 * A message about the open video in the person's own words, with the files on offer when there are any. The chat
 * also puts notes for a slideshow under each: no file is picked, use the brand on the slides, the pipeline.
 */
export function inOwnWords(opts: {
	request: string;
	message: string;
	files?: DirectorClipFile[];
	filesFrom?: "picked" | "pipeline" | "none";
	pipelineId?: string | null;
}): string {
	const files = opts.files?.length ? formatDirectorClipFiles({ files: opts.files, pipelineId: opts.pipelineId, from: opts.filesFrom ?? "picked" }) : "";
	const brand = OF_THE_BRAND.test(opts.request) ? brandNoteFrom(opts.message.slice(opts.request.length)) : "";
	return [opts.request, files, brand].filter(Boolean).join("\n\n");
}
