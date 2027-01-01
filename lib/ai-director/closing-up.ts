/**
 * What a deleted, shortened or lengthened clip does to those behind it, on a signed-in person's open video. The
 * editor's own steps let them stand: "Delete the first clip" left six seconds of black at the start, and a clip in slow
 * motion lay three seconds over the next one (2026-12-30).
 *
 * The time where no clip plays any more is cut out of every track, as "Ripple Delete All Tracks" does it, but nothing
 * is lost that nobody named: a title that stood over the deleted clip stands over the next one then, and with a sound
 * that runs through the gap it stays open, and the person is told of it. For a longer clip, what follows moves back.
 * Captions stay with the clip they stand over, with what is said in it.
 *
 * Pure. agent-loop.ts runs the steps when the whole message is done: the times in it are those the person saw.
 */

import { said } from "./phrasing";
import { atPlace, readPlaces, saysOnly } from "./place-words";
import type { Room, Step, TimelineClip } from "./plain-steps";
import { soundOf } from "./sound-words";
import { timesIn } from "./times-said";
import { plain } from "./translate-request";

/** A clip with the kind of track it is on. */
export interface Row extends TimelineClip {
	on?: string;
	/** Its file, of a clip on a track for sound. */
	name?: string;
}
export interface Stretch {
	start: number;
	end: number;
}

/** Shorter than a frame or two is no gap. */
const LEAST = 0.08;
/** A time that is said for a gap may be this far beside it. */
const NEAR = 0.6;
/** More than this at once are not moved one by one. */
const MOST_MOVED = 80;

const rounded = (value: number) => Math.round(value * 1000) / 1000;
const span = ({ start = 0, duration = 0 }: Row): Stretch => ({ start, end: start + duration });
const meets = (a: Stretch, b: Stretch) => a.start < b.end - LEAST && a.end > b.start + LEAST;
export const isFootage = ({ kind, on }: Row) => kind === "media" && (on === "video" || on === "image");
export const isASound = ({ kind, on }: Row) => kind === "media" && on === "audio";

/** What is left of `from` where none of `taken` is. */
function without(from: readonly Stretch[], taken: readonly Stretch[]): Stretch[] {
	return taken
		.reduce<Stretch[]>((left, one) => left.flatMap((part) => [{ start: part.start, end: Math.min(part.end, one.start) }, { start: Math.max(part.start, one.end), end: part.end }].filter(({ start, end }) => end > start)), [...from])
		.filter(({ start, end }) => end - start > LEAST)
		.sort((a, b) => a.start - b.start);
}

/** These rows as they stand once those cuts are made, in the order they ran. */
export function withCuts(rows: readonly Row[], cuts: ReadonlyArray<Record<string, unknown>>): Row[] {
	return cuts.reduce<Row[]>((left, { start, end, trackIds }) => {
		const [from, to] = [Number(start), Number(end)];
		const at = (time: number) => (time <= from ? time : Math.max(from, time - (to - from)));
		return left.flatMap((row) => {
			if (Array.isArray(trackIds) && !trackIds.includes(row.track)) return [row];
			const { start: was, end: until } = span(row);
			const duration = at(until) - at(was);
			return duration > LEAST ? [{ ...row, start: at(was), duration }] : [];
		});
	}, [...rows]);
}

/** That clip cut at that time. Its second part is `second`. */
const cutApart = (rows: readonly Row[], { clipId, time }: Record<string, unknown>, second: string): Row[] =>
	rows.flatMap((row) => {
		const [{ start, end }, at] = [span(row), Number(time)];
		return row.id === clipId && at > start && at < end ? [{ ...row, duration: at - start }, { ...row, id: second, start: at, duration: end - at }] : [row];
	});

/** How far that row moves back in it. */
const inRoom = (row: Row, room: Room) => room.reduce((sum, { at, by, under }) => (row.id !== under && span(row).start >= at - LEAST ? sum + by : sum), 0);
/** What stood there moves back, also a clip that is gone by now: its gap does. */
const withRoom = (rows: readonly Row[], room: Room): Row[] => rows.map((row) => (row.on === "background" || row.kind === "caption" ? row : { ...row, start: rounded(span(row).start + inRoom(row, room)) }));

