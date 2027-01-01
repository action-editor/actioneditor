/**
 * "Cut here", "cut the video in half": where a cut goes, and what a part of something is once it was cut. After "Split
 * the video at 8 seconds and delete the first part" one piece of it went, and after "Cut the last clip in half" and
 * then "Delete the second half" half of the whole video (2026-12-31).
 *
 * Pure. agent-loop.ts knows the cut that was made.
 */

import type { RunOfClips } from "./clip-places";
import type { Row, Stretch } from "./closing-up";
import { shareIn } from "./part-of-time";
import { PLEASE, PLEASE_AFTER } from "./phrasing";
import type { Step, TimelineClip } from "./plain-steps";
import { namesWhatGoes, readPlaces, saysOnly } from "./place-words";
import { rounded } from "./times-said";
import { anyOf, saidWords } from "./translate-request";
import { turnedRound } from "./turned-round";

const A_CLIP_THERE = "(?: (?:it|this|that|the|my|clip|video|footage|shot|el|la|este|le|cette?|ce|il|questo|o|esse|clipe|plan|escena|cena))*";
/** "Cut here", "split it at the playhead", and nothing else. Of the short clips of one row it named the middle one, whatever the playhead showed (Qwen3 4B, 2026-12-30). */
const CUTS_HERE = new RegExp(
	[
		`${PLEASE}(?:cut|split|slice|chop|(?:make|add|put) a (?:cut|split))${A_CLIP_THERE}(?: (?:right|just|exactly))? (?:here|(?:at|on) (?:the )?(?:playhead|cursor)(?: position)?|at (?:this|the current) (?:point|moment|spot|time|position|frame))${PLEASE_AFTER}\\W*$`,
		`${PLEASE}(?:cort[ae]r?l?[oa]?|divid[ea]l?[oa]?|haz un corte)${A_CLIP_THERE}(?: justo)? (?:aqui|en (?:el cabezal|este (?:punto|momento)))${PLEASE_AFTER}\\W*$`,
		`${PLEASE}(?:coupe[rz]?|divise[rz]?|scinde[rz]?|fais une coupe)(?:-l[ea])?${A_CLIP_THERE}(?: juste)? (?:ici|a (?:la tete de lecture|ce (?:point|moment)))${PLEASE_AFTER}\\W*$`,
		`${PLEASE}(?:taglia(?:l[oa])?|dividi(?:l[oa])?|fai un taglio)${A_CLIP_THERE}(?: proprio)? (?:qu[ia]|alla testina|in questo (?:punto|momento))${PLEASE_AFTER}\\W*$`,
		`${PLEASE}(?:cort[ae]|divid[ae]|faca um corte)${A_CLIP_THERE}(?: bem)? (?:aqui|neste (?:ponto|momento))${PLEASE_AFTER}\\W*$`,
		"^(?:(?:इस|क्लिप|वीडियो|को) )*यहा\\S* (?:(?:से|पर|क्लिप|वीडियो|इसे|को) )*(?:काट|स्प्लिट|विभाजित)\\S*(?: \\S+){0,2}$",
		"^(?:ここ|この位置|再生ヘッド(?:の位置)?|再生位置)で(?:(?:この)?(?:クリップ|動画)を)?(?:切っ?|カット|分割)(?:して|し|る|て)?(?:ください|下さい|くれ|ほしい|欲しい|ね|よ)?\\W*$",
		"^(?:请|請|帮我|幫我)?(?:把(?:这个)?(?:片段|视频|它))?[在从從]?(?:[这這](?:里|裡|儿|兒)|此[处處]|播放头|播放頭)(?:[处處]|[这這]里)?(?:切|剪|分割)(?:开|開|一刀|割|断|斷|一下)?吧?\\W*$",
	].join("|"),
	"u",
);

