/**
 * "Delete the first and the third clip", "mute the last two clips": which ones
 * those are, counted here and told to the browser's Director under the
 * timeline. A small model does not count in JSON. Of three clips on one track
 * Qwen 3.5 4B took the second for "the last clip"; of four pictures from the
 * library, which get a track each with the newest on top, it took the fourth for
 * the first (2026-12-30). The tracks in the order they play, or a number on
 * every clip, only moved its mistakes to other requests.
 *
 * For "every clip except the first" it deleted all four, so the others are named
 * too, `heldToTheOthers` holds a step to them, and `whatStayed` puts the result in
 * words. For "the fifth clip" of four it deleted the first: that one is
 * `missing`, and the person is asked instead.
 *
 * Pure. place-words.ts reads the message, agent-loop.ts puts the line under the
 * timeline.
 */

import { byAClip, byThisClip, clipsOn, namesOneClip, saysThisClip } from "./clips-on";
import { said } from "./phrasing";
import { atPlace, type Kind, kindOf, type Named, namesWhatGoes, readPlaces, saysATitle, saysEvery, saysItsTitle, saysNeighbour, saysOnly } from "./place-words";
import type { OnScreen } from "./pointed-at";
import { A_TEXT } from "./text-or-clip";
import type { TimelineState } from "./timeline-since";
import { anyOf, plain } from "./translate-request";
import { turnedRound } from "./turned-round";

/** One of them, not both. Spanish and Italian "o" is "the" in Portuguese. */
const EITHER = /\b(?:or|ou|either|o (?=(?:el|la|los|las|il|l|gli) ))\b|(?<![\p{L}\p{M}])या(?![\p{L}\p{M}])|それとも|または|[还還]是|或/u;

/** "Mute clip 5" of three: a clip is meant, and no name that ends in a number. */
const WORKS_ON_CLIPS =
	/\b(?:make|turn|dark\w*|bright\w*|light\w*|black|white|loud\w*|quiet\w*|fast\w*|slow\w*|warm\w*|cool\w*|sharp\w*|blurr\w*|haz|pon|rends|mets|rendi|metti|coloque|deixe|(?:un)?mute|silence|delete|remove|erase|cut|copy|duplicate|mirror|flip|reverse|split|blur|speed|slow|up|down|silencia\w*|borra\w*|elimina\w*|quita\w*|duplica\w*|copia\w*|acelera\w*|ralentiza\w*|refleja\w*|supprime\w*|coupe\w*|enleve\w*|accelere\w*|ralenti\w*|copie\w*|silenzia\w*|togli\w*|rimuovi\w*|taglia\w*|rallenta\w*|accelera\w*|specchia\w*|silencie\w*|apague\w*|remova\w*|exclua\w*|acelere\w*|desacelere\w*|espelhe\w*|son|sonido|suono|som|sound)\b|म्यूट|हटा\S*|डिलीट|काट\S*|मिरर|तेज|धीमा|ミュート|削除|消して|カット|複製|コピー|反転|静音|靜音|删除|刪除|删掉|刪掉|剪掉|复制|複製|镜像|鏡像|(?<=\b(?:clip(?:es?|s)?|shot|scene|toma|escena|plano|plan|scena|ripresa|cena|tomada) |(?:क्लिप|शॉट|सीन) |クリップ|シーン|ショット|片段|剪辑|剪輯|镜头|鏡頭|场景|場景)1(?![\d.,:]| ?(?:s|sec\w*|segund\w*|min\w*|x|px|percent|%|सेकंड|秒|分|倍))\b/gu;
/** "Make the clip 30": how long it is to be. */
const NOTHING_TO_DO = /^\W*(?:(?:please|por favor) )?(?:make|turn|set|haz|pon|rends|mets|fais|rendi|metti|fai|coloque|deixe|faca)(?: (?:the|my|this|el|la|le|il|o))? clipe? \d+\W*$/u;
/** "Make the title Clip 2", "add a card that says Clip 2". */
const maybeAName = (message: string) => NOTHING_TO_DO.test(plain(message)) || saysATitle(plain(said(message))) || !saysOnly(message, WORKS_ON_CLIPS);