/**
 * These rows with nothing done to them but the cuts of a message, in the order they ran: time that was cut out, clips
 * cut in two (`second`), and time put in to make room (`room`, the same one for each clip that moved back in it).
 */
export const asCut = (rows: readonly Row[], cuts: ReadonlyArray<{ args: Record<string, unknown>; second?: string; room?: Room }>): Row[] =>
	cuts.reduce<Row[]>((left, { args, second, room }, i) => {
		if (room) return room === cuts[i - 1]?.room ? left : withRoom(left, room);
		return second ? cutApart(left, args, second) : withCuts(left, [args]);
	}, [...rows]);

/** What was done to clips beside where they stand now: for the captions. */
export interface Edits {
	/** What stood where when the captions were written, or went along last, with the cuts since. Not given: as the message began. */
	said?: readonly Row[];
	/** The clips that were trimmed since, with the seconds of the video that they lost of their beginning. */
	trimmed?: ReadonlyMap<string, number>;
	/** The copies the message made. */
	copies?: ReadonlyArray<{ of: string; copy: string }>;
	/** Clips that are seen and not heard: what is said over them is said elsewhere. */
	silent?: ReadonlySet<string>;
}
interface Part {
	from: number;
	to: number;
	start?: number;
	end?: number;
}

/** Where that stretch of the time that a clip had is heard now. `lost`: what a trimmed one lost of its beginning. */
function heardNow(was: Row, { start: from, end: to }: Stretch, is: Row, lost?: number): Part[] {
	const [old, now] = [span(was), span(is)];
	const begins = old.start + (lost ?? 0);
	const plays = now.end - now.start;
	// Trimmed, it plays as fast as before.
	const pace = lost === undefined && Math.abs(plays - (old.end - old.start)) > LEAST ? plays / (old.end - old.start) : 1;
	const at = (time: number) => rounded(now.start + (time - begins) * pace);
	const [first, last] = [Math.max(from, begins), Math.min(to, pace === 1 ? begins + plays : old.end)];
	return last - first > LEAST ? [{ from: rounded(first), to: rounded(last), start: at(first), end: at(last) }] : [];
}

/**
 * Where each stretch of the video is heard once these clips stand where they do now: for the captions. A caption is of
 * the voice on a track of its own that speaks there, else of the clip that is heard on the row with the most footage,
 * else of a sound whose name does not say what it is. `staysOpen`: a gap is not cut out, with what was said in it.
 */
function heardWhere(before: readonly Row[], now: readonly Row[], later: (row: Row) => number, { trimmed, silent, copies = [] }: Edits, staysOpen: boolean): Part[] {
	const [was, is] = [before, now].map((rows) => new Map(rows.map((row) => [row.id, row])));
	/** A copy lies over its original until it is put behind it: what it says there is written once, and again where it plays then. */
	const unplaced = copies.filter(({ of, copy }) => {
		const [one, two] = [was.get(of), was.get(copy)];
		return !one || !two || Math.abs(span(one).start - span(two).start) < LEAST;
	});
	const footage = before.filter((row) => isFootage(row) && !unplaced.some(({ copy }) => copy === row.id));
	const onTrack = (track?: string) => footage.reduce((sum, row) => (row.track === track ? sum + (row.duration ?? 0) : sum), 0);
	const byTrack = footage.sort((a, b) => onTrack(b.track) - onTrack(a.track));
	const sounds = (what: "voice" | null) => before.filter((row) => isASound(row) && soundOf(row.name) === what);
	const speaking = [...sounds("voice"), ...byTrack.filter(({ id }) => !silent?.has(id)), ...sounds(null), ...byTrack.filter(({ id }) => silent?.has(id))];
	const plays = now.filter(isFootage).map(span);
	// "Delete the last clip but keep its sound" lays that on a track of its own.
	const heardStill = now.filter((row) => isASound(row) && (soundOf(row.name) !== "music" || !before.some(({ id }) => id === row.id))).map(span);
	const taken: Stretch[] = [];
	const parts = speaking.flatMap((row) => {
		const its = without([span(row)], taken);
		taken.push(span(row));
		const here = is.get(row.id);
		const again = unplaced.flatMap(({ of, copy }) => (of === row.id ? (is.get(copy) ?? []) : [])).filter((copy) => !here || Math.abs(span(copy).start - span(here).start) > LEAST);
		const heard = here ? its.flatMap((one) => heardNow(row, one, here, trimmed?.get(row.id))) : [];
		const asBefore = heard.every(({ from, to, start = 0, end = 0 }) => Math.abs(start - from) < 0.01 && Math.abs(end - to) < 0.01);
		// What it says no more is gone where a clip plays now, and where its place stays empty. Else it goes with the gap.
		const rest = without(its, heard.map(({ from, to }) => ({ start: from, end: to })));
		const gone = without(staysOpen ? rest : without(rest, without(rest, plays)), heardStill).map(({ start, end }) => ({ from: rounded(start), to: rounded(end) }));
		return [...(asBefore && !again.length ? [] : heard), ...gone, ...again.flatMap((copy) => its.flatMap((one) => heardNow(row, one, copy)))];
	});
	const last = Math.max(0, ...now.filter(({ kind }) => kind === "caption").map((row) => span(row).end));
	// Where no clip plays, they go back with the rest.
	const between = without([{ start: 0, end: last }], taken).flatMap(({ start, end }) => (later({ id: "", start }) > 0 ? [{ from: start, to: end, start: rounded(start + later({ id: "", start })), end: rounded(end + later({ id: "", start })) }] : []));
	return [...parts, ...between];
}