const A_VIDEO = anyOf("video|reel|movie|film|timeline|pelicula|montage", "वीडियो|動画|ビデオ|映像|视频|視頻|影片");
/** "Cut it in half", "split the clip in the middle": the model wrote where it begins (2026-12-30). */
export const IN_HALF = anyOf(
	"in(?:to)? half|in(?:to)? halves|in(?:to)? (?:two|2)(?: (?:\\w+ )?(?:halves|parts|pieces))?|(?:in|down|through|at) the middle|halfway",
	"(?:por|a|en) la mitad|en (?:dos|2)(?: partes| mitades)?|por el medio|en (?:el )?medio",
	"en (?:deux|2)(?: parties| moities)?|au milieu|par le milieu",
	"a meta|in (?:due|2)(?: parti)?|nel mezzo",
	"(?:ao|no|pelo) meio|(?:na|pela) metade|em (?:dois|duas|2)(?: partes)?",
	"आध|बीच (?:से|में)|(?:दो|2) (?:हिस्स|भाग|टुकड़)|半分|真ん中|(?:2|二)つに|一半|[两兩2二](?:半|段|部分)|中[间間]|[对對]半",
);
const CUTS = anyOf(
	"cut|split|slice|chop|divide|break",
	"cort[ae]r?l?[oa]?|divid[aei]r?l?[oa]?|part[ea]l?[oa]?|separ[ae]",
	"coupe[rz]?|divise[rz]?|scinde[rz]?|separe[rz]?",
	"taglia(?:l[oa])?|spezza",
	"काट|स्प्लिट|विभाजित|बांट|बाँट|切|カット|分割|分け|剪|分成|分为|分為",
);
/** All that "Cut the video in half" says. */
const HALVES_THE_VIDEO = new RegExp(
	`(?:काट|स्प्लिट|विभाजित|बांट|बाँट|आध|(?:दो|2) (?:हिस्स|भाग|टुकड))\\S*|${CUTS.source}|${A_VIDEO.source}|${IN_HALF.source}|\\b(?:exactly|equal|right|two|2|up|apart|this|my|our|whole|entire|este|mi|cette|ma|questo|mio|meu|exactamente|justo|exactement|esattamente|exatamente)\\b|(?:टुकड|हिस्स|भाग)\\S*|पूरे|इस|मेरे|दो|में|से|को|बराबर|(?:दो|दे|दीजिए)(?![\\p{L}\\p{M}])|この|ちょうど|して|しま|てくれ|って|成|为|為|开|開|整个|整個|这个|這個|正|处|處|从|從|在|剪|切`,
	"gu",
);
const halvesTheVideo = (request: string): boolean => {
	const words = saidWords(request);
	// "半分にカット" makes it half as long, too.
	return CUTS.test(words) && A_VIDEO.test(words) && IN_HALF.test(words) && !/半分にカット/.test(words) && saysOnly(request, HALVES_THE_VIDEO);
};

/** The words say where. */
export const cutsAsSaid = (request: string): boolean => (CUTS_HERE.test(saidWords(request)) || halvesTheVideo(request)) && !turnedRound(request);

const span = ({ start = 0, duration = 0 }: TimelineClip): Stretch => ({ start, end: start + duration });
/** The cut the playhead shows: through what is selected there, else through the one clip that plays there. "Cut the video in half" is in its middle, wherever a clip has its own. */
export function cutByWords(request: string, clips: ReadonlyArray<TimelineClip & { on?: string }>, { playhead = 0, selected = [], duration = 0 }: { playhead?: number; selected?: readonly string[]; duration?: number }): Step | null {
	if (!cutsAsSaid(request)) return null;
	const here = CUTS_HERE.test(saidWords(request));
	const time = rounded(here ? playhead : duration / 2);
	const there = clips.filter((clip) => time > span(clip).start + 0.01 && time < span(clip).end - 0.01);
	const chosen = here ? there.filter(({ id }) => selected.includes(id)) : [];
	const [one, another] = chosen.length ? chosen : there.filter(({ kind, on }) => kind === "media" && on !== "audio");
	return one && !another ? { tool: "editor_edit_clip", args: { op: "split", clipId: one.id, time }, says: `split ${one.id} at ${time} s` } : null;
}

/** A cut that was made, and the order for it. */
export interface Cut {
	/** Each clip that was cut, and the new one behind its cut. */
	pieces: ReadonlyArray<{ first: string; second: string }>;
	order: string;
	/** By this message: nobody has touched the pieces since. */
	now?: boolean;
}