const BEFORE_IT = "(?<![\"“„«「『\\p{L}\\p{N}])";
/** A title's own words name no clip: of "Delete the title Our last clip" the last clip was kept, and worked on. */
export const titlesInQuotes = (message: string, { textClips = [] }: TimelineState): string =>
	textClips.reduce(
		(left, { text = "" }) => (text.trim().length > 3 && readPlaces(text).named.length ? left.replace(new RegExp(`${BEFORE_IT}${text.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!["”“»」』\\p{L}\\p{N}])`, "giu"), '"$&"') : left),
		message,
	);

/** Ids of one kind in the order they play. A logo or a cutaway, over another clip for most of its length, is not one of the row. */
function inOrder(kind: Kind, { tracks = [], textClips = [] }: TimelineState): string[] {
	const byStart = (a: { start?: number }, b: { start?: number }) => (a.start ?? 0) - (b.start ?? 0);
	if (kind === "title") {
		const titles = [...textClips].sort(byStart);
		// Two at once are in no order.
		return titles.some((title, i) => i > 0 && (title.start ?? 0) - (titles[i - 1].start ?? 0) < 0.01) ? [] : titles.map(({ id }) => id);
	}
	const types = { clip: ["video", "image"], video: ["video"], picture: ["image"] }[kind];
	const row: Array<{ id: string; start: number; duration: number }> = [];
	// From the lowest track up.
	for (const track of tracks.filter((t) => types.includes(t.type ?? "") && !t.hidden).reverse()) {
		const below = [...row];
		for (const { id, start = 0, duration = 0 } of track.clips ?? []) {
			const together = (other: { start: number; duration: number }) => Math.min(start + duration, other.start + other.duration) - Math.max(start, other.start);
			if (!below.some((other) => together(other) > Math.min(duration, other.duration) / 2)) row.push({ id, start, duration });
		}
	}
	return row.sort(byStart).map(({ id }) => id);
}

/** The titles on the picture while a clip plays: those that share most of their time or of its own with it, or any that share some. */
function titlesOn(clip: string | undefined, { tracks = [], textClips = [] }: TimelineState): string[] {
	const it = tracks.flatMap(({ clips = [] }) => clips).find(({ id }) => id === clip);
	if (!it) return [];
	const shared = textClips.map(({ id, start = 0, duration = 0 }) => ({ id, time: Math.min(start + duration, (it.start ?? 0) + (it.duration ?? 0)) - Math.max(start, it.start ?? 0), least: Math.min(duration, it.duration ?? 0) }));
	const most = shared.filter(({ time, least }) => time > least / 2);
	return (most.length ? most : shared.filter(({ time }) => time > 0.05)).map(({ id }) => id);
}
/** What a message means with a place: that clip, or the titles on it. */
const meantBy = ({ kind, places, itsTitle }: Named, state: TimelineState): Array<string | undefined> =>
	places.flatMap((place) => {
		const id = atPlace(inOrder(kind, state), place);
		return itsTitle ? titlesOn(id, state) : [id];
	});

const IN_WORDS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
export const inWords = (place: number): string => (place === 0 ? "middle" : place === -1 ? "last" : place < 0 ? `${inWords(-place)} to last` : (IN_WORDS[place - 1] ?? `${place}th`));

/** More than this do not fit in the answer that has to name them. */
const MOST_OTHERS = 20;

/** The clips a message sets against the ones it names. */
interface Rest {
	others: string[];
	/** The ones that stay out of it. */
	kept: string[];
	/** Any it names for something else: "mute the last clip and delete the others". */
	besides: string[];
	/** What a delete of the others leaves, in words. Empty when the message keeps none. */
	deleted: string;
}

export interface ClipsByPlace {
	/** For the model, under the timeline. Empty when the message names no place. */
	line: string;
	/** A place the timeline does not have: "the fifth clip" of four. */
	missing?: { kind: Kind; count: number; later: boolean };
	/** "Every clip except the first", by kind. */
	rest?: Rest[];
}

/**
 * The clips a message names by their place, on the timeline it was written for.
 * One that was not there yet is looked for on the timeline as it is `now`: the
 * same message may have made it.
 */
