/**
 * "Mute the video but keep the music", "mute everything except the voiceover", "delete the last clip but keep its sound":
 * a sound that goes on as it is beside an order for the clips it lies under. The order was done without that half: the
 * music went quiet with the clips, and with a deleted clip its sound was gone (2026-12-31).
 *
 * Pure. what-stays.ts finds the half that says so, and agent-loop.ts holds every step of the message to it.
 */

import type { Row } from "./closing-up";
import type { Step } from "./plain-steps";
import { clipsOfSound, NARRATION, MUSIC, type SoundTrack, soundTracksNamed } from "./sound-words";
import { rounded } from "./times-said";
import { plain } from "./translate-request";

/** On a track of its own, or `its`: what is heard of a clip itself. */
export type KeptSound = SoundTrack | "its";

const ITS_SOUND = /(?<![\p{L}\p{N}])(?:sounds?|audio|sonido|son|suono|som)(?![\p{L}\p{N}])|आवाज|ऑडियो|साउंड|音声?(?!楽)|[声聲]音|音[频頻]|原[声聲]/u;
/** The sounds that the halves of a message name which say what stays. */
export const keptSounds = (stays: readonly string[]): KeptSound[] => {
	const tracks = stays.flatMap(soundTracksNamed);
	return tracks.length ? [...new Set(tracks)] : stays.some((clause) => ITS_SOUND.test(plain(clause))) ? ["its"] : [];
};

/** Who speaks in the clips. A voice-over has a track of its own. */
const VOICES = [
	[/(?<![\p{L}\p{N}])(?:voices?(?! ?-?overs?)|speech|speaking|talking|dialog(?:ue)?s?|voz(?! e[nm] off)|voces|vozes|di[aá]logos?|voix(?! off)|voc[ei](?! fuori campo)|dialog(?:o|hi)|parlato|falas?)(?![\p{L}\p{N}-])/giu, "audio"],
	[/आवाज\u093c?(?:ें|ों)|आवा\u095b(?:ें|ों)/gu, "आवाज"],
	[/(?:人|[说說]?[话話])[声聲](?!音)|[對对][话話]/gu, "声音"],
	// "音楽を消して声は残して" has nothing between its halves.
	[/(?<=[てで])(?:話し|しゃべり)?声(?!音)/gu, "、音声"],
	[/(?:話し|しゃべり)?(?<![音原])声(?!音)|会話|セリフ|台詞/gu, "音声"],
] as const;
/** "Get rid of the music and keep THE VOICES": that is the sound of the clips. */
export const voicesAsSound = (request: string): string => VOICES.reduce((text, [voices, sound]) => text.replace(voices, sound), request);

const THE = "(?:(?:the|my|our|that|this|la|el|los|las|mi|le|les|ma|il|lo|i|gli|mia|a|o|as|os|minha) |l )*";
const ONE = `${THE}(?:(?:background|original|loud|soft) )?(?:${MUSIC}|${NARRATION})`;
/** "The music", "the music and the voiceover". */
export const SOUNDS_THERE = `${ONE}(?: (?:and|or|nor|y|o|et|ou|e|ed) ${ONE})?`;
/** "Mute everything BUT THE MUSIC". "Ne coupe pas la musique" is no such half: "pas" wants a comma, or "mais". */
export const LEFT_OUT = [
	"but(?: not)?|(?:and )?not|except(?:ing)?(?: for)?|with the exception of|apart from|aside from|other than|besides|save for",
	"menos|excepto|salvo|aparte de|(?:a|con) excepcion de|(?:pero|y|(?<=[,;] ?)) ?no",
	"sauf|excepte|hormis|a part|a l exception de|(?:mais|et|(?<=[,;] ?)) ?pas",
	"tranne|eccetto|a parte|(?:ad?|con l) eccezione dell?a?|(?:ma|e|(?<=[,;] ?)) ?non",
	"exceto|fora|tirando|com excecao d[aeo]|(?:mas|e|(?<=[,;] ?)) ?nao",
].join("|");
/** There it stands before the order, with nothing between: in Hindi, Japanese and Chinese. */
export const LEFT_OUT_ELSEWHERE = [
	"(?:बैकग्राउंड )?(?:संगीत|म्यूजिक|गान[ाे]|वॉ[इय]स ?ओवर|नैरेशन) (?:(?:को|के) )?(?:छोड ?कर|छोड के|अलावा|सिवाय?)",
	"(?:音楽|BGM|bgm|曲|ナレーション)(?:以外|を除い(?:て|た))(?:の(?=音)|の(?:クリップ|もの)?(?:を|は)?|を|は)?",
	"除了?(?:背景)?(?:音[乐樂]|歌曲?|配[乐樂]|旁白|配音)(?:以外|之外|外)?的?|(?:背景)?(?:音[乐樂]|歌曲?|配[乐樂]|旁白|配音)(?:以外|之外)的?",
];

/** The clips of the music, or of the voiceover, that are to stay. */
export const keptClips = (keeps: readonly KeptSound[], rows: readonly Row[]): ReadonlySet<string> => new Set(keeps.flatMap((one) => (one === "its" ? [] : clipsOfSound(one, rows))));

/** Those of `ids` that play between two times. */
export const playsIn = (ids: readonly string[], start: number, end: number, rows: readonly Row[]): Row[] =>
	rows.filter((row) => ids.includes(row.id) && (row.start ?? 0) < end - 0.05 && (row.start ?? 0) + (row.duration ?? 0) > start + 0.05);
