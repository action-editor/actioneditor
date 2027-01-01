/**
 * What a message about a signed-in person's open video points at without naming it: "the title" where there are two,
 * "delete this clip", "split it here". The timeline a model reads tells neither what is selected nor where the
 * playhead stands. For "Delete the second clip and make the title red" the second text turned red (Qwen3 4B,
 * 2026-12-30).
 *
 * Pure. agent-loop.ts reads the editor's stores, once a message, and puts the line under the timeline.
 */

import { saysThisClip } from "./clips-on";
import { said } from "./phrasing";
import { readPlaces } from "./place-words";
import { plain } from "./translate-request";

/** What the person has before them. */
export interface OnScreen {
	selected: readonly string[];
	/** In seconds. At 0 it was never moved. */
	playhead: number;
}

interface Clip {
	id: string;
	kind?: string;
	text?: string;
	start?: number;
	duration?: number;
}

const wordsOf = (request: string) => plain(said(request)).replace(/['’]/g, " ");

/** With its article, where a language has them: "a title" is a new one, and "the red title" one of a kind. */
const THE_TITLE =
	/\b(?:the|my|our|this|el|al|del|mi|este|le|du|au|mon|ce|il|lo|mio|questo|o|do|ao|no|meu) (?:title|heading|headline|titulo|encabezado|titre|titolo)\b|शीर्षक|टाइटल|タイトル|見出し|标题|標題/u;
/** Languages without articles: the title is new when it is added. */
const ADDS_ONE = /(?:एक|नया|जोड|लगा|डाल)|追加|入れて|つけて|付けて|加えて|添加|加入|加上|新增|插入|[加写寫]一?[个個]/u;

const PROJECT = "(?:video|clip video|project|reel|short|story|proyecto|projet|progetto|projeto|वीडियो|動画|视频|視頻|影片)";
/** "This video" is the whole of it. */
const THIS_VIDEO = new RegExp(`\\b(?:this|that|este|ese|esta|cette|ce|questo|quel|esse) (?:\\w+ )?${PROJECT}\\b|(?:इस|この|その|[这這]个?個?)\\s*${PROJECT}`, "gu");
const THIS = new RegExp(
	[
		`\\b(?:${[
			// "A title that says …", "This is it" on one.
			"this(?! (?:is|was)\\b)|that(?= (?:\\w+ )?(?:clip|title|text|picture|photo|image|logo|sound|scene|one)\\b|\\W*$)|these|those|selected|highlighted|current",
			"est[eao]s?|es[eao]s?|seleccionad[oa]s?",
			"ce|cet|cette|ces|ceci|ca|selectionnee?s?",
			"quest[oaie]|quel|quell[oaie]|selezionat[oaie]",
			"ess[ea]s?|isto|isso|selecionad[oa]s?",
		].join("|")})\\b`,
		// "Make it bigger", not "Add a title and make it red".
		"^\\W*(?:(?:please|now|then|and|also|ok|can you|could you) )*[a-z]+ (?:it|them)\\b",
		"^\\W*(?:haz|pon|borra|quita|mueve|corta|elimina|cambia|gira|sube|baja|silencia|duplica|divide|acorta|alarga|acelera|ralentiza|metti|rendi|togli|taglia|sposta|ruota|dividi|silenzia|accelera|rallenta)l[oaie]s?\\b",
		"^\\W*\\w+-(?:l[ea]s?|[oa]s?)\\b",
		"यह|इस|उस|चुन|चयनित|これ|この|それ|その|選択|[这這它此]|选中|選中|所选|所選",
	].join("|"),
	"u",
);
/** Italian "qui". "Un titre qui dit Merci" is French, and put a title for the end where the playhead stood (2026-12-30). */
const HERE = /\b(?:here|playhead|aqui|cabezal|ici|qui(?=\W*$| (?:e|un|una|uno|il|lo|la|gli|i|sotto|sopra)\b)|cursor[ei]?|curseur)\b|यहा|प्लेहेड|ここ|再生ヘッド|再生位置|[这這][里裡儿兒]|播放头|播放頭/u;

/** "Mute it", "delete this clip": one that is selected, or that was spoken of. */
export const saysThis = (request: string): boolean => THIS.test(wordsOf(request).replace(THIS_VIDEO, " "));
/** "Add a title here": where the playhead stands. */
export const saysHere = (request: string): boolean => HERE.test(wordsOf(request));

const plays = ({ start = 0, duration = 0 }: Clip, time: number) => time >= start && time < start + duration;
const seconds = (time: number) => `${Number(time.toFixed(2))} s`;
/** More than this at once ("select all") are not written out. */
const MOST_NAMED = 20;

/** Which text "the title" is: the one whose words the message says, the selected one, the one on the canvas, or the first. */
export function theTitle(request: string, clips: readonly Clip[], { selected, playhead }: OnScreen): Clip | undefined {
	const texts = clips.filter(({ kind }) => kind === "text").sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
	if (texts.length < 2) return texts[0];
	// "The second title" is counted by clip-places.ts.
	if (readPlaces(request).named.some(({ kind }) => kind === "title")) return undefined;
	const words = plain(request);
	const quoted = texts.filter(({ text }) => text && words.includes(plain(text)));
	if (quoted.length) return quoted.length === 1 ? quoted[0] : undefined;
	const chosen = texts.filter(({ id }) => selected.includes(id));
	if (chosen.length) return chosen.length === 1 ? chosen[0] : undefined;
	// "Delete the title on this clip": the first of the video was meant for it, on another clip (2026-12-31).
	const under = saysThisClip(request) ? clips.filter(({ id }) => selected.includes(id)) : [];
	const on = texts.filter((text) => under.some((clip) => plays(text, clip.start ?? 0) || plays(clip, text.start ?? 0)));
	if (under.length) return on.length === 1 ? on[0] : undefined;
	const seen = playhead > 0 ? texts.filter((text) => plays(text, playhead)) : [];
	if (seen.length) return seen.length === 1 ? seen[0] : undefined;
	return (texts[1].start ?? 0) - (texts[0].start ?? 0) > 0.01 ? texts[0] : undefined;
}

/** What a translation is for: "this text" is the selected one, and "the title" the same as in every other order. */
export function wordsMeant(request: string, names: readonly string[], clips: readonly Clip[], screen: OnScreen): string[] {
	const words = wordsOf(request).replace(THIS_VIDEO, " ");
	const chosen = clips.filter(({ id, kind }) => kind === "text" && screen.selected.includes(id)).map(({ id }) => id);
	if (chosen.length && THIS.test(words) && names.every((name) => name === "title" || name === "text")) return chosen;
	return names.map((name) => (name === "title" ? (theTitle(request, clips, screen)?.id ?? name) : name));
}

/** For the model, under the timeline. Empty when the message points at nothing. */
export function pointedAt(request: string, clips: readonly Clip[], screen: OnScreen): string {
	const words = wordsOf(request);
	const lines: string[] = [];
	const named = THE_TITLE.test(words) && !ADDS_ONE.test(words) ? theTitle(request, clips, screen) : undefined;
	if (named && clips.filter(({ kind }) => kind === "text").length > 1) lines.push(`The title is ${named.id}.`);
	const here = HERE.test(words);
	if (here || saysThis(request)) {
		const chosen = clips.filter(({ id }) => screen.selected.includes(id)).slice(0, MOST_NAMED);
		const under = clips.filter((clip) => plays(clip, screen.playhead)).slice(0, MOST_NAMED);
		if (chosen.length) lines.push(`The user has selected ${chosen.map(({ id }) => id).join(" and ")}.`);
		if (here || !chosen.length) lines.push(`The playhead is at ${seconds(screen.playhead)}${!chosen.length && under.length ? `, on ${under.map(({ id }) => id).join(" and ")}` : ""}.`);
	}
	return lines.length ? `${lines.join(" ")}\n` : "";
}