export function clipsByPlace(message: string, asked: TimelineState, now: TimelineState = asked): ClipsByPlace {
	const { named, others, theirTitles } = readPlaces(message);
	const lines: string[] = [];
	const found = new Map<Kind, { ids: string[]; kept: string[]; keptAs: string[] }>();
	let missing: ClipsByPlace["missing"];
	for (const { kind, places, numbered, later = false, kept, itsTitle } of named) {
		const [then, here] = [inOrder(kind, asked), inOrder(kind, now)];
		if (!then.length && !here.length) continue;
		// Of four there is none in the middle: the model reads the message then.
		if (places.includes(0) && !(then.length % 2)) continue;
		const ids = places.map((place) => atPlace(then, place) ?? atPlace(here, place));
		const there = ids.filter((id) => id !== undefined);
		const names = ids.flatMap((id, i) => (id ? [`the ${inWords(places[i])} ${kind}`] : []));
		lines.push(...names.map((name, i) => `${name} is ${there[i]}`));
		if (itsTitle || (kind !== "title" && saysItsTitle(message))) {
			const titles = there.map((id) => titlesOn(id, asked));
			lines.push(...names.map((name, i) => (titles[i].length > 1 ? `the titles on ${name} are ${titles[i].join(" and ")}` : `the title on ${name} is ${titles[i][0] ?? "not there: it has none"}`)));
		}
		// "Delete the title of the first clip and nothing else" sets no clip against another.
		if (itsTitle) continue;
		const before = found.get(kind) ?? { ids: [], kept: [], keptAs: [] };
		found.set(kind, { ids: [...before.ids, ...there], kept: [...before.kept, ...(kept ? there : [])], keptAs: [...before.keptAs, ...(kept ? names : [])] });
		if (there.length === places.length || (numbered && maybeAName(message))) continue;
		if (!later) lines.push(here.length === 1 ? `there is only 1 ${kind}` : `there are only ${here.length} ${kind}s`);
		missing ??= { kind, count: here.length, later };
	}
	const rest: Rest[] = [];
	for (const [kind, { ids, kept, keptAs }] of found) {
		// "Keep the first video and delete the other clips". "The other titles" are none of the clips.
		const alike = others !== undefined && others !== "any" && (others === "title") === (kind === "title");
		if (!ids.length || !(kept.length || alike || others === "any")) continue;
		const called = alike ? others : kind;
		const left = inOrder(called, asked).filter((id) => !ids.includes(id));
		if (!left.length) continue;
		if (theirTitles && kind !== "title") {
			// "Delete the titles of every clip except the first."
			const stay = kept.flatMap((id) => titlesOn(id, asked));
			const go = [...new Set(left.flatMap((id) => titlesOn(id, asked)))].filter((id) => !stay.includes(id));
			if (go.length) rest.push({ others: go, kept: stay, besides: [], deleted: stay.length ? `So the title on ${keptAs.join(" and ")} is still there, and the titles on the other ${called}s are deleted.` : "" });
			lines.push(`the titles on the other ${called}s are ${go.join(" and ") || "not there: they have none"}`);
			continue;
		}
		const deleted = left.length === 1 ? `the other ${called} is deleted` : `the ${left.length} other ${called}s are deleted`;
		rest.push({
			others: left,
			kept,
			besides: ids.filter((id) => !kept.includes(id)),
			deleted: kept.length ? `So ${keptAs.join(" and ")} ${kept.length > 1 ? "are" : "is"} still there, and ${deleted}.` : "",
		});
		if (left.length <= MOST_OTHERS) lines.push(left.length === 1 ? `the other ${called} is ${left[0]}` : `the other ${called}s are ${left.join(" and ")}`);
	}
	return {
		line: lines.length ? `Counted in the order they play: ${[...new Set(lines)].join(", ")}.\n` : "",
		...(missing ? { missing } : {}),
		...(rest.length ? { rest } : {}),
	};
}

/**
 * The clips and titles that are to go, where a message says that and nothing else: "Delete the last clip and the
 * title". Null: the model reads it. For that one, in French, it deleted the last clip, and then the other two
 * (Qwen3 4B, 2026-12-30). `title` is the one that "the title" means. With `copied`, what is to be copied.
 */