const OF_IT = " (?:of|from|del?|du|della|di|do|da) (?:it|that|this|(?:(?:the|that|this|el|ese|este|ce|cette|la|quella|questa|o|esse|este) )?(?:clips?|clipes?))";
const OF_THE_VIDEO = " (?:of|from|del?|de la|della?|do) (?:(?:the|that|this|my) )?video";
const part = (latin: readonly string[], elsewhere: readonly string[]) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${latin.join("|")})(?:${OF_IT}|(?<video>${OF_THE_VIDEO}))?(?![\\p{L}\\p{N}])|(?:(?:उस |इस )?क्लिप (?:का|के|की) |(?:その|この)?クリップの|[这這那]?[个個]?片段的?)?(?:${elsewhere.join("|")})`, "u");
const EN = "(?:part|half|piece|portion|bit|section|segment|side)";
const ES = "(?:parte|mitad|trozo|pedazo)";
const FR = "(?:partie|moitie|morceau|bout)";
const IT = "(?:parte|meta|pezzo)";
const PT = "(?:parte|metade|pedaco)";
const HI = "(?:हिस्सा|हिस्से|भाग|आधा|आधे|टुकडा|टुकडे)";
const FIRST_PART = part(
	[`(?:(?:the|that|this) )?(?:first|left(?: hand)?|earlier|front) ${EN}`, `(?:(?:la|el) )?primer[a]? ${ES}|(?:(?:la|el) )?${ES} (?:izquierd[oa]|de la izquierda|anterior)`, `(?:(?:la|le) )?premiere? ${FR}|(?:(?:la|le) )?${FR} (?:de )?gauche`, `(?:(?:la|il) )?prim[ao] ${IT}|(?:(?:la|il) )?${IT} (?:di |a )?sinistr[ao]`, `(?:[ao] )?primeir[ao] ${PT}|(?:[ao] )?${PT} (?:da )?esquerd[ao]`],
	[`(?:पहला|पहले|पहली|शुरुआती|बाया|बाए)(?: (?:वाला|वाले))?(?: (?:आधा|आधे))? ${HI}`, "前半(?:の?部分)?(?![段截])|(?:最初|前|左側?|1つ目|一つ目)の(?:部分|パート|半分|ほう|方)", "前半(?:部分|段|截)|前(?:面|边|邊)?的?(?:部分|一半|一段|那段)|第一(?:部分|段|半)|左(?:边|邊|侧|側)的?(?:部分|一半|一段)?"],
);
const SECOND_PART = part(
	[`(?:(?:the|that|this) )?(?:second|last|right(?: hand)?|later|latter|other|back|remaining) ${EN}|the (?:rest|remainder)|what (?:is|s) left`, `(?:(?:la|el) )?(?:segund[oa]|ultim[oa]|otr[oa]) ${ES}|(?:(?:la|el) )?${ES} (?:derech[oa]|de la derecha|posterior|restante)|(?:el )?resto|lo que queda`, `(?:(?:la|le) |l )?(?:deuxieme|seconde?|derniere?|autre) ${FR}|(?:(?:la|le) )?${FR} (?:de )?droite|(?:le )?reste`, `(?:(?:la|il) |l )?(?:second[ao]|ultim[ao]|altr[ao]) ${IT}|(?:(?:la|il) )?${IT} (?:di |a )?destr[ao]|(?:il )?resto`, `(?:[ao] )?(?:segund[ao]|ultim[ao]|outr[ao]) ${PT}|(?:[ao] )?${PT} (?:da )?direit[ao]|(?:o )?resto`],
	[`(?:दूसरा|दूसरे|दूसरी|आखिरी|बाकी|दाया|दाए)(?: (?:वाला|वाले))?(?: (?:आधा|आधे))? ${HI}|बाकी(?: सब)?`, "[後后]半(?:の?部分)?(?![段截])|(?:最後|後ろ|後|右側?|2つ目|二つ目|もう片方|残り)の(?:部分|パート|半分|ほう|方)|残り(?:全部)?", "[后後]半(?:部分|段|截)|[后後](?:面|边|邊)?的?(?:部分|一半|一段|那段)|第二(?:部分|段|半)|右(?:边|邊|侧|側)的?(?:部分|一半|一段)?|另一?(?:半|段|部分)|剩(?:下|余|餘)的?(?:部分|内容|內容)?|其余的?(?:部分)?"],
);
/** "Everything after that." */
const beside = (en: string, es: string, fr: string, it: string, pt: string, hi: string, ja: string, zh: string) =>
	new RegExp(
		[
			`\\b(?:everything|all|what(?:ever)?)(?: (?:that|which))?(?: (?:is|s|comes?|goes))? (?:${en})(?: (?:it|that|this|there|here|the (?:cut|split)|(?:that|this) (?:point|cut|split)))?(?![\\p{L}\\p{N}])`,
			`\\b(?:todo(?: lo que (?:hay|viene|esta|va))?|lo que (?:hay|viene|esta|va)) (?:${es})(?: (?:de )?(?:eso|ahi|alli|ese (?:punto|corte))| del corte)?(?![\\p{L}\\p{N}])`,
			`\\b(?:tout(?: ce qui (?:est|vient|se trouve))?|ce qui (?:est|vient)) (?:${fr})(?: (?:ca|cela|la coupe|ce point|cette coupe))?(?![\\p{L}\\p{N}])`,
			`\\b(?:tutto(?: (?:quello|cio) che (?:c e|viene|sta))?|(?:quello|cio) che (?:c e|viene|sta)) (?:${it})(?: (?:di )?(?:questo|quello|li|quel punto|cio)| del taglio| il taglio)?(?![\\p{L}\\p{N}])`,
			`\\b(?:tudo(?: o que (?:ha|vem|esta))?|o que (?:ha|vem|esta)) (?:${pt})(?: (?:disso|dali|dai|desse ponto|do corte))?(?![\\p{L}\\p{N}])`,
			`(?:उस|इस|यहा|वहा)\\S* (?:${hi})(?: (?:का|के|वाला))?(?: (?:सब(?: कुछ)?|सारा|पूरा))?(?: हिस्सा)?(?= )`,
			`(?:(?:それ|そこ|ここ)(?:より)?|その)?(?:${ja})の?(?:全部|すべて|全て|部分)?(?=[をは])`,
			`(?:[这這那](?:里|裡|之)?|[它此])?(?:${zh})的?(?:所有|全部)?的?(?:内容|內容|部分|片段)?`,
		].join("|"),
		"u",
	);
const ALL_AFTER = beside("after|behind|past|following|from", "despues|detras|a partir", "apres|derriere", "dopo", "depois|apos", "(?:के )?(?:बाद|आगे)", "(?<!最)後ろ?|あと|以降|先", "(?<!最)(?:之|以)?[后後](?:面|边|邊)?");
const ALL_BEFORE = beside("before|until", "antes", "avant", "prima", "antes", "(?:से |के )?पहले", "前|まえ", "(?:之|以)?前(?:面|边|邊)?");

const A_CLIP = anyOf("clips?|clipes?|shots?|scenes?|footage|photos?|pictures?|images?", "क्लिप|クリップ|片段|剪辑|剪輯");
const namesAClip = (order: string): boolean => A_CLIP.test(saidWords(order)) || readPlaces(order).named.some(({ kind }) => kind !== "title");
/** The pieces lie side by side. */
const LEAST = 0.05;

/** Where an order names a part: "delete #the second half#", "mute #everything after that#". */
function partIn(words: string): { at: number; words: string; first: boolean; everything: boolean; ofTheVideo: boolean } | null {
	const [before, after] = [FIRST_PART.exec(words), SECOND_PART.exec(words)];
	const [allBefore, allAfter] = before || after ? [null, null] : [ALL_BEFORE.exec(words), ALL_AFTER.exec(words)];
	const found = before ?? after ?? allBefore ?? allAfter;
	if (!found || (before && after) || (allBefore && allAfter)) return null;
	return { at: found.index, words: found[0], first: found === before || found === allBefore, everything: found === allBefore || found === allAfter, ofTheVideo: Boolean(found.groups?.video) };
}
const told = (order: string): string => saidWords(order).replace(/\s+/g, " ").trim();
const without = (words: string, { at, words: its }: { at: number; words: string }): string => `${words.slice(0, at)} ${words.slice(at + its.length)}`.replace(/\s+/g, " ").trim();
/** Its words, as `plain` text. */
export const partSaid = (order: string): string => partIn(told(order))?.words ?? "";
/** "Delete the second part": the order without it, or empty. */
export function withoutItsPart(order: string): string {
	const part = partIn(told(order));
	return part ? without(told(order), part) : "";
}

/**
 * "The second half", "the rest", "everything after that", of what was cut just now: a piece of the clip, or all of the
 * video on that side of the cut. Null: the order speaks of nothing like it. "Split at 8 seconds" says neither, and
 * which of the two is meant is asked where it makes a difference.
 */
export function partOfTheCut(order: string, { pieces, order: cut, now = false }: Cut, rows: readonly Row[]): RunOfClips | "unclear" | null {
	const part = turnedRound(order) ? null : partIn(told(order));
	if (!part) return null;
	const { first: isFirst, everything, ofTheVideo: saysTheVideo } = part;
	const rest = without(told(order), part);
	const cuts = pieces.map((one) => [one.first, one.second].map((id) => rows.find((row) => row.id === id)));
	const there = (row: Row | undefined): row is Row => row !== undefined;
	const touch = ([one, other]: Array<Row | undefined>) => there(one) && there(other) && Math.abs(span(one).end - span(other).start) < LEAST;
	const theirs = cuts.map(([one, other]) => (isFirst ? one : other));
	if (/\d/.test(rest) || !rest) return null;
	const pictures = rows.filter(({ kind, on }) => kind === "media" && on !== "audio").length;
	// One of them is gone, or it was taken back by hand and the first is the whole clip again.
	if (!theirs.every(there) || !(now || cuts.every(touch))) return pictures < 2 || saysTheVideo || A_VIDEO.test(saidWords(cut)) ? null : "unclear";
	const ofTheClip: RunOfClips = { ids: theirs.map(({ id }) => id), rest };
	if (theirs.length > 1) return saysTheVideo || everything ? null : ofTheClip;
	const [one, other] = cuts[0];
	const stretch = isFirst ? { start: 0, end: span(theirs[0]).end } : { start: span(theirs[0]).start, end: Math.max(...rows.map((row) => span(row).end)) };
	const media = rows.filter((row) => row.kind === "media" && Math.min(span(row).end, stretch.end) - Math.max(span(row).start, stretch.start) > LEAST);
	const ofTheVideo: RunOfClips = { ids: media.map(({ id }) => id), stretch, rest };
	const named = namesAClip(cut);
	if (A_VIDEO.test(saidWords(cut)) && !named) return there(one) && there(other) ? ofTheVideo : null;
	if (saysTheVideo) return null;
	const same = media.filter(({ on }) => on !== "audio").length < 2;
	if (named || IN_HALF.test(saidWords(cut))) return !everything || same ? ofTheClip : "unclear";
	return same || everything ? ofTheVideo : "unclear";
}

/** The clip that was spoken of, in a message before. */
const THAT_CLIP = /\b(?:th(?:at|is|e) (?:same )?clip|(?:es[ea]|este|el) clip|(?:ce|cette|le) clip|(?:quell|quest)a clip|(?:ess|est)e clipe|o clipe)\b|[उइ]स क्लिप|[そこ]のクリップ|[这這那][个個]?片段/u;
/** "Mute the last clip", and then "Delete the second half": of that clip, or of the video? With one clip it is the same. */
export function halfOfWhat(order: string, before: readonly string[], rows: readonly Row[]): "unclear" | null {
	if (rows.filter(({ kind, on }) => kind === "media" && on !== "audio").length < 2 || !shareIn(order) || A_VIDEO.test(saidWords(order))) return null;
	for (const text of before) {
		const words = saidWords(text);
		// What is deleted is meant no more.
		if ((THAT_CLIP.test(words) || readPlaces(text).named.some(({ kind }) => kind !== "title")) && !namesWhatGoes(text)) return "unclear";
		if (A_VIDEO.test(words) || shareIn(text)) return null;
	}
	return null;
}