const EMPTY = "(?:empty|black|blank|silent) (?:spaces?|parts?|spots?|bits?|sections?|stretch(?:es)?)|(?:espacios?|partes?|espaces?|parties?|spazi?o?|parti|espacos?) (?:vacios?|vides?|vuot[io]|vazios?|negr[oa]s?|noire?s?|ner[oie]|pret[oa]s?)";
const GAP = new RegExp(`\\b(?:gaps?|holes?|ripple\\w*|huecos?|trous?|buc[ho]i?|burac?os?|lacun[ae]s?|vacios?|vides?|vuot[io]|${EMPTY})\\b|गैप|खाली जगह|隙間|すきま|ギャップ|空白|间隙|空隙|間隙`, "u");
const LEAVES_IT = /\b(?:leave|leaving|keep|keeping|deja\w*|mant[ei]\w*|laiss\w*|gard\w*|lasci\w*|deix\w*)\b|छोड|रहने|残|そのまま|留/;
const SHUTS_IT = /\b(?:clos\w*|fill\w*|cierr\w*|cerr\w*|rellen\w*|ferm\w*|combl\w*|chiu\w*|riempi\w*|fech\w*|preench\w*)\b|बंद|भर|詰|閉|埋|[关關填合]/;
const NOT = /\b(?:don t|do not|not|never|without|sin|sans|senza|sem|ne|pas|non|nao|nunca|no(?= (?:cierr|cerr|rellen|dej|qued|gaps?|holes?)))|बिना|मत|नही|ない|ずに|せず|[不别別]/;
const CLAUSES = /[,.;:!?。、，；]|\b(?:but|and|then|pero|y|luego|mais|et|puis|ma|e|poi|mas|depois)\b|लेकिन|और|फिर|然后|然後|但/;