export function whatGoes(message: string, asked: TimelineState, title?: string, copied = false, screen?: OnScreen): string[] | null {
	const those = copied ? null : titlesByClips(message, asked, false, screen);
	if (those) return namesWhatGoes(those.asOne)?.title ? those.ids : null;
	const goes = namesWhatGoes(message, copied);
	if (!goes || (goes.title && !title)) return null;
	const { named, others } = readPlaces(message);
	const ids = named.flatMap((one) => meantBy(one, asked));
	const its = goes.its ? named.filter(({ kind }) => kind !== "title").flatMap((one) => (ids.length === 1 ? titlesOn(meantBy(one, asked)[0], asked) : [])) : [];
	// Of two titles on a clip none is "its title". "The title in the first clip and the last clip" can be two titles.
	const unclear = named.some((one) => one.kept || (one.itsTitle && meantBy(one, asked).length > one.places.length)) || (named.some(({ itsTitle }) => itsTitle) && named.some(({ kind, itsTitle }) => kind !== "title" && !itsTitle));
	if (others || unclear || ids.length < goes.places || ids.includes(undefined) || (goes.its && (its.length !== 1 || !its[0]))) return null;
	return [...new Set([...ids, ...its, goes.title && title])].filter((id): id is string => typeof id === "string");
}

export interface RunOfClips {
	/** Those clips, in order. */
	ids: string[];
	/** Where it is on the video, when more than the clips is meant: "everything after the last clip" can be music. */
	stretch?: { start: number; end: number };
	/** The message without the words for it. */
	rest: string;
}
/** "Mute the video from the second clip on." */
export function runOfClips(message: string, asked: TimelineState): RunOfClips | null {
	const on = turnedRound(message) ? null : clipsOn(message);
	// "Delete all the titles from the second clip on".
	if (on && SOME_TITLES.test(plain(said(message)))) return null;
	const row = on ? inOrder(on.kind === "picture" ? "clip" : on.kind, asked) : [];
	const at = on ? row.indexOf(atPlace(inOrder(on.kind, asked), on.place) ?? "") : -1;
	if (!on || at < 0) return null;
	const ids = on.way === "before" ? row.slice(0, at) : row.slice(on.itself ? at : at + 1);
	const all = [...(asked.tracks ?? []).flatMap(({ clips = [] }) => clips), ...(asked.textClips ?? [])].map(({ id, start = 0, duration = 0 }) => ({ id, start, end: start + duration }));
	const named = all.find(({ id }) => id === row[at]);
	if (!on.whole || !named) return { ids, rest: on.rest };
	const stretch = on.way === "before" ? { start: 0, end: named.start } : { start: on.itself ? named.start : named.end, end: Math.max(...all.map(({ end }) => end)) };
	return { ids, stretch, rest: on.rest };
}

/** Several titles, or all: "the title after the first clip" can be where one is to go. */
const SOME_TITLES = anyOf(
	"titles|texts|headings|headlines|(?:all|every|each|any)(?: of)?(?: (?:the|my))? (?:title|text|heading|headline)s?",
	"titulos|textos|encabezados",
	"titres|textes",
	"titoli|testi",
	"(?:सारे|सभी|सब|हर)(?: के)? (?:शीर्षक|टाइटल|टेक्स्ट)|(?:शीर्षक|टाइटल|टेक्स्ट) (?:सब|सभी|सारे)|(?:タイトル|テキスト|見出し)[をは]?(?:全部|すべて|全て)|(?:全部|すべて|全て)の?(?:タイトル|テキスト|見出し)を?|(?:所有|全部|一切)的?(?:标题|標題|文字|文本)|(?:标题|標題|文字|文本)(?:都|全部)",
);
/** "Put the titles after the first clip" is where they are to go. */
const GO_THERE = anyOf(
	"(?:move|put|place|shift|drag|bring|slide|show|start|add|insert|have|let)",
	"(?:muev[ea]|mover|pon|poner|ponga|coloca|coloque|lleva|pasa|muestra|anade|agrega|inserta)",
	"(?:deplace[rz]?|mets|mettre|mettez|place[rz]?|decale[rz]?|montre[rz]?|affiche[rz]?|ajoute[rz]?|insere[rz]?)",
	"(?:sposta|spostare|metti|mettere|colloca|mostra|aggiungi|inserisci)",
	"(?:mova|mover|ponha|coloque|coloca|leve|mostre|mostra|adicione|insira)",
	"ले जा|रखो|रख दो|डालो|डाल दो|लगाओ|लगा दो|दिखाओ|जोड़ो|जोड़ो|खिसका|移動|移し|置い|入れ|表示|追加|ずらし|移到|移动|移動|放|挪|添加|加上|插入|显示|顯示|出现|出現",
);
/** "Delete the titles after the first clip": those that are there then. In Spanish all of the video behind that clip went for it, and for "from the second clip on" a model could name nothing but clips (2026-12-31). `asOne`: the message as if about one title. `letters`: it is about how they look ("pon los títulos … en rojo"). */
export function titlesByClips(message: string, asked: TimelineState, letters = false, screen?: OnScreen): { ids: string[]; asOne: string } | null {
	const words = plain(said(message));
	const several = SOME_TITLES.test(words);
	const when = several || (A_TEXT.test(words) && saysThisClip(message)) ? timeByClips(message, asked, screen) : null;
	if (!when || when === "unclear" || !(several ? SOME_TITLES : A_TEXT).test(when.rest) || (!letters && GO_THERE.test(when.rest))) return null;
	// "The title on this clip".
	if (!several) {
		const [its, another] = when.itself && screen ? selectedFootage(asked, screen).flatMap((id) => titlesOn(id, asked)) : [];
		return its && !another ? { ids: [its], asOne: when.rest } : null;
	}
	const middle = ({ start = 0, duration = 0 }: { start?: number; duration?: number }) => start + duration / 2;
	const ids = (asked.textClips ?? []).filter((title) => when.at.some(({ start, end }) => middle(title) >= start && middle(title) <= end)).map(({ id }) => id);
	const one = (words: string) => (/titul|textos|encab/.test(words) ? "titulo" : /titre|textes/.test(words) ? "titre" : /titol|testi/.test(words) ? "titolo" : /[ऀ-ॿ]/.test(words) ? "टाइटल" : /[ァ-ヶ]/.test(words) ? "タイトルを" : /\p{Script=Han}/u.test(words) ? "标题" : "title");
	return ids.length ? { ids, asOne: when.rest.replace(SOME_TITLES, one) } : null;
}

