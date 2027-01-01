/**
 * "Bigger", "a little quieter", "back to normal speed": what the clips of a signed-in person's open video stand at,
 * told to the model when it writes the step. The timeline it reads has ids, times and words alone.
 *
 * The number itself is worked out here where a message names none. Without these a title went from 48 to 48 for
 * "bigger" and "quieter" set the volume to 2; shown the present 48, the model wrote it down again (Qwen3 4B,
 * 2026-12-30).
 *
 * Pure. agent-loop.ts reads the clips with editor_get_clip and puts the line under the tool's fields.
 */

import { looksIn, orderWords } from "./asked-looks";
import { withDigits } from "./number-words";
import { saidWords } from "./translate-request";

/** The parts of what `editor_get_clip` answers that are read here. */
export interface ClipDetail {
	style?: Record<string, unknown>;
	volume?: unknown;
	speed?: unknown;
	reversed?: unknown;
	/** A title's place, and a clip's: from 0 to 1. */
	transform?: { position?: unknown; positionNorm?: unknown; scale?: unknown };
}

/** The last list is of scripts without spaces, or whose endings vary: it is found inside words. */
function words(...lists: string[]): RegExp {
	return new RegExp(`(?<![\\p{L}\\p{N}])(?:${lists.slice(0, -1).join("|")})(?![\\p{L}\\p{N}])|${lists.at(-1)}`, "u");
}
/** "Make the title big". Not "Make the big title red", nor "The title is really big": which one it is, and how (2026-12-30). */
const asWanted = (adjectives: string) =>
	`(?<!\\b(?:(?:is|are|was|s|looks|sounds|seems|feels|plays|runs|goes) (?:\\w+ ){0,2}|how ))(?:${adjectives})(?! as\\b(?! (?:now|before|it)\\b)|(?: (?!and\\b|but\\b|or\\b)\\w+)? (?:titles?|texts?|headings?|headlines?|captions?|letters|words?|fonts?|clips?|videos?|pictures?|photos?|images?|logos?|music|songs?|sounds?|voices?|audio|ones?|parts?|scenes?|shots?)\\b)`;
const BIGGER = words(`bigger|larger|enlarge|increase|${asWanted("big|large|huge")}`, "(?:mas|muy) grandes?|agrand\\w*|aument\\w*", "plus (?:grand|gros)\\w*|grossi\\w*|augment\\w*", "piu grand\\w*|ingrandi\\w*", "maior(?:es)?", "बड\\S*(?= (?:कर|बना|हो|रख|और|दिखा))|大き(?=[くめ])|拡大|[更变變调調放]大|大(?:一?[点點些]|号|號)");
const SMALLER = words(`smaller|shrink|reduce|decrease|${asWanted("small|tiny")}`, "(?:mas|muy) (?:pequen|chic)\\w*|achic\\w*|reduc\\w*", "plus petit\\w*|redui\\w*|rapetiss\\w*|diminu\\w*", "piu piccol\\w*|riduc\\w*|rimpicciol\\w*|diminui\\w*", "menor(?:es)?|reduz\\w*", "छोट\\S*(?= (?:कर|बना|हो|रख|और|दिखा))|小さ(?=[くめ])|縮小|缩小|[更变變调調]小|小(?:一?[点點些]|号|號)");