const isFootage = ({ kind, on }: Row) => kind === "media" && on !== "audio";

/** These steps without those on a clip or a title that is to be left alone. In a new order of the clips it moves up with the others. */
export function without(steps: readonly Step[], alone: readonly string[] = [], rows: readonly Row[] = []): Step[] {
	const stays = (id: unknown) => alone.includes(String(id));
	const reorders = steps.filter(({ args }) => args.op === "move").length > 1;
	return steps.flatMap((step): Step[] => {
		const { op, clipId, clipIds, nextClipId, start, end, trackIds } = step.args;
		if (op === "rippleDeleteRange" && typeof start === "number" && typeof end === "number") {
			// "Delete everything but leave the last clip alone" as 18 seconds of time would take that clip along (Qwen 3.5 4B, 2026-12-31).
			const through = playsIn(alone, start, end, rows);
			if (!through.length) return [step];
			if (through.some(isFootage)) return [];
			const theirs = through.map(({ track }) => track);
			const cut = Array.isArray(trackIds) ? trackIds.map(String) : [...new Set(rows.flatMap(({ track }) => track ?? []))];
			// The titles behind it on its track move up with the video, or the last one would stand over nothing.
			const behind = rows.filter((row) => theirs.includes(row.track) && !stays(row.id) && (row.start ?? 0) >= end - 0.05);
			const free = through.every((row) => behind.every((other) => (other.start ?? 0) - (end - start) >= (row.start ?? 0) + (row.duration ?? 0) - 0.05));
			const moves = free ? behind.map((row): Step => ({ tool: step.tool, args: { op: "move", clipId: row.id, time: rounded((row.start ?? 0) - (end - start)) } })) : [];
			return [{ ...step, args: { ...step.args, trackIds: cut.filter((id) => !theirs.includes(id)) } }, ...moves];
		}
		if (reorders && op === "move") return [step];
		if (stays(clipId) || stays(nextClipId)) return [];
		if (!Array.isArray(clipIds) || !clipIds.some(stays)) return [step];
		const left = clipIds.filter((id) => !stays(id));
		return left.length ? [{ ...step, args: { ...step.args, clipIds: left }, says: op === "delete" ? `deleted ${left.join(", ")}` : undefined }] : [];
	});
}

/** Its sound is cut with the clip. */
const CUTS = /^(?:trim|rippleDeleteRange|slip|slide|roll)/;

/**
 * These steps without what they would do to a sound that is to stay. Where a clip goes and its sound does not, that is
 * laid on a track of its own first. "mixed": the sound is a part of what a clip says, and the editor mutes all of that.
 * "cut": a part of the clip goes, and its sound would with it.
 */
export function sparing(steps: readonly Step[], keeps: readonly KeptSound[], rows: readonly Row[]): Step[] | "mixed" | "cut" {
	const kept = keptClips(keeps, rows);
	const isKept = (id: unknown) => kept.has(String(id));
	const filmed = (id: unknown) => rows.some((row) => row.id === id && isFootage(row) && row.on === "video");
	if (!kept.size && keeps.some((one) => one !== "its") && steps.some(({ tool, args }) => tool === "editor_set_audio" && filmed(args.clipId))) return "mixed";
	const plays = ({ start, end }: Record<string, unknown>) => typeof start !== "number" || typeof end !== "number" || rows.some((row) => filmed(row.id) && (row.start ?? 0) < end - 0.05 && (row.start ?? 0) + (row.duration ?? 0) > start + 0.05);
	if (keeps.length && !kept.size && steps.some(({ args }) => CUTS.test(String(args.op)) && plays(args))) return "cut";
	/** The tracks it lies on. Without one of its own it was laid apart before the clip went, and the gap is closed under it. */
	const theirs = ({ start, end }: Record<string, unknown>) =>
		new Set(rows.filter((row) => (kept.size ? isKept(row.id) : keeps.length > 0 && row.on === "audio" && (row.start ?? 0) < Number(end) - 0.05 && (row.start ?? 0) + (row.duration ?? 0) > Number(start) + 0.05)).map(({ track }) => track));
	return steps.flatMap((step): Step[] => {
		const { op, clipId, clipIds, trackIds } = step.args;
		if (op === "rippleDeleteRange") {
			const spared = theirs(step.args);
			const cut = Array.isArray(trackIds) ? trackIds.map(String) : [...new Set(rows.flatMap(({ track }) => track ?? []))];
			return spared.size ? [{ ...step, args: { ...step.args, trackIds: cut.filter((id) => !spared.has(id)) } }] : [step];
		}
		const all = Array.isArray(clipIds) ? clipIds : clipId === undefined ? [] : [clipId];
		const left = all.filter((id) => !isKept(id));
		if (all.length && !left.length) return [];
		const one = left.length < all.length ? { ...step, args: { ...step.args, clipIds: left }, ...(step.says ? { says: `deleted ${left.join(", ")}` } : {}) } : step;
		if (kept.size || !keeps.length || !/^(?:delete|rippleDelete)$/.test(String(op))) return [one];
		return [...left.filter(filmed).map((id): Step => ({ tool: step.tool, args: { op: "separateAudio", clipId: id }, says: `laid the sound of ${id} on a track of its own, where it stays` })), one];
	});
}