/** The clips and titles a message works on, where it names each by its place: "the last two clips", "the sound of the first". Null: it says less than that, or it is about others than the ones it names. */
export function worksOn(message: string, asked: TimelineState, screen?: OnScreen): string[] | null {
	const those = titlesByClips(message, asked, false, screen);
	if (those) return those.ids;
	const run = runOfClips(message, asked);
	if (run) return run.ids.length ? run.ids : null;
	const { named, others, theirTitles, more } = readPlaces(message);
	// "Mirror the last clip but not the first", "mute the first or the last clip": both are named, and one is meant.
	if (turnedRound(message) || EITHER.test(plain(said(message))) || others || theirTitles || more || saysEvery(message) || named.some(({ kept, numbered, later }) => kept || (numbered && maybeAName(message)) || later) || saysNeighbour(message, named.filter(({ beside }) => beside).length)) return null;
	const ids = named.filter(({ beside, there }) => !(beside || there)).flatMap((one) => meantBy(one, asked));
	return ids.length && !ids.includes(undefined) ? [...new Set(ids as string[])] : null;
}

/** "I can't see anything in the last clip" is not about every clip. */
const ANYTHING = /(?<!\p{L})(?:(?:any|every|no)thing|nada|rien|niente|(?:todo|tout|tutto|tudo)(?! (?:el|l[aeo]s?|il|i|gli|os?|as?|mi|mon|mio|meu)(?!\p{L})))(?!\p{L})/giu;
/** The clips a message names, whatever else it says of them: "The zoom on the second clip is annoying, get rid of it". For what is settled already. */
export function namedAtAll(message: string, asked: TimelineState): string[] | null {
	const { named, others, theirTitles, more } = readPlaces(message);
	if (others || theirTitles || more || saysEvery(message.replace(ANYTHING, " "))) return null;
	const ids = named.filter(({ beside }) => !beside).flatMap((one) => meantBy(one, asked));
	return ids.length && !ids.includes(undefined) ? [...new Set(ids as string[])] : null;
}