/** The number a tool sets, and the words that want more or less of it. Read without accents and in lower case. */
const NUMBERS: Readonly<Record<string, { field: string; kind: string; now: (clip: ClipDetail) => unknown; most: number; digits: number; more: RegExp; less: RegExp }>> = {
	editor_set_text: { field: "fontSize", kind: "text", now: ({ style }) => style?.fontSize, most: 400, digits: 0, more: BIGGER, less: SMALLER },
	// In plain words (plain-steps.ts) its size is a multiple of the one it has.
	editor_set_props: { field: "size", kind: "", now: () => 1, most: 5, digits: 2, more: BIGGER, less: SMALLER },
	editor_captions_io: { field: "scale", kind: "", now: () => 1, most: 5, digits: 2, more: BIGGER, less: SMALLER },
	// In plain words its volume is a percentage.
	editor_set_audio: {
		field: "percent", kind: "media", now: ({ volume }) => (typeof volume === "number" ? volume * 100 : undefined), most: 400, digits: 0,
		more: words(`louder|up|raise|increase|boost|higher|${asWanted("loud")}`, "mas (?:alt|fuerte)\\w*|sub[aei]\\w*|aument\\w*", "plus fort\\w*|mont[ea]\\w*|augment\\w*", "piu (?:alt|fort)\\w*|alza\\w*", "mais alt\\w*", "तेज|बढ़|बढ|ऊंच|大き|上げ|[更变變调調]大|大(?:一?[点點些]|声|聲)|[提调調]高"),
		less: words(`quieter|softer|lower|down|decrease|reduce|less|${asWanted("quiet|soft")}`, "mas baj\\w*|baj[ae]\\w*|reduc\\w*", "moins fort\\w*|baiss\\w*|diminu\\w*|redui\\w*", "piu bass\\w*|abbass\\w*|diminui\\w*|riduc\\w*", "mais baix\\w*|(?:a?baix|abaix)\\w*|reduz\\w*", "धीम|कम|घट|小さ|下げ|[更变變调調]小|小(?:一?[点點些]|声|聲)|[降调調]低"),
	},
	// How long a transition takes, or how a title comes in: "faster" is shorter.
	editor_set_transition: {
		field: "duration", kind: "", now: () => undefined, most: 10, digits: 2,
		more: words(`longer|slower|more slowly|less quickly|more time|lengthen|extend|stretch|prolong|slow(?:ed)? down|${asWanted("long|slow")}`, "mas (?:larg|lent)\\w*|mas tiempo|alarg\\w*|prolong\\w*|ralentiz\\w*", "plus (?:long|lent)\\w*|plus de temps|r?allong\\w*|ralenti\\w*|moins (?:vite|rapide)\\w*", "piu (?:lung|lent)\\w*|piu tempo|allung\\w*|rallent\\w*", "mais (?:long|lent|demorad)\\w*|mais tempo|along\\w*|desaceler\\w*", "लंब|लम्ब|धीम|धीर|長く|長め|遅く|ゆっくり|[伸延]ばし|[长慢]|延長"),
		less: words(`shorter|faster|quicker|snappier|more quickly|less slowly|less time|shorten|speed(?:ed)? (?:(?:\\w+ ){1,4})?up|reduce|${asWanted("short|quick|fast|snappy")}`, "mas (?:cort|rapid|breve)\\w*|acort\\w*|aceler\\w*|reduc\\w*", "plus (?:court|rapide|vite|bref|breve)\\w*|raccourci\\w*|acceler\\w*|redui\\w*", "piu (?:cort|veloc|rapid|brev)\\w*|accorci\\w*|acceler\\w*|riduc\\w*", "mais (?:curt|rapid|brev)\\w*|encurt\\w*|aceler\\w*|reduz\\w*", "छोट|तेज|कम|短|速く|早く|縮め|快"),
	},
	editor_set_speed: {
		field: "speed", kind: "media", now: ({ speed }) => speed, most: 8, digits: 2,
		more: words(`faster|quicker|speed(?:ed)? up|accelerat\\w*|${asWanted("fast|quick")}`, "mas (?:rapid|veloz)\\w*|aceler\\w*", "plus (?:vite|rapide)\\w*|acceler\\w*", "piu veloc\\w*", "mais rapid\\w*", "तेज|速く|早く|スピードアップ|快"),
		less: words(`slower|slow(?:ed)? down|slow[ -]?mo(?:tion)?|(?<=^(?:(?:please|now|then|and) )*)slow|${asWanted("slow(?:ed)?")}`, "mas (?:lent|despaci)\\w*|ralentiz\\w*|desaceler\\w*", "(?:plus|moins) (?:lent|vite|rapide)\\w*|ralenti\\w*", "piu lent\\w*|rallent\\w*", "mais (?:lent|devagar)\\w*", "धीम|धीर|遅く|ゆっくり|スロー|慢"),
	},
};