/** What the message says of a gap: that it is to close, or to stay. Null: nothing. */
export function saysOfTheGap(request: string): "close" | "stay" | null {
	const words = plain(said(request)).replace(/['’]/g, " ");
	const told = words.split(CLAUSES).find((clause) => GAP.test(clause));
	if (told === undefined) return null;
	// "Without leaving a gap" closes it, and "without closing the gap" does not: both were read as "leave it" (2026-12-30).
	return (LEAVES_IT.test(told) ? !NOT.test(told) : NOT.test(told) && SHUTS_IT.test(told)) ? "stay" : "close";
}

/** To shut one, by its verb. "Remove" and "delete" are among them: the gap itself is what they take. */
const SHUTS =
	"clos(?:e|ed|ing)|remove|delete|fill|fix|eliminate|get rid of|cut(?: out)?|take out|ci?err(?:a|ar|e|en)|elimin(?:a|ar|e|er|ez|are)|quit(?:a|ar|e)|rellen(?:a|ar|e)|borr(?:a|ar|e)|ferme[rz]?|supprime[rz]?|enleve[rz]?|retire[rz]?|bouche[rz]?|comble[rz]?|chiud(?:i|ere|a)|togli(?:ere)?|rimuov(?:i|ere)|riempi(?:re)?|fech(?:e|a|ar)|remov(?:a|er)|tir(?:e|a|ar)|preench(?:a|er)";
const THE_GAP = `(?:(?:#\\d|\\d+(?:[.,]\\d+)? ?(?:s|secs?|seconds?)|up|the|all|any|every|this|that|these|those|of|my|black|empty|blank|ugly|annoying|big|little|small|weird|remaining|el|los|la|las|todos|ese|esos|este|estos|le|les|tous|ce|ces|il|i|gli|lo|tutti|quel|quei|questo|questi|o|os|a|as|esse|esses|este|estes) )*(?:gaps?|holes?|huecos?|trous?|buc[ho]i?|burac?os?|${EMPTY})`;
const ONLY_THAT = new RegExp(
	`(?<![\\p{L}\\p{M}])(?:${SHUTS}) ${THE_GAP}(?![\\p{L}\\p{M}])|(?:गैप|खाली जगह) ?(?:को )?(?:बंद|हटा|भर)[^ ।]*(?: (?:कर|दो|दे|दी)[^ ।]*)*|(?:隙間|すきま|ギャップ)を?(?:全部|すべて)?(?:詰め|閉じ|なくし|無くし|消し|削除|埋め)|(?:去掉|关闭|關閉|消除|删除|刪除|删掉|刪掉|合上|填上?)[^，。]{0,14}(?:空隙|空白|间隙|間隙)|(?:空隙|空白|间隙|間隙)(?:都|全部|全都)?(?:去掉|关闭|關閉|关上|關上|消除|删除|刪除|删掉|刪掉|合上|填上)`,
	"u",
);

/** "There is a gap after the first clip, close it". */
const CLOSES_IT = new RegExp(
	`(?<![\\p{L}\\p{M}])(?:(?:close|remove|delete|fix|fill|cut|get rid of) (?:it|them|that|this|those|these)|take (?:it|them) out|(?:ci?err|elimin|quit|borr|rellen)(?:a|ar)l[oa]s?|(?:ferme|supprime|enleve|retire|bouche|comble)[rz]? (?:les?|la|ca)|(?:chiudi|elimina|togli|rimuovi|riempi)l[oi]|(?:feche|fecha|remova|remove|tire|tira|elimine|elimina)(?: (?:os?|eles?|isso))?)(?: (?:up|out|please|now|for me|por favor|per favore|s il (?:te|vous) plait))*[^\\p{L}\\p{N}]*$|(?:उसे|इसे|उन्हें|इन्हें) (?:बंद|हटा|भर)[^ ।]*(?: (?:कर|दो|दे|दी)[^ ।]*)*[^\\p{L}\\p{M}]*$|(?:隙間|すきま|ギャップ)が[^。]{1,8}(?:詰め|閉じ|なくし|無くし|消し|削除|埋め)|(?:空隙|空白|间隙|間隙)[，,。 ]+(?:请|請|帮我|幫我|把它们?|把它們?)*(?:去掉|关闭|關閉|关上|關上|消除|删除|刪除|删掉|刪掉|合上|填上)`,
	"u",
);
/** "Did you close the gap?" */
const ASKS = /^\W*(?:did|have|has|had|is|are|was|were|does|do|why|how|what|where|when)\b/;
/** What else may be said of a gap: that it is there, where it is, and how it looks. A clip beside it is known by `readPlaces`. */
const SAID_OF_IT = new RegExp(
	`(?<![\\p{L}\\p{M}])(?:${SHUTS}|(?:ci?err|elimin|quit|borr|rellen)(?:a|ar)l[oa]s?|(?:chiudi|elimina|togli|rimuovi|riempi)l[oi]|${THE_GAP}|there|s|is|are|was|we|have|has|had|got|see|noticed|found|left|still|over|here|up|only|after|before|behind|between|beside|at|start|beginning|end|middle|timeline|project|(?<=(?:clips?|clipe|shots?|scenes?|and|y|et|e) )\\d{1,2}|#\\d|second|seconds|sec|long|hay|que|queda[n]?|veo|tengo|un|unos|despues|antes|detras|tras|entre|inicio|principio|comienzo|final|medio|mitad|linea|tiempo|ahi|aqui|puedes|podrias|y a|il|tu|peux|pourrais|vous|pouvez|reste|restent|vois|apres|avant|derriere|debut|fin|milieu|timeline|c|ci|sono|vedo|dopo|prima|dietro|tra|fra|inizio|fine|meta|puoi|potresti|tem|ha|pode|poderia|voce|existe[m]?|vejo|depois|antes|apos|atras|inicio|fim|meio|linha|ele|eles)(?![\\p{L}\\p{M}\\p{N}])|गैप|खाली जगह|(?:बंद|हटा|भर)[^ ।]*(?: (?:कर|दो|दे|दी)[^ ।]*)*|(?<![\\p{L}\\p{M}])(?:बीच|बाद|पहले|पीछे|शुरू|शुरुआत|अंत|टाइमलाइन|काली|काला|है|हैं|और|मेरे|मेरी)(?![\\p{L}\\p{M}])|隙間|すきま|ギャップ|空白|詰め|閉じ|なくし|無くし|消し|削除|埋め|ある|あり|あいて|空いて|開いて|います|いる|ます|から|ので|(?<!最)(?:後ろ|後)|あと|前|間|あいだ|タイムライン|空隙|间隙|間隙|去掉|关闭|關閉|关上|關上|消除|删除|刪除|删掉|刪掉|合上|填上?|之间|之間|中间|中間|(?<![最])(?:后面|後面|之后|之後|后|後)|前面|之前|还有|還有|有|黑|(?<!第)一[个個]|时间线|時間線`,
	"gu",
);

/**
 * "Close the gap", and nothing else: no clip to take away before it. "Lose the second clip and close the gap" and "The
 * second clip is boring, get rid of it and close the gap" were told that there is none (2026-12-31).
 */
export function closesGapsAlone(request: string): boolean {
	if (saysOfTheGap(request) !== "close") return false;
	const words = plain(said(request)).replace(/[’'-]/g, " ").replace(/\s+/g, " ").trim();
	const it = CLOSES_IT.test(words);
	if ((!it && !ONLY_THAT.test(words)) || (!it && ASKS.test(words)) || (words.match(new RegExp(`(?<![\\p{L}\\p{M}])(?:${SHUTS})(?![\\p{L}\\p{M}])`, "gu"))?.length ?? 0) > 1) return false;
	const { named, others } = readPlaces(request);
	return !others && named.every(({ beside, numbered }, i) => beside || (numbered && named[i - 1]?.beside)) && saysOnly(timesIn(words).text, SAID_OF_IT);
}

/** Up to its last clip, where in the video none plays. */
export function gapsIn(rows: readonly Row[]): Stretch[] {
	const footage = rows.filter(isFootage).map(span);
	return without([{ start: 0, end: Math.max(0, ...footage.map(({ end }) => end)) }], footage);
}

/** Which of them a message means: beside the clip it names ("after the first clip"), else all of them. */
export function gapsMeant(request: string, rows: readonly Row[]): Stretch[] {
	const gaps = gapsIn(rows);
	if (gaps.length < 2) return gaps;
	/** "The gap at 6 seconds", "the 3 second gap". */
	const { times } = timesIn(plain(said(request)).replace(/['’]/g, " "));
	const isThen = ({ start, end }: Stretch) => times.every((time) => (time > start - NEAR && time < end + NEAR) || Math.abs(end - start - time) < NEAR);
	const clips = rows.filter(isFootage).map(span).sort((a, b) => a.start - b.start);
	const named = readPlaces(request).named.flatMap(({ kind, places }) => (kind === "title" ? [] : places.flatMap((place) => atPlace(clips, place) ?? [])));
	return gaps.filter((gap) => isThen(gap) && named.every((clip) => Math.abs(clip.end - gap.start) < LEAST || Math.abs(clip.start - gap.end) < LEAST));
}

/** "6–12 s, 18–20 s", for the person. */
export const inSeconds = (gaps: readonly Stretch[]): string =>
	[...gaps].sort((a, b) => a.start - b.start).map(({ start, end }) => `${Number(start.toFixed(1))}–${Number(end.toFixed(1))} s`).join(", ");

const isIn = (row: Row, gap: Stretch) => span(row).start >= gap.start - LEAST && span(row).end <= gap.end + LEAST;
const called = ({ kind, text, on }: Row) => (text ? `${kind === "caption" ? "caption" : "title"} "${text}"` : on === "audio" ? "sound" : (kind ?? "clip"));

/** What went with a gap is told, by the model or as it stands here. */
export const GONE_WITH_IT = "Gone with it, for it stood there alone:";
const cut = ({ start, end }: Stretch, trackIds?: string[], gone: readonly Row[] = []): Step => ({
	tool: "editor_edit_clip",
	args: { op: "rippleDeleteRange", start: rounded(start), end: rounded(end), ...(trackIds ? { trackIds } : {}) },
	says: `closed the gap of ${rounded(end - start)} s that was left at ${rounded(start)} s: what follows moved up${gone.length ? `. ${GONE_WITH_IT} the ${gone.slice(0, 3).map(called).join(", the ")}` : ""}`,
});
const lastFirst = (stretches: readonly Stretch[]) => [...stretches].sort((a, b) => b.start - a.start);

/**
 * The steps that cut these stretches out of the video, the last one first: the times of the others stay right. A title
 * that stands in one alone stays where it can, over the clip that moves up: "Close the gap" did not name it.
 */
export function cutOut(stretches: readonly Stretch[], rows: readonly Row[] = []): Step[] {
	const last = Math.max(0, ...rows.filter(isFootage).map((row) => span(row).end));
	const closed: Stretch[] = [];
	return lastFirst(stretches).flatMap((one) => {
		const alone = rows.filter((row) => !isFootage(row) && row.on !== "background" && isIn(row, one));
		const stays = alone.length > 0 && one.end <= last + LEAST && alone.every(({ kind, on }) => kind !== "caption" && on !== "audio");
		const steps = (stays && cutAround(one, alone, rows, closed)) || [cut(one, undefined, alone)];
		closed.push(one);
		return steps;
	});
}

/** The same without what stands in one of them alone, which stays at its time. Null: another would lie over it then. */
function cutAround(gap: Stretch, alone: readonly Row[], rows: readonly Row[], laterGaps: readonly Stretch[]): Step[] | null {
	const tracks = new Set(alone.map(({ track }) => track));
	const long = gap.end - gap.start;
	const nowAt = (row: Row) => laterGaps.reduce((at, one) => (one.end <= span(row).start + LEAST ? at - (one.end - one.start) : at), span(row).start);
	const behind = rows.filter((row) => row.on !== "background" && row.on !== "audio" && !isFootage(row) && row.kind !== "caption" && span(row).start >= gap.end - LEAST);
	const after = behind.map((row) => ({ row, start: nowAt(row) - long }));
	if (after.some(({ row, start }) => alone.some((one) => meets(span(one), { start, end: start + (row.duration ?? 0) })))) return null;
	const others = [...new Set(rows.flatMap(({ track }) => (track && !tracks.has(track) ? [track] : [])))];
	return [
		cut(gap, others),
		...after.filter(({ row }) => tracks.has(row.track)).map(({ row, start }) => ({ tool: "editor_edit_clip", args: { op: "move", clipId: row.id, time: rounded(start) } })),
	];
}

/**
 * Where a clip lies over the next on its track now, and by how much: a longer one, or one that starts later ("start the
 * second clip 2 seconds later"). One that was moved to before others lies where it was put.
 */
function overlaps(before: readonly Row[], now: readonly Row[], moved: ReadonlySet<string>): Array<Room[number] & { under: string }> {
	const was = new Map(before.map((row) => [row.id, row]));
	const found: Array<Room[number] & { under: string }> = [];
	for (const track of new Set(now.filter(isFootage).map(({ track }) => track))) {
		const row = now.filter((one) => one.track === track && isFootage(one)).sort((a, b) => span(a).start - span(b).start);
		row.slice(1).forEach((next, i) => {
			const [one, by] = [row[i], span(row[i]).end - span(next).start];
			const [oneWas, nextWas] = [was.get(one.id), was.get(next.id)];
			const wasThere = oneWas && nextWas && !moved.has(next.id) && !(moved.has(one.id) && span(oneWas).start > span(nextWas).start);
			if (by > LEAST && wasThere && !meets(span(oneWas), span(nextWas))) found.push({ at: span(next).start, by, under: one.id });
		});
	}
	return found;
}

/**
 * What is still to do once the steps of a message have run. `moved` are the clips it moved itself: where they stood is
 * to be empty. "stay": every gap is, and only what a clip lies over makes room for it.
 */
export function closingUp(before: readonly Row[], now: readonly Row[], moved: ReadonlySet<string>, gaps: "all" | "stay" | "ours" = "ours", edits: Edits = {}): { steps: Step[]; left: Stretch[] } {
	const over = overlaps(before, now, moved);
	const later = (row: Row) => inRoom(row, over);
	/**
	 * With the captions gone along, and then the time cut out that no clip plays in: what stood in it goes with it, and
	 * "Speed up the first clip" lost words in the captions that are still heard (2026-12-31).
	 */
	const close = (was: readonly Row[], is: readonly Row[], roomFor: (row: Row) => number = () => 0, staysOpen = gaps === "stay"): { steps: Step[]; left: Stretch[] } => {
		const parts = is.some(({ kind }) => kind === "caption") ? heardWhere(edits.said ?? before, is, roomFor, edits, staysOpen) : [];
		const rows = parts.length ? is.flatMap((row) => (row.kind === "caption" ? alongWith(row, parts) : [row])) : is;
		const { steps, left } = gaps === "stay" ? { steps: [], left: [] } : closed(was, rows, moved, gaps === "all");
		if (left.length && !staysOpen) return close(was, is, roomFor, true);
		return { steps: [...(parts.length ? [{ tool: "editor_captions_io", args: { op: "retime", parts }, says: "the captions went along with their clips" }] : []), ...steps], left };
	};
	if (!over.length) return close(before, now);
	const behind = now.filter((row) => row.kind !== "caption" && row.on !== "background" && later(row) > 0).sort((a, b) => span(b).start - span(a).start);
	if (behind.length > MOST_MOVED) return { steps: [], left: [] };
	const moves = behind.map((row, i): Step => ({ tool: "editor_edit_clip", args: { op: "move", clipId: row.id, time: rounded(span(row).start + later(row)) }, room: over, ...(i ? {} : { says: `what comes after it moved back, to make room${over.some(({ under }) => !moved.has(under)) ? " for the longer clip" : ""}` }) }));
	// "Slow down the first clip and speed up the second": what is shorter now leaves its gap where it has moved to.
	const { steps, left } = close(withRoom(before, over), withRoom(now, over), later);
	return { steps: [...moves, ...steps], left };
}

/** A caption's row where the middle of it is heard now. */
function alongWith(row: Row, parts: readonly Part[]): Row[] {
	const { start, end } = span(row);
	const part = parts.find(({ from, to }) => (start + end) / 2 >= from && (start + end) / 2 < to);
	if (!part) return [row];
	if (part.start === undefined || part.end === undefined) return [];
	const [begins, ends, pace] = [part.start, part.end, (part.end - part.start) / (part.to - part.from)];
	const at = (time: number) => Math.min(ends, Math.max(begins, begins + (time - part.from) * pace));
	return [{ ...row, start: at(start), duration: at(end) - at(start) }];
}

/** The time that footage has left, cut out where nothing is lost with it. */
function closed(before: readonly Row[], now: readonly Row[], moved: ReadonlySet<string>, all: boolean): { steps: Step[]; left: Stretch[] } {
	const footage = now.filter(isFootage).map(span);
	const last = Math.max(0, ...footage.map(({ end }) => end));
	const stood = before.filter((row) => isFootage(row) && !moved.has(row.id)).map(span);
	const others = now.filter((row) => !isFootage(row) && row.on !== "background");
	const empty = without(stood, [...footage, ...before.filter(({ id }) => moved.has(id)).map(span)]);
	// Behind the last clip the video just ends sooner, unless a title still stands there.
	const gaps = merged(empty).filter((gap) => gap.end <= last + LEAST || others.some((row) => meets(span(row), gap)));
	if (all) return { steps: cutOut(gaps, now), left: [] };
	const [steps, left, shut]: [Step[], Stretch[], Stretch[]] = [[], [], []];
	for (const gap of lastFirst(gaps)) {
		const inIt = others.filter((row) => row.kind !== "caption" && meets(span(row), gap));
		const alone = inIt.filter((row) => isIn(row, gap));
		const around = inIt.some(({ on }) => on === "audio") || (alone.length && gap.end > last) ? null : alone.length ? cutAround(gap, alone, now, shut) : [cut(gap)];
		if (around) {
			shut.push(gap);
			steps.push(...around);
		} else left.unshift(gap);
	}
	// As they lie once the others are closed.
	const sooner = ({ start }: Stretch) => shut.reduce((sum, one) => (one.end <= start + LEAST ? sum + one.end - one.start : sum), 0);
	return { steps, left: left.map((gap) => ({ start: gap.start - sooner(gap), end: gap.end - sooner(gap) })) };
}

const ON_TOP = /\b(?:on top|over|above|overlay\w*|layer\w*|pip|picture in picture|encima|sobre|superpo\w*|dessus|superpos\w*|sopra|sovrappo\w*|em cima|sobrepo\w*)\b|ऊपर|上に|重ね|叠|疊|上面|上方/;

/**
 * A copy of a clip plays right after it, as a copied title does, and what follows moves back. The editor lays it over
 * the clip it was made of, on a row of its own: nothing is seen of it there, and "Duplicate the first clip" seemed to
 * have done nothing (2026-12-30). Null: a copy stays where the editor laid it.
 */
export function afterTheOriginals(request: string, copies: ReadonlyArray<{ of: string; copy: string }>, now: readonly Row[]): Step[] | null {
	const rows = now.map((row) => ({ ...row }));
	const pairs = copies.flatMap(({ of, copy }) => {
		const [one, two] = [rows.find(({ id }) => id === of), rows.find(({ id }) => id === copy)];
		return one && two && isFootage(one) && isFootage(two) && one.track !== two.track && Math.abs(span(one).start - span(two).start) < LEAST ? [{ one, two }] : [];
	});
	if (!pairs.length) return [];
	if (ON_TOP.test(plain(said(request))) || rows.filter(({ kind }) => kind !== "caption").length > MOST_MOVED) return null;
	const steps: Step[] = [];
	const put = (row: Row, start: number, more: Record<string, unknown>, how: Pick<Step, "room" | "says">) => {
		row.start = rounded(start);
		steps.push({ tool: "editor_edit_clip", args: { op: "move", clipId: row.id, time: row.start, ...more }, ...how });
	};
	for (const { one, two } of pairs.sort((a, b) => span(b.one).start - span(a.one).start)) {
		const { end } = span(one);
		// The captions go along with their clips (closingUp).
		const behind = rows.filter((row) => row !== two && row.kind !== "caption" && row.on !== "background" && !pairs.some((pair) => pair.two === row && pair.one !== one && span(row).start < end) && span(row).start >= end - LEAST);
		const room = [{ at: end, by: one.duration ?? 0 }];
		for (const row of behind.sort((a, b) => span(b).start - span(a).start)) put(row, span(row).start + (one.duration ?? 0), {}, { room });
		const own = two.track;
		two.track = one.track;
		put(two, end, { trackId: one.track }, { says: "the copy plays right after the original now, and what came after it moved back" });
		if (own && !rows.some(({ track }) => track === own)) steps.push({ tool: "editor_edit_track", args: { op: "delete", trackId: own } });
	}
	return steps;
}

/** Clips on two tracks can leave the same time empty. */
function merged(stretches: readonly Stretch[]): Stretch[] {
	return stretches.reduce<Stretch[]>((out, one) => {
		const last = out.at(-1);
		if (last && one.start <= last.end + LEAST) last.end = Math.max(last.end, one.end);
		else out.push({ ...one });
		return out;
	}, []);
}