/** "Dark like the last clip", "until the last clip starts", "the zoom from the first clip": what it is measured by, or where it comes from. */
const MEASURED_BY = anyOf(
	"like|as|than|until|till|from|match\\w*|same|similar|cop(?:y|ies|ied)",
	"como|que|hasta|desde|igual\\w*|mism[oa]s?|parecid\\w*|copi\\w*",
	"comme|que|jusqu\\w*|depuis|memes?|pareil\\w*|copi\\w*",
	"come|che|fino|dal(?:l[ao])?|stess\\w*|simil\\w*|copi\\w*",
	"ate|mesm\\w*|copi\\w*|जैसा|जैसी|जैसे|तक|से|वही|वैसा|वैसी",
	"のよう|みたい|まで|から|より|同じ|コピー|像|一样|一樣|直到|相同|同样|同樣|复制|複製|从|從|比",
);
/** "Make the logo on the last clip bigger". */
const LIES_ON_IT = anyOf("(?:photo|picture|image|imagen|immagin|imagem|foto|logo|sticker|adesiv|watermark|overlay|shape)\\w*", "तस्वीर|फोटो|लोगो|写真|画像|ロゴ|スタンプ|图片|圖片|照片|标志|標誌|贴纸|貼紙");
/** "Zoom in on the last clip", "put a blur on it": the clips a movement or a look is put on. Null where one is named in any other way. */
export function putOn(message: string, asked: TimelineState): string[] | null {
	const { named, others, theirTitles, more } = readPlaces(message);
	const words = plain(said(message));
	if (!named.length || named.some(({ there, kind }) => !there || kind === "title") || others || theirTitles || more || turnedRound(message) || EITHER.test(words) || MEASURED_BY.test(words) || LIES_ON_IT.test(words) || A_TEXT.test(words) || saysEvery(message)) return null;
	const ids = named.flatMap((one) => meantBy(one, asked));
	return ids.includes(undefined) ? null : [...new Set(ids as string[])];
}

const footage = ({ tracks = [] }: TimelineState) => tracks.filter(({ type }) => type === "video").flatMap(({ clips = [] }) => clips.map(({ id }) => id));
const selectedFootage = (asked: TimelineState, { selected }: OnScreen) => footage(asked).filter((id) => selected.includes(id));
/** "Mute this clip", "zoom in on the selected one": what is selected, where the message is about nothing else. */
export function onThisClip(message: string, asked: TimelineState, screen: OnScreen): string[] | null {
	const { named, others, theirTitles, more } = readPlaces(message);
	const words = plain(said(message));
	if (named.length || others || theirTitles || more || !saysThisClip(message) || saysNeighbour(message, 0) || turnedRound(message) || EITHER.test(words) || MEASURED_BY.test(words) || LIES_ON_IT.test(words) || A_TEXT.test(words)) return null;
	const ids = selectedFootage(asked, screen);
	return ids.length && ids.length === screen.selected.length ? ids : null;
}

/** The rest of the video. */
export function besides(at: ReadonlyArray<{ start: number; end: number }>, end: number): Array<{ start: number; end: number }> {
	const edges = [0, ...[...at].sort((a, b) => a.start - b.start).flatMap((one) => [one.start, one.end]), end];
	return edges.flatMap((start, i) => (i % 2 === 0 && edges[i + 1] > start ? [{ start, end: edges[i + 1] }] : []));
}

const COMPARED = anyOf("like|as|than|match\\w*|same|similar", "como|igual\\w*|mism[oa]s?|parecid\\w*", "comme|memes?|pareil\\w*", "come|stess\\w*|simil\\w*", "mesm\\w*|जैसा|जैसी|जैसे|वही|वैसा|वैसी", "のよう|みたい|同じ|像|一样|一樣|相同|同样|同樣");
const WHILE = anyOf(
	"while|during|throughout|for|over|under(?:neath)?|behind|when(?=.* (?:plays?|shows?|appears?|comes? (?:on|in|up)|(?:is|are) (?:on|up|there|playing|shown|visible))(?!\\p{L}))",
	"mientras|durante|para|(?:debajo|detras) d\\w+",
	"pendant|durant|pour|sous|derriere",
	"mentre|sotto|per|(?:nel|sul)l",
	"enquanto|(?:embaixo|atras) d\\w+",
	"क्लिप (?:में|पर|के (?:दौरान|समय|नीचे|पीछे))|の間|のとき|の時|期间|期間|的时候|的時候|播放时|播放時|片段[里裡中上下]",
);
/**
 * When on the video a message means a sound, where a clip says so: "the music on the last clip", "after the first one",
 * "during the last two". "unclear": "at the end of the last clip". `itself`: with no sound named, the clip's own can be meant: "the sound of the last clip", "everything but the last clip". Null: "the last clip and the music", "as loud as the
 * last clip". With `rest`, the message without that.
 */