const A_LITTLE = words("a (?:bit|little|tad|touch)|slightly|somewhat|un (?:poco|poquito|peu|po|pochino)|ligeramente|legerement|leggermente|um pouco|um pouquinho", "थोड|少し|ちょっと|やや|一?[点點些]|稍|略");
const A_LOT = words("much|a lot|way|far|really|very|huge|mucho|muy|beaucoup|bien plus|tres|molto|assai|muito|bem", "बहुत|ずっと|とても|かなり|很多|得多|非常|多了");
/** A number of the person's own: "72", "20%", "twice as big". The model writes that one, from the present value. */
const NUMBERED = words("\\d+(?:[.,]\\d+)?\\w*|twice|double|triple|half|normal|original|doble|mitad|double|moitie|doppio|meta|dobro|metade", "\\d|दो ?गु|दुगु|आध|सामान्य|半分|倍|普通|元の|一半|正常|原");

const inPlainLetters = (request: string) => orderWords(request).replace(/['’]/g, " ");

/** "By 20%", "20% bigger". Not "to 20%". */
const BY_A_SHARE =
	/\b(?:by|un|de|del|di|em) (\d+) ?(?:%|percent|por ciento|pour cent|per cento|por cento)|(\d+) ?(?:%|percent) (?:bigger|larger|smaller|louder|quieter|softer|faster|slower|more|less|mas|plus|piu|mais|menos|moins|meno)\b|(\d+) ?(?:%|प्रतिशत|パーセント) ?(?:कम|ज्यादा|बढ|घट|下げ|上げ|大き|小さ)|(?:降低|减少|減少|提高|增加|调低|调高|放大|缩小)了?(\d+) ?%/;
const HALF = words("half|mitad|moitie|meta|metade", "आध|半分|一半");
/** "Twice as big", "3 times faster". */
const TIMES = words("twice|double[ds]?|doble|doppio|dobro|deux fois|two times", "दो ?गु|दुगु|2 ?倍|二倍|[两兩]倍");
const N_TIMES = /(\d+(?:[.,]\d+)?) ?(?:x\b|times\b|veces\b|fois\b|volte\b|vezes\b|गुना|倍)/;

/** "Less big", "not so loud", "meno forte": the other way round. */
const NOT_SO =
	/\b(?:(?<en>less|not (?:be )?(?:so|as|that|too|quite so)|n t be so)|(?<es>no (?:ser |estar )?tan|menos|nao (?:ser |ficar |estar )?tao)|(?<fr>pas (?:etre )?(?:si|aussi)|moins)|(?<it>non (?:essere )?cosi|meno)) (?<how>\p{L}+)/u;
/** Anywhere before the word it is about, and in Hindi, Japanese and Chinese behind it: "Don't make the title any smaller". */
const TURNED = /\b(?:not|t|no(?! \d)|never|without|nunca|ni|sin|pas|ne|n|jamais|sans|non|mai|senza|nao|sem|nem)\b/;
const TURNED_BEHIND = /(?<![\p{L}\p{M}])(?:मत|नही|न|ना|बिना)(?![\p{L}\p{M}])|ない|ません|ず|不|[别別勿]|[没沒]/u;

/** "The music is good but TOO loud", "大きすぎる", "太大声": less of it is wanted. The model's right answer was turned round (2026-12-31). */
const TOO_MUCH = /(?<![\p{L}\p{M}])(?:too|demasiado|trop|troppo) $|[太过過](?:于|於)?$/u;
const TOO_MUCH_BEHIND = /^[\p{L}\p{M}]{0,3}?(?:すぎ|過ぎ)|^ demais(?![\p{L}])/u;

/** Which way a message wants a number to go, and by which word. Null when it wants none, or says both. */
function wayOf({ more, less }: { more: RegExp; less: RegExp }, text: string): { word: string; more: boolean } | null {
	const other = NOT_SO.exec(text);
	if (other?.groups) {
		const { es, fr, it, how } = other.groups;
		const it_is = `${es ? "mas " : fr ? "plus " : it ? "piu " : ""}${how}`;
		const [bigger, smaller] = [more.test(it_is), less.test(it_is)];
		if (bigger !== smaller) return { word: other[0], more: smaller };
	}
	const [up, down] = [more.exec(text), less.exec(text)];
	const found = up ?? down;
	if (!found || (up && down)) return null;
	const before = text.slice(0, found.index).split(/[,.;:!?。、，]/).at(-1) ?? "";
	const clause = `${before}${text.slice(found.index).split(/[,.;:!?。、，]/)[0]}`;
	if (TURNED.test(before) || TURNED_BEHIND.test(clause.replace("不透明", ""))) return null;
	return { word: found[0], more: TOO_MUCH.test(before) || TOO_MUCH_BEHIND.test(text.slice(found.index + found[0].length)) ? !up : !!up };
}

/** Whether `tool`'s number is to become more or less, and what `now` becomes then. Null when the message names a number itself, or wants neither. `exact`: it says by how much. */
function wanted(tool: string, request: string): { word: string; more: boolean; exact: boolean; becomes: (now: number) => number } | null {
	const of = NUMBERS[tool];
	const text = inPlainLetters(request);
	const way = of && wayOf(of, text);
	if (!way) return null;
	const { word, more } = way;
	const share = BY_A_SHARE.exec(text)?.slice(1).find(Boolean);
	const times = HALF.test(text) ? 0.5 : TIMES.test(text) ? 2 : Number(N_TIMES.exec(text)?.[1].replace(",", ".") ?? 0);
	const exact = share ? 1 + (more ? 1 : -1) * (Number(share) / 100) : times === 0.5 || (times && more) ? times : times ? 1 / times : 0;
	if (!exact && NUMBERED.test(text.replace(/\b(?:clips?|clipe|video|title|text|photo|picture) \d+\b/g, " "))) return null;
	const by = A_LITTLE.test(text) ? 1.2 : A_LOT.test(text) ? 2 : 1.5;
	return { word, more, exact: exact > 0, becomes: (now) => Number(Math.min(of.most, exact > 0 ? now * exact : more ? now * by : now / by).toFixed(of.digits)) };
}

const TOO_SMALL = words("(?:too|very|so|way too|a bit) (?:small|tiny|little)|(?:demasiado|muy|tan) (?:pequen|chic)\\w*", "trop petite?s?|troppo piccol\\w*|(?:muito|tao) pequen\\w*|pequen\\w* demais", "(?:बहुत|ज्यादा|काफी) छोट|小さ(?:すぎ|過ぎ)|太小");
const TOO_BIG = words("(?:too|very|so|way too|a bit) (?:big|large|huge)|(?:demasiado|muy|tan) grandes?", "trop (?:grand|gros)\\w*|troppo grand\\w*|(?:muito|tao) grandes?|grandes? demais", "(?:बहुत|ज्यादा|काफी) बड|大き(?:すぎ|過ぎ)|太大");
/** "Bigger" is 1.5 times as big, "too big" two thirds of it. Null: no size is said, or a number. */
export function timesAsBig(request: string): number | null {
	const asked = wanted("editor_captions_io", request);
	if (asked) return asked.becomes(1);
	const text = inPlainLetters(request);
	const [small, big] = [TOO_SMALL.test(text), TOO_BIG.test(text)];
	return small === big || NUMBERED.test(text) ? null : small ? 1.5 : 0.67;
}

/** "2 seconds shorter", "shorten it by 2 seconds": the model made it 2 seconds long. */
const SECONDS = "(\\d+(?:[.,]\\d+)?) ?(?:s|secs?|seconds?|segundos?|secondes?|secondi|सेकंड|秒)";
const SHORTER = new RegExp(`${SECONDS} (?:shorter|less|mas cort\\w*|menos|plus court\\w*|piu cort\\w*|mais curt\\w*|छोट\\S*|कम)|${SECONDS}(?:短く|短縮)|(?:缩短|縮短|短)了?${SECONDS}|\\b(?:shorten|acort\\w*|raccourci\\w*|accorci\\w*|encurt\\w*)\\b.*?\\b(?:by|en|de|di|em) ${SECONDS}|\\b(?:shorter by|mas cort\\w* (?:en|por)|plus court\\w* de|mais curt\\w* em) ${SECONDS}`);
const LONGER = new RegExp(`${SECONDS} (?:longer|more|mas larg\\w*|plus long\\w*|piu lung\\w*|mais long\\w*|ज्यादा|और)|${SECONDS}(?:長く|延長)|(?:延长|延長|加长|加長)了?${SECONDS}|\\b(?:extend|lengthen|alarg\\w*|r?allong\\w*|allung\\w*|along\\w*)\\b.*?\\b(?:by|en|de|di|em) ${SECONDS}|\\b(?:longer by|mas larg\\w* (?:en|por)|plus long\\w* de|mais long\\w* em) ${SECONDS}`);
/** "Longer by 2 seconds" is 2, "2 seconds shorter" -2. 0: it says neither, or both. */
export function secondsMore(words: string): number {
	const [less, more] = [SHORTER, LONGER].map((pattern) => Number((pattern.exec(words)?.slice(1).find(Boolean) ?? "0").replace(",", ".")));
	return less && more ? 0 : more - less;
}

/** How long a transition, or how a clip comes in, is to take, from how long it takes now. Null: nothing is said of it. */
export function lengthAsked(request: string): ((now: number) => number) | null {
	const words = withDigits(saidWords(request));
	const by = secondsMore(words);
	if (by) return (now) => Math.max(0.1, Math.round((now + by) * 100) / 100);
	const seconds = Number(new RegExp(`(?<!\\b(?:at|after|los|dopo|apres|despues de|depois de) )(?<![\\d.,])${SECONDS}(?![a-z])`).exec(words)?.[1].replace(",", ".") ?? 0);
	return seconds > 0 ? () => seconds : (wanted("editor_set_transition", request)?.becomes ?? null);
}

/** The message wants a clip louder or quieter than it is. */
export const louderOrQuieter = (request: string): boolean => wanted("editor_set_audio", request) !== null;

/** `written`, or what the message means where that does not go the way it asks: "bigger" written as the size it has. */
export function asAsked(tool: string, request: string, now: number, written: unknown): number {
	const asked = wanted(tool, request);
	const to = typeof written === "number" ? written : now;
	if (asked?.exact) return asked.becomes(now);
	const goesThere = !asked || (asked.more ? to > now && to <= now * 4 : to < now && to >= now / 5);
	return goesThere ? to : asked.becomes(now);
}

/**
 * What a model wrote for a sound in the tool's own fields, the way the message wants it. "Music is too loud when they
 * talk" came with a volume of 2 beside what makes it quieter then: twice as loud (Qwen 3.5 4B, 2026-12-31). Where a sound
 * goes down and up by itself, its volume is one of these only with a number of the person's own.
 */
export function volumeAsMeant(args: Record<string, unknown>, request: string, now: unknown): Record<string, unknown> {
	const { volume, ...others } = args;
	if (typeof volume !== "number") return args;
	if ((args.ducking || args.volumeAutomation) && !NUMBERED.test(inPlainLetters(request))) return others;
	const has = typeof now === "number" && Number.isFinite(now) ? now : 1;
	return { ...args, volume: Math.round(asAsked("editor_set_audio", request, has * 100, volume * 100)) / 100 };
}

/** More than this take longer to read than they help. */
const MOST = 8;

export interface PresentValues {
	/** For the question about the tool's arguments; empty for a tool, or a message, that needs none. */
	line: string;
	/** What the model wrote for a clip, with the number the message means. */
	corrected: (args: Record<string, unknown>) => Record<string, unknown>;
}

/** `oneChange`: the message asks for one, so "bigger" is about every clip the model named. */
export async function presentValues(
	tool: string,
	clips: ReadonlyArray<{ id: string; kind?: string }>,
	read: (clipId: string) => Promise<ClipDetail | null | undefined>,
	request: string,
	oneChange: boolean,
): Promise<PresentValues> {
	const of = NUMBERS[tool];
	const text = inPlainLetters(request);
	const asked = wanted(tool, request);
	// "Twice as big" is counted from here too. For "Make the title red" its size is not told: it would be written down.
	const told = of && (of.more.test(text) || of.less.test(text) || NUMBERED.test(text));
	const ids = told ? clips.filter(({ kind }) => kind === of.kind).map(({ id }) => id).slice(0, MOST) : [];
	const now = new Map<unknown, number>();
	const alike = new Map<number, string[]>();
	const details = await Promise.all(ids.map((id) => read(id).catch(() => null)));
	for (const [i, detail] of details.entries()) {
		const value = detail && of.now(detail);
		if (typeof value !== "number" || !Number.isFinite(value)) continue;
		const has = Math.round(value * 100) / 100;
		now.set(ids[i], has);
		alike.set(has, [...(alike.get(has) ?? []), ids[i]]);
	}
	const values = [...alike].map(([has, which]) => `${which.join(", ")}: ${of.field} ${has}${asked && has > 0 ? ` (${asked.word}: ${asked.becomes(has)})` : ""}`);
	return {
		line: values.length ? `NOW: ${values.join("; ")}.\n` : "",
		corrected: (args) => {
			const has = now.get(args.clipId);
			return asked && oneChange && has ? { ...args, [of.field]: asAsked(tool, request, has, args[of.field]) } : args;
		},
	};
}

const SOUND_OR_SPEED = words(
	"volume|loud|quiet|sound|audio|mute[ds]?|silent|speed|fast|slow|backwards|reversed?",
	"volumen|sonido|silenci\\w*|velocidad|rapid\\w*|lent\\w*|son|muet\\w*|vitesse|vite|suono|muto|velocita|veloc\\w*|som|mudo|velocidade",
	"आवाज|म्यूट|गति|音量|音声|ミュート|無音|速度|速さ|声音|聲音|静音|靜音",
);

/** "What colour is the title?", "Is the second clip muted?": the timeline alone does not say. */
export const asksHowItIs = (question: string): boolean => looksIn(question).size > 0 || SOUND_OR_SPEED.test(inPlainLetters(question));

/** "What color is the title?": the timeline has the very value, and no picture model has to look (canvas-look.ts). Not "What colors are behind the title?". */
export const asksWhatATitleHas = (question: string): boolean =>
	/^(?:(?:what|which) (?:colou?rs?|fonts?|size)|how (?:big|large)) (?:is|are|do|does|has|have) (?:(?:the|my|this|that|these|those|all|both|first|second|third|last|of) )*(?:titles?|headings?|headlines?|texts?)\b(?! (?:cover|look|appear|show))[^,;]*$/i.test(question.trim());

interface Shown {
	id: string;
	kind?: string;
	text?: string;
	start?: number;
	duration?: number;
	on?: string;
}
/** Which titles are seen over which clip. "Is there any text on the last clip?" was told that the clip is no text. */
export function titlesOverClips(clips: readonly Shown[]): string {
	const ends = ({ start = 0, duration = 0 }: Shown) => start + duration;
	const titles = clips.filter(({ kind }) => kind === "text");
	const footage = clips.filter(({ kind, on }) => kind === "media" && on !== "audio");
	return footage
		.map((clip) => {
			const over = titles.filter((title) => Math.min(ends(clip), ends(title)) - Math.max(clip.start ?? 0, title.start ?? 0) > 0.05);
			return `On the picture while ${clip.id} plays: ${over.map(({ id, text = "" }) => `${id} ${JSON.stringify(text)}`).join(" and ") || "no title"}.`;
		})
		.join("\n");
}

const HOW_LONG = words(
	"long(?:er|est)?|short(?:er|est)?|length|duration|lasts?",
	"larg\\w*|cort\\w*|dur\\w+",
	"court\\w*|longueur|duree",
	"lung\\w*|durata",
	"curt\\w*|duracao",
	"लंब|छोट|अवधि|長[いさ]|短[いさ]|[长長短]",
);
/** How long each clip is, for "Which clip is the longest?": of three of six seconds the model named the last. */
export function howLongEach(question: string, clips: readonly Shown[]): string {
	const footage = clips.filter(({ kind, on }) => kind === "media" && on !== "audio");
	if (footage.length < 2 || footage.length > MOST || !HOW_LONG.test(inPlainLetters(question))) return "";
	const lengths = footage.map(({ duration = 0 }) => Math.round(duration * 100) / 100);
	const [least, most] = [Math.min(...lengths), Math.max(...lengths)];
	if (most - least < 0.05) return `All ${footage.length} clips are ${most} s long: none is longer than the others.`;
	const only = (value: number) => lengths.filter((one) => Math.abs(one - value) < 0.05).length === 1;
	return `How long each clip is: ${footage.map(({ id }, i) => `${id} ${lengths[i]} s${lengths[i] === most && only(most) ? " (the longest)" : lengths[i] === least && only(least) ? " (the shortest)" : ""}`).join(", ")}.`;
}

/** What is seen in a part of the video. For "What happens between 6 and 12 seconds?" the model named the clip after it. */
export function seenBetween(clips: readonly Shown[], { start, end }: { start: number; end: number }): string {
	const at = end - start < 0.05;
	const seen = clips.filter(({ on, kind, start: from = 0, duration = 0 }) => on !== "audio" && (kind === "media" || kind === "text") && (at ? from <= start && from + duration > start : Math.min(from + duration, end) - Math.max(from, start) > 0.05));
	const named = (kind: string) => seen.filter((one) => one.kind === kind).map(({ id, text }) => (text ? `${id} ${JSON.stringify(text)}` : id));
	return `${at ? `At ${start} s` : `From ${start} to ${end} s`}: ${named("media").join(" and then ") || "no clip"} plays; ${named("text").join(" and ") || "no title"} is on the picture.`;
}

/** How one title looks, or one clip plays, for a question about it. */
export function howItIs({ style, volume, speed, reversed, transform }: ClipDetail): string {
	const at = (transform?.positionNorm ?? transform?.position ?? {}) as { x?: unknown; y?: unknown };
	const scale = Number((transform?.scale as { x?: unknown } | undefined)?.x ?? 1) || 1;
	const side = (value: unknown, low: string, high: string) => (Number(value ?? 0.5) < 0.35 ? low : Number(value ?? 0.5) > 0.65 ? high : "");
	const place = [side(at.y, "top", "bottom"), side(at.x, "left", "right")].filter(Boolean).join(" ") || "middle";
	const title = style && [
		`colour ${style.color}`,
		style.backgroundColor && style.backgroundColor !== "transparent" && `on a box of ${style.backgroundColor}`,
		style.strokeColor && Number(style.strokeWidth) > 0 && `outline ${style.strokeColor}`,
		`font ${style.fontFamily}, ${Math.round(Number(style.fontSize) * scale)} pixels`,
	];
	const clip = typeof volume === "number" && [volume === 0 ? "muted" : `volume ${Math.round(volume * 100)}%`, `speed ${speed ?? 1} times`, reversed && "backwards"];
	return [...(title || []), ...(clip || []), `in the ${place} of the picture`].filter(Boolean).join(", ");
}