export function timeByClips(message: string, asked: TimelineState, screen?: OnScreen): { rest: string; at: Array<{ start: number; end: number }>; itself?: boolean } | "unclear" | null {
	const all = [...(asked.tracks ?? []).flatMap(({ clips = [] }) => clips), ...(asked.textClips ?? [])].map(({ id, start = 0, duration = 0 }) => ({ id, start, end: start + duration }));
	const end = Math.max(0, ...all.map((one) => one.end));
	const spans = (ids: ReadonlyArray<string | undefined>) => all.filter(({ id }) => ids.includes(id)).map((one) => ({ start: one.start, end: one.end }));
	const words = plain(said(message));
	const { named, others, theirTitles, more } = readPlaces(message);
	// "On the next clip", "on the last clip and the first one", "while the title is on": it is said where, and all of the music went for it (2026-12-31).
	const somewhere = footage(asked).length > 1 && !COMPARED.test(words) && (named.some(({ there }) => there) || others !== undefined || saysNeighbour(message, 0) || (WHILE.test(words) && !saysEvery(message) && namesOneClip(words)));
	const notRead = somewhere ? "unclear" : null;
	if (EITHER.test(words)) return notRead;
	const pointed = screen ? byThisClip(message) : null;
	if (pointed && screen) {
		const chosen = selectedFootage(asked, screen);
		// The music itself is selected: all of it.
		if (screen.selected.length && !chosen.length) return null;
		const seen = chosen.length ? spans(chosen) : screen.playhead > 0 ? spans(footage(asked)).filter(({ start, end }) => screen.playhead >= start && screen.playhead < end).slice(0, 1) : footage(asked).length === 1 ? spans(footage(asked)) : [];
		// "From here on" is from the playhead, where that was moved.
		const [from, to] = pointed.here && screen.playhead > 0 ? [screen.playhead, screen.playhead] : [Math.min(...seen.map((clip) => clip.start)), Math.max(...seen.map((clip) => clip.end))];
		if (pointed.when === "unclear" || !Number.isFinite(from + to)) return "unclear";
		const at = { during: seen, after: [{ start: to, end }], before: [{ start: 0, end: from }], "to its end": [{ start: 0, end: to }], from: [{ start: from, end }], except: besides(seen, end), "but it": besides(seen, end) }[pointed.when];
		return { rest: pointed.rest, itself: pointed.when === "during" || pointed.when === "but it", at: at.filter((stretch) => stretch.end > stretch.start) };
	}
	const one = byAClip(message);
	if (one) {
		const [clip] = spans([atPlace(inOrder(one.kind, asked), one.place)]);
		if (!clip || one.when === "unclear") return "unclear";
		const [before, after] = [{ start: 0, end: clip.start }, { start: clip.end, end }];
		const at = { during: [clip], after: [after], before: [before], "to its end": [{ start: 0, end: clip.end }], from: [{ start: clip.start, end }], except: besides([clip], end), "but it": besides([clip], end) }[one.when];
		return { rest: one.rest, itself: one.when === "during" || one.when === "but it", at: at.filter((stretch) => stretch.end > stretch.start) };
	}
	const ids = named.flatMap((some) => meantBy(some, asked));
	if (ids.length < 2 || ids.includes(undefined) || others || theirTitles || more || named.some(({ kept, kind }) => kept || kind === "title")) return notRead;
	// "Between the first and the last clip".
	if (named.some(({ beside }) => beside)) return "unclear";
	return WHILE.test(words) || named.every(({ there, itsPart }) => there || itsPart) ? { rest: words.replace(WHILE, " "), at: spans(ids), itself: true } : notRead;
}

/**
 * The clips and titles that a half of a message wants left as they are, by their place or all of a kind: "…but leave the
 * last clip alone", "…but don't touch the photos" (`spares`, what-stays.ts). `title`: the one that "the title" is there.
 */
export function leftAlone(clauses: readonly string[], asked: TimelineState, title: (clause: string) => string | undefined): string[] {
	const ids = clauses.flatMap((clause): Array<string | undefined> => {
		const { named } = readPlaces(clause);
		if (named.length) return named.flatMap((one) => meantBy(one, asked));
		const word = (clause.match(/[\p{L}\p{M}]+/gu) ?? []).find((one) => kindOf(one));
		const kind = kindOf(word);
		if (!kind) return [];
		const all = kind === "title" ? (asked.textClips ?? []).map(({ id }) => id) : inOrder(kind, asked);
		if (all.length < 2 || /(?:s|[तय]ों|ें|titoli|testi|immagini)$/.test(word ?? "")) return all;
		// Which of several is not said: no title is touched then, and of the clips it is left to the model.
		const one = kind === "title" ? title(clause) : undefined;
		return one ? [one] : kind === "title" ? all : [];
	});
	return [...new Set(ids.filter((id): id is string => typeof id === "string"))];
}

/** Those of `ids` that the message does not name, where it names others by their place; and those of which it means `only` something: their title, their sound, the clip after them. */
export function notNamed(message: string, ids: readonly string[], asked: TimelineState): { others: string[]; only: string[] } {
	const titles = new Set((asked.textClips ?? []).map(({ id }) => id));
	const run = runOfClips(message, asked);
	if (run) return { others: ids.filter((id) => !titles.has(id) && !run.ids.includes(id)), only: [] };
	const { named, others, theirTitles, more } = readPlaces(message);
	if (theirTitles) return { others: [], only: ids.filter((id) => !titles.has(id)) };
	if (others || more || named.some(({ kept }) => kept) || saysEvery(message)) return { others: [], only: [] };
	const itself = named.filter(({ itsTitle, itsPart, beside, there }) => !(itsTitle || itsPart || beside || there)).flatMap((one) => meantBy(one, asked));
	const under = named.filter(({ itsTitle, itsPart, beside, there }) => itsTitle || itsPart || beside || there).flatMap(({ kind, places }) => places.map((place) => atPlace(inOrder(kind, asked), place)));
	const only = ids.filter((id) => under.includes(id) && !itself.includes(id));
	if (saysNeighbour(message, named.filter(({ beside }) => beside).length)) return { others: [], only };
	const workedOn = named.filter(({ beside, there }) => !(beside || there)).flatMap((one) => meantBy(one, asked).map((id) => ({ title: one.kind === "title" || one.itsTitle === true, id })));
	const alike = (id: string) => workedOn.filter(({ title }) => title === titles.has(id));
	return { others: ids.filter((id) => !under.includes(id) && alike(id).length > 0 && !alike(id).some((one) => one.id === id)), only };
}

/**
 * The clips of a step on "the others": all of them, and none that is kept. For
 * "keep the first clip and delete the others" the model left one of three out;
 * for "leave only the first clip" it deleted the first. `forThem`: the step is
 * for the others and for nothing else, whatever clips the model named.
 */
export function heldToTheOthers(ids: readonly string[], rest: readonly Rest[] = [], forThem = false): string[] {
	const meant = rest.filter(({ others, kept, besides }) => {
		// "Delete the first clip, the others are fine": one too many must not become all.
		if (ids.some((id) => besides.includes(id))) return false;
		return ids.some((id) => others.includes(id) || (forThem && kept.includes(id)));
	});
	return meant.reduce((named, { others, kept }) => [...others, ...named.filter((id) => ![...others, ...kept].includes(id))], [...ids]);
}

/** Whether a message, or one order of it, speaks of "the others" or of what is kept. */
export function speaksOfTheOthers(request: string): boolean {
	const { named, others } = readPlaces(request);
	return others !== undefined || named.some(({ kept }) => kept);
}

/** The same for the arguments of editor_edit_clip. */
export function onTheOthers(args: Record<string, unknown>, rest: readonly Rest[] = []): Record<string, unknown> {
	const op = String(args.op);
	// The operations that take several clips at once.
	if (!/^(delete|rippleDelete|setVolume|setPan)$/.test(op)) return args;
	const { clipId, clipIds, ...given } = args;
	const ids = [clipId, clipIds].flat().filter((id): id is string => typeof id === "string");
	const held = heldToTheOthers(ids, rest, /delete/i.test(op));
	return held.length === ids.length && held.every((id, i) => id === ids[i]) ? args : { ...given, clipIds: held };
}

/**
 * For the model that tells the person what was done. "Leave only the first
 * clip" reads to Qwen 3.5 4B as "remove it": with the four others deleted it
 * said that the first was gone (live, 2026-12-30). With this line it did not.
 */
export function whatStayed(steps: ReadonlyArray<{ tool: string; ok: boolean; args: Record<string, unknown> }>, rest: readonly Rest[] = []): string {
	const deleted = steps.filter(({ tool, ok, args }) => ok && tool === "editor_edit_clip" && /delete$/i.test(String(args.op))).flatMap(({ args }) => [args.clipId, args.clipIds].flat());
	return rest
		.flatMap(({ others, deleted: said }) => (said && others.every((id) => deleted.includes(id)) ? [said] : []))
		.join("\n");
}
