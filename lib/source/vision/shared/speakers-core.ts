/**
 * Who is talking, the part that is the same wherever it runs: the rules a
 * vision box applies in workers/ai-image-video/src/speakers.mjs, copied here so a tab
 * can apply them to what its own models hear and see
 * (packages/actioneditor-editor/services/browser-speakers/). The two must stay in
 * lockstep: test/speakers-core.test.ts runs both on the same input.
 *
 * Nothing here touches a file, a model or the network. The caller supplies
 * the sound, the stills, the faces, the voice separation and the gray frames.
 */

export const SPEAKERS_MODEL_ID = "pyannote-seg-3.0+titanet-small";
export const SPEAKER_SAMPLE_RATE = 16000;
/** Without a face count, a new voice starts below this likeness. */
export const VOICE_THRESHOLD = 0.9;
export const MAX_VOICES = 6;
/** Stills read to count the people. */
export const COUNT_STILLS = 24;
/** Two faces at or above this AuraFace likeness are one person. */
export const SAME_FACE = 0.5;
export const CLIPS_PER_VOICE = 12;
const SOLO_MIN_SEC = 3;
export const CLIP_MAX_SEC = 8;
const CLIP_SHORT_SEC = 3;
const CLIPS_WANTED = 3;
export const MOTION_FPS = 10;
export const MOTION_WIDTH = 640;
/** Faces narrower than this many frame pixels are too small to read a mouth. */
export const MIN_FACE_PX = 40;
const MAIN_VOICE_SHARE = 0.1;
const MERGED_SHARE = 0.95;
const MAIN_PERSON_SHARE = 0.25;
const OPEN_VOICE_LEAD = 2;
/**
 * A long file's sound is separated in pieces this long, each saved when it is
 * done, so a run that stops loses one piece at most. A file that fits in one
 * piece is separated whole, as it always was.
 */
export const CHUNK_SEC = 300;
/**
 * A piece is separated together with this much sound before and after it,
 * and only what falls inside the piece is kept: a voice that says a few
 * seconds at a piece's edge is told apart by what it says next door.
 */
export const CHUNK_MARGIN_SEC = 30;
/**
 * A piece is separated by likeness alone, at this threshold, whatever the
 * faces count: told to find exactly so many voices, the separator can lose a
 * voice that says little in the piece, and that cannot be mended afterwards.
 * A voice split in two here costs nothing; the voiceprints join it again,
 * and the face count is applied there (stitchVoices).
 */
export const PIECE_THRESHOLD = 0.7;
/** A last piece shorter than this joins the piece before it. */
export const CHUNK_TAIL_MIN_SEC = 60;
/** The most sound of one voice a voiceprint is made from, longest turns first. */
export const PRINT_MAX_SEC = 30;
/** A voice heard for less than this in a piece does not found a voice of the file; it joins the one it sounds most like. */
export const PRINT_MIN_SEC = 3;
/** Without a face count, two pieces' voices at or above this voiceprint likeness are one voice. */
export const PRINT_SAME = 0.7;
/**
 * With a face count, voices at or above this likeness still join once the
 * count is reached: the separator treats the count the same way, as the most
 * voices to find, so two people on screen and one voice talking stay one voice.
 */
export const PRINT_SURE = 0.8;
/** Saved pieces made under other rules are not read (lib/source/vision/speaker-parts.ts). */
export const SPEAKER_PARTS_VERSION = 1;

export interface VoiceSegment {
	start: number;
	end: number;
	speaker: number;
}
export interface Turn {
	voice: number;
	start: number;
	end: number;
}
export interface Span {
	start: number;
	end: number;
}
export interface FaceBox {
	x: number;
	y: number;
	width: number;
	height: number;
}
export interface SeenFace {
	box: FaceBox;
	embedding: number[];
}
export interface Person {
	embedding: number[];
	stills: number;
}
export interface Match {
	votes: number;
	embedding: number[];
	by?: string;
}
export interface Region {
	x0: number;
	x1: number;
	y0: number;
	y1: number;
}

function round2(n: number): number {
	return Math.round(n * 100) / 100;
}

export function cosine(a: ArrayLike<number> | null | undefined, b: ArrayLike<number> | null | undefined): number {
	if (!a?.length || !b?.length || a.length !== b.length) return 0;
	let na = 0;
	let nb = 0;
	let dot = 0;
	for (let i = 0; i < a.length; i++) {
		na += a[i] * a[i];
		nb += b[i] * b[i];
		dot += a[i] * b[i];
	}
	const d = Math.sqrt(na) * Math.sqrt(nb);
	return d < 1e-12 ? 0 : dot / d;
}

function normalize(v: number[]): number[] {
	const n = Math.hypot(...v);
	return n > 0 ? v.map((x) => x / n) : v;
}

function meanVector(list: ArrayLike<number>[]): number[] {
	const out = new Array<number>(list[0].length).fill(0);
	for (const v of list) for (let i = 0; i < v.length; i++) out[i] += v[i];
	return normalize(out.map((x) => x / list.length));
}

/**
 * The separator's segments as turns: the same voice with less than half a
 * second between is one turn, and voices are renumbered by how long they
 * talk, so voice 0 talks most.
 */
export function collapseTurns(segments: readonly VoiceSegment[] | null | undefined, gapSec = 0.5): Turn[] {
	const sorted = [...(segments ?? [])]
		.filter((s) => Number.isFinite(s?.start) && Number.isFinite(s?.end) && s.end > s.start)
		.sort((a, b) => a.start - b.start);
	const talk = new Map<number, number>();
	for (const s of sorted) talk.set(s.speaker, (talk.get(s.speaker) ?? 0) + (s.end - s.start));
	const order = [...talk.entries()].sort((a, b) => b[1] - a[1]).map(([speaker]) => speaker);
	const renumber = new Map(order.map((speaker, i) => [speaker, i]));
	const lastOf = new Map<number, Turn>();
	const turns: Turn[] = [];
	for (const s of sorted) {
		const voice = renumber.get(s.speaker) as number;
		const last = lastOf.get(voice);
		if (last && s.start - last.end < gapSec) {
			last.end = Math.max(last.end, s.end);
			continue;
		}
		const turn = { voice, start: round2(s.start), end: round2(s.end) };
		turns.push(turn);
		lastOf.set(voice, turn);
	}
	for (const t of turns) t.end = round2(t.end);
	return turns.sort((a, b) => a.start - b.start);
}

/** Seconds each voice talks. */
export function voiceSeconds(turns: readonly Turn[]): Map<number, number> {
	const out = new Map<number, number>();
	for (const t of turns) out.set(t.voice, (out.get(t.voice) ?? 0) + (t.end - t.start));
	return out;
}

/** The stretches of a voice's turns where nobody else talks. */
export function soloSpans(turns: readonly Turn[], voice: number): Span[] {
	const others = turns.filter((t) => t.voice !== voice);
	const out: Span[] = [];
	for (const t of turns) {
		if (t.voice !== voice) continue;
		let spans: Span[] = [{ start: t.start, end: t.end }];
		for (const o of others) {
			if (o.end <= t.start || o.start >= t.end) continue;
			spans = spans.flatMap((s) => {
				if (o.end <= s.start || o.start >= s.end) return [s];
				const kept: Span[] = [];
				if (o.start > s.start) kept.push({ start: s.start, end: o.start });
				if (o.end < s.end) kept.push({ start: o.end, end: s.end });
				return kept;
			});
		}
		out.push(...spans);
	}
	return out.sort((a, b) => a.start - b.start);
}

/** Up to `max` clips where only this voice talks, spread over the file. */
export function pickClips(turns: readonly Turn[], voice: number, max = CLIPS_PER_VOICE): Span[] {
	const spans = soloSpans(turns, voice)
		.filter((s) => s.end - s.start >= SOLO_MIN_SEC)
		.map((s) => ({ start: s.start + 0.5, end: s.end - 0.5 }));
	if (!spans.length) return [];
	const cut = (longest: number) =>
		spans.flatMap((s) => {
			const length = s.end - s.start;
			const n = Math.max(1, longest >= CLIP_MAX_SEC ? Math.ceil(length / longest) : Math.floor(length / longest));
			const each = length / n;
			return Array.from({ length: n }, (_, i) => ({ start: round2(s.start + i * each), end: round2(s.start + (i + 1) * each) }));
		});
	let clips = cut(CLIP_MAX_SEC);
	if (clips.length < CLIPS_WANTED) clips = cut(CLIP_SHORT_SEC);
	if (clips.length <= max) return clips;
	const step = clips.length / max;
	return Array.from({ length: max }, (_, i) => clips[Math.floor(i * step)]);
}

/** Groups of unit vectors by likeness to each group's mean. */
export function groupByLikeness<T extends { embedding: ArrayLike<number> }>(items: readonly T[], min = SAME_FACE): Array<{ items: T[] }> {
	const groups: Array<{ items: T[]; mean: number[] }> = [];
	for (const item of items) {
		let home: { items: T[]; mean: number[] } | null = null;
		let best = Number.NEGATIVE_INFINITY;
		for (const g of groups) {
			const sim = cosine(g.mean, item.embedding);
			if (sim > best) {
				best = sim;
				home = g;
			}
		}
		if (home && best >= min) {
			home.items.push(item);
			home.mean = meanVector(home.items.map((i) => i.embedding));
		} else {
			groups.push({ items: [item], mean: meanVector([item.embedding]) });
		}
	}
	for (let merged = true; merged; ) {
		merged = false;
		for (let a = 0; a < groups.length && !merged; a++) {
			for (let b = a + 1; b < groups.length && !merged; b++) {
				if (cosine(groups[a].mean, groups[b].mean) < min) continue;
				groups[a].items.push(...groups[b].items);
				groups[a].mean = meanVector(groups[a].items.map((i) => i.embedding));
				groups.splice(b, 1);
				merged = true;
			}
		}
	}
	return groups.map((g) => ({ items: g.items }));
}

/** The people the stills show (seen on at least two), each with its mean face and how many stills show it. */
export function peopleSeen(stillFaces: ReadonlyArray<ReadonlyArray<SeenFace>>): Person[] {
	const all = stillFaces.flatMap((faces, still) => faces.map((f) => ({ ...f, still })));
	return groupByLikeness(all)
		.map((g) => ({ embedding: meanVector(g.items.map((f) => f.embedding)), stills: new Set(g.items.map((f) => f.still)).size }))
		.filter((p) => p.stills >= 2);
}

export function countPeople(stillFaces: ReadonlyArray<ReadonlyArray<SeenFace>>): number {
	return peopleSeen(stillFaces).length;
}

/** What the votes leave open, settled from who talks and who shows (speakers.mjs settleMatches). */
export function settleMatches(
	matched: ReadonlyMap<number, Match>,
	seconds: ReadonlyMap<number, number>,
	people: readonly Person[],
	stillsWithFaces: number,
): { matched: Map<number, Match>; merged: boolean } {
	const out = new Map(matched);
	const total = [...seconds.values()].reduce((a, b) => a + b, 0);
	if (total <= 0) return { matched: out, merged: false };
	const mainPeople = people.filter((p) => p.stills >= Math.max(2, MAIN_PERSON_SHARE * stillsWithFaces));
	const top = Math.max(...seconds.values());
	if (mainPeople.length >= 2 && top / total >= MERGED_SHARE) return { matched: new Map(), merged: true };
	const mainVoices = [...seconds.entries()].filter(([, sec]) => sec / total >= MAIN_VOICE_SHARE).map(([voice]) => voice);
	const open = mainVoices.filter((voice) => !out.has(voice)).sort((a, b) => (seconds.get(b) ?? 0) - (seconds.get(a) ?? 0));
	const free = mainPeople.filter((p) => ![...out.values()].some((m) => m.embedding && cosine(m.embedding, p.embedding) >= SAME_FACE));
	const clearLead =
		open.length === 1 || (open.length > 1 && (seconds.get(open[0]) ?? 0) >= OPEN_VOICE_LEAD * (seconds.get(open[1]) ?? 0));
	if (open.length >= 1 && free.length === 1 && clearLead) {
		out.set(open[0], { votes: 0, embedding: free[0].embedding, by: "elimination" });
	}
	return { matched: out, merged: false };
}

/** Each voice's face from its clips' votes (speakers.mjs assignFaces). */
export function assignFaces(votesByVoice: ReadonlyMap<number, number[][]>): Map<number, Match> {
	const all: Array<{ voice: number; embedding: number[] }> = [];
	for (const [voice, votes] of votesByVoice) for (const v of votes) all.push({ voice, embedding: v });
	const people = groupByLikeness(all);
	const claims: Array<{ voice: number; person: number; count: number }> = [];
	for (const [voice, votes] of votesByVoice) {
		let best: { person: number; count: number } | null = null;
		people.forEach((p, person) => {
			const count = p.items.filter((i) => i.voice === voice).length;
			if (!best || count > best.count) best = { person, count };
		});
		const b = best as { person: number; count: number } | null;
		if (b && b.count >= 3 && b.count >= votes.length / 2) claims.push({ voice, ...b });
	}
	const out = new Map<number, Match>();
	const taken = new Set<number>();
	for (const c of claims.sort((a, b) => b.count - a.count)) {
		if (taken.has(c.person)) continue;
		taken.add(c.person);
		out.set(c.voice, { votes: c.count, embedding: meanVector(people[c.person].items.map((i) => i.embedding)) });
	}
	return out;
}

/** The mouth (lower 40% of the face, middle 60% across) and the upper face, in motion-frame pixels. */
export function faceRegions(box: FaceBox, scale: number): { mouth: Region; upper: Region } {
	const across = (from: number, to: number) => [Math.round((box.x + box.width * from) * scale), Math.round((box.x + box.width * to) * scale)];
	const down = (from: number, to: number) => [Math.round((box.y + box.height * from) * scale), Math.round((box.y + box.height * to) * scale)];
	const [x0, x1] = across(0.2, 0.8);
	const [my0, my1] = down(0.6, 1.0);
	const [uy0, uy1] = down(0.1, 0.45);
	return { mouth: { x0, x1, y0: my0, y1: my1 }, upper: { x0, x1, y0: uy0, y1: uy1 } };
}

/** Mean absolute change between neighbouring gray frames inside a region. */
export function motionIn(frames: ReadonlyArray<ArrayLike<number>>, width: number, height: number, r: Region): number {
	const x0 = Math.max(0, r.x0);
	const x1 = Math.min(width, r.x1);
	const y0 = Math.max(0, r.y0);
	const y1 = Math.min(height, r.y1);
	if (x1 <= x0 || y1 <= y0) return 0;
	let sum = 0;
	let n = 0;
	for (let f = 1; f < frames.length; f++) {
		let d = 0;
		for (let y = y0; y < y1; y++) {
			const row = y * width;
			for (let x = x0; x < x1; x++) d += Math.abs(frames[f][row + x] - frames[f - 1][row + x]);
		}
		sum += d / ((x1 - x0) * (y1 - y0));
		n++;
	}
	return n ? sum / n : 0;
}

/** Mouth motion over upper-face motion: talking moves the mouth more than the eyes. */
export function talkScore(frames: ReadonlyArray<ArrayLike<number>>, width: number, height: number, box: FaceBox, scale: number): number {
	const { mouth, upper } = faceRegions(box, scale);
	return motionIn(frames, width, height, mouth) / Math.max(0.5, motionIn(frames, width, height, upper));
}

// ── A long file in pieces ────────────────────────────────────────────────

export interface VoicePrint {
	/** The voice's number inside its piece. */
	voice: number;
	seconds: number;
	embedding: number[] | null;
}

/** One separated piece: times are the file's, voice numbers the piece's own. */
export interface SpeakerChunkPart {
	start: number;
	end: number;
	segments: VoiceSegment[];
	prints: VoicePrint[];
}

/** The people counted from the stills, kept so a resumed run does not read them again. */
export interface SpeakerPeoplePart {
	durationSec: number;
	frame: { width: number; height: number } | null;
	stillsWithFaces: number;
	people: Person[];
}

export interface SavedSpeakerParts {
	people?: { stamp: string; payload: SpeakerPeoplePart } | null;
	chunks?: Record<number, { stamp: string; payload: SpeakerChunkPart } | undefined>;
}

/** What a saved part was made under: the models, the piece length and the voice count asked for. */
export function partsStamp(numClusters: number): string {
	return `v${SPEAKER_PARTS_VERSION}|${SPEAKERS_MODEL_ID}|c${CHUNK_SEC}m${CHUNK_MARGIN_SEC}t${PIECE_THRESHOLD}|n${numClusters}`;
}

export function chunkSpans(durationSec: number): Span[] {
	const out: Span[] = [];
	for (let start = 0; start < durationSec; start += CHUNK_SEC) {
		const end = durationSec - (start + CHUNK_SEC) < CHUNK_TAIL_MIN_SEC ? durationSec : start + CHUNK_SEC;
		out.push({ start, end });
		if (end >= durationSec) break;
	}
	return out;
}

/** The stretches of one voice a voiceprint is made from: its longest turns, up to PRINT_MAX_SEC, in time order. */
export function printSpans(segments: readonly VoiceSegment[], voice: number): Span[] {
	const own = segments
		.filter((s) => s.speaker === voice && s.end > s.start)
		.map((s) => ({ start: s.start, end: s.end }))
		.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
	const out: Span[] = [];
	let total = 0;
	for (const s of own) {
		if (total >= PRINT_MAX_SEC) break;
		const take = Math.min(s.end - s.start, PRINT_MAX_SEC - total);
		out.push({ start: s.start, end: s.start + take });
		total += take;
	}
	return out.sort((a, b) => a.start - b.start);
}

function pieceVoices(segments: readonly VoiceSegment[]): number[] {
	return [...new Set(segments.map((s) => s.speaker))].sort((a, b) => a - b);
}

/**
 * The pieces' voices as the file's voices. Each piece numbers its voices on
 * its own, so they are grouped by voiceprint: the two groups that sound most
 * alike join until `target` voices are left and no two are as alike as
 * PRINT_SURE, or, when the faces gave no count (`target` below 1), until no
 * two are as alike as PRINT_SAME. A voice
 * barely heard in its piece joins the group it sounds most like. One piece
 * comes back as it is.
 */
export function stitchVoices(chunks: readonly SpeakerChunkPart[], target: number): VoiceSegment[] {
	if (chunks.length === 1) return chunks[0].segments.map((s) => ({ start: s.start, end: s.end, speaker: s.speaker }));
	interface Item {
		chunk: number;
		voice: number;
		seconds: number;
		embedding: number[] | null;
	}
	const items: Item[] = [];
	chunks.forEach((c, chunk) => {
		for (const voice of pieceVoices(c.segments)) {
			const print = c.prints.find((p) => p.voice === voice);
			const seconds = c.segments.reduce((sum, s) => (s.speaker === voice ? sum + (s.end - s.start) : sum), 0);
			const embedding = print?.embedding?.length ? normalize(print.embedding.map(Number)) : null;
			items.push({ chunk, voice, seconds, embedding });
		}
	});
	const printed = items.filter((i) => i.embedding);
	let strong = printed.filter((i) => i.seconds >= PRINT_MIN_SEC);
	if (!strong.length) strong = printed;
	const groups = strong.map((i) => ({ sum: (i.embedding as number[]).map((x) => x * i.seconds), members: [i] }));
	while (groups.length > 1) {
		let best = Number.NEGATIVE_INFINITY;
		let a = -1;
		let b = -1;
		for (let i = 0; i < groups.length; i++) {
			for (let j = i + 1; j < groups.length; j++) {
				const like = cosine(groups[i].sum, groups[j].sum);
				if (like > best) {
					best = like;
					a = i;
					b = j;
				}
			}
		}
		if (best < (target > 0 && groups.length > target ? Number.NEGATIVE_INFINITY : target > 0 ? PRINT_SURE : PRINT_SAME)) break;
		for (let k = 0; k < groups[a].sum.length; k++) groups[a].sum[k] += groups[b].sum[k];
		groups[a].members.push(...groups[b].members);
		groups.splice(b, 1);
	}
	const founded = new Set(strong);
	for (const item of items) {
		if (founded.has(item)) continue;
		if (!groups.length) {
			groups.push({ sum: item.embedding ? item.embedding.map((x) => x * item.seconds) : [], members: [item] });
			continue;
		}
		let home = 0;
		if (item.embedding) {
			let best = Number.NEGATIVE_INFINITY;
			groups.forEach((g, i) => {
				const like = cosine(g.sum, item.embedding);
				if (like > best) {
					best = like;
					home = i;
				}
			});
		} else {
			// No voiceprint: the voice its piece hears most, else the file's.
			const heard = (g: { members: Item[] }, here: boolean) =>
				g.members.reduce((sum, m) => (!here || m.chunk === item.chunk ? sum + m.seconds : sum), 0);
			let best = 0;
			groups.forEach((g, i) => {
				const sec = heard(g, true);
				if (sec > best) {
					best = sec;
					home = i;
				}
			});
			if (best <= 0) {
				groups.forEach((g, i) => {
					const sec = heard(g, false);
					if (sec > best) {
						best = sec;
						home = i;
					}
				});
			}
		}
		groups[home].members.push(item);
	}
	// Numbered by who is heard first.
	const first = (g: { members: Item[] }) =>
		Math.min(...g.members.map((m) => Math.min(...chunks[m.chunk].segments.filter((s) => s.speaker === m.voice).map((s) => s.start))));
	const order = groups.map((g, i) => ({ i, at: first(g) })).sort((x, y) => x.at - y.at || x.i - y.i);
	const voiceOf = new Map<string, number>();
	order.forEach(({ i }, voice) => {
		for (const m of groups[i].members) voiceOf.set(`${m.chunk}:${m.voice}`, voice);
	});
	return chunks
		.flatMap((c, chunk) => c.segments.map((s) => ({ start: s.start, end: s.end, speaker: voiceOf.get(`${chunk}:${s.speaker}`) ?? 0 })))
		.sort((x, y) => x.start - y.start || x.end - y.end);
}

// ── One file ─────────────────────────────────────────────────────────────

export interface SpeakerFrame {
	width: number;
	height: number;
}

/** What a runner supplies: the tab's models, or a test's stand-ins. */
export interface SpeakerDeps<F extends SpeakerFrame> {
	/** The file's sound, 16 kHz mono. */
	samples: Float32Array;
	frameAt(sec: number): Promise<F>;
	faces(frame: F): Promise<SeenFace[]>;
	/** numClusters is -1 when the faces do not say how many voices to expect. */
	separate(samples: Float32Array, numClusters: number, threshold: number): Promise<VoiceSegment[]>;
	/**
	 * One voiceprint for each list of stretches (seconds from the start of
	 * `samples`), null where there is too little sound. Without it the file is
	 * separated whole, however long.
	 */
	voiceprints?(samples: Float32Array, spans: Span[][]): Promise<Array<ArrayLike<number> | null>>;
	/** What an earlier run of this file saved, and where this one saves. Both may fail quietly. */
	parts?: {
		load(): Promise<SavedSpeakerParts | null>;
		save(kind: "people" | "chunk", idx: number, stamp: string, payload: SpeakerPeoplePart | SpeakerChunkPart): Promise<void>;
	};
	/** Gray frames of a clip at MOTION_FPS, `width` × `height`, one byte a pixel. */
	gray(clip: Span, width: number, height: number): Promise<ArrayLike<number>[]>;
	onProgress?(p: { progress: number; message: string }): void;
}

export interface SpeakerVoice {
	voice: number;
	seconds: number;
	clips: number;
	votes: number;
	embedding: number[] | null;
	by?: string;
}

export interface SpeakersOfFile {
	durationSec: number;
	model: string;
	people: number;
	voices: SpeakerVoice[];
	turns: Turn[];
	note?: string;
}

/** One file, as speakers.mjs speakersForFile does it once the file is open. */
export async function speakersFromParts<F extends SpeakerFrame>(deps: SpeakerDeps<F>): Promise<SpeakersOfFile> {
	const onProgress = deps.onProgress ?? (() => {});
	const durationSec = deps.samples.length / SPEAKER_SAMPLE_RATE;
	if (durationSec < 2) throw new Error("the file has no sound to separate");

	const saved = deps.parts ? await deps.parts.load().catch(() => null) : null;
	const keep = async (kind: "people" | "chunk", idx: number, stamp: string, payload: SpeakerPeoplePart | SpeakerChunkPart) => {
		await deps.parts?.save(kind, idx, stamp, payload).catch(() => {});
	};

	const peopleStamp = partsStamp(0);
	const kept = saved?.people;
	let counted: SpeakerPeoplePart;
	if (kept && kept.stamp === peopleStamp && Math.abs(Number(kept.payload?.durationSec) - durationSec) <= 1 && Array.isArray(kept.payload.people)) {
		counted = kept.payload;
	} else {
		onProgress({ progress: 8, message: "Counting the people" });
		const stillFaces: SeenFace[][] = [];
		let frame: SpeakerFrame | null = null;
		for (let i = 0; i < COUNT_STILLS; i++) {
			const ss = ((i + 0.5) / COUNT_STILLS) * durationSec;
			try {
				const still = await deps.frameAt(ss);
				frame = frame ?? { width: still.width, height: still.height };
				stillFaces.push((await deps.faces(still)).filter((f) => f.box.width >= MIN_FACE_PX));
			} catch {
				stillFaces.push([]);
			}
		}
		counted = {
			durationSec,
			frame,
			stillsWithFaces: stillFaces.filter((f) => f.length > 0).length,
			people: peopleSeen(stillFaces),
		};
		await keep("people", 0, peopleStamp, counted);
	}
	const frameSize = counted.frame;
	const seen = counted.people;
	const people = seen.length;
	const numClusters = people >= 2 && people <= MAX_VOICES ? people : -1;

	const what = numClusters > 0 ? `Separating ${numClusters} voices` : "Separating the voices";
	const spans = deps.voiceprints ? chunkSpans(durationSec) : [{ start: 0, end: durationSec }];
	const stamp = partsStamp(numClusters);
	const chunks: SpeakerChunkPart[] = [];
	for (let i = 0; i < spans.length; i++) {
		const span = spans[i];
		const had = saved?.chunks?.[i];
		if (
			had &&
			had.stamp === stamp &&
			had.payload?.start === span.start &&
			Math.abs(Number(had.payload.end) - span.end) <= 1 &&
			Array.isArray(had.payload.segments) &&
			Array.isArray(had.payload.prints)
		) {
			chunks.push(had.payload);
			continue;
		}
		onProgress({
			progress: 15 + Math.round((i / spans.length) * 55),
			message: spans.length > 1 ? `${what} (part ${i + 1} of ${spans.length})` : what,
		});
		// The piece with its margins; times the separator gives count from `from`.
		const from = spans.length === 1 ? 0 : Math.max(0, span.start - CHUNK_MARGIN_SEC);
		const to = spans.length === 1 ? durationSec : Math.min(durationSec, span.end + CHUNK_MARGIN_SEC);
		const piece =
			spans.length === 1
				? deps.samples
				: deps.samples.subarray(Math.round(from * SPEAKER_SAMPLE_RATE), Math.min(deps.samples.length, Math.round(to * SPEAKER_SAMPLE_RATE)));
		const local = spans.length === 1 ? await deps.separate(piece, numClusters, VOICE_THRESHOLD) : await deps.separate(piece, -1, PIECE_THRESHOLD);
		const inside = local
			.map((s) => ({ start: Math.max(span.start, s.start + from), end: Math.min(span.end, s.end + from), speaker: s.speaker }))
			.filter((s) => s.end > s.start);
		let prints: VoicePrint[] = [];
		if (spans.length > 1 && deps.voiceprints) {
			const voices = pieceVoices(inside);
			// A voiceprint may draw on the margins too: more of the voice to go by.
			const made = await deps.voiceprints(
				piece,
				voices.map((voice) => printSpans(local, voice)),
			);
			prints = voices.map((voice, k) => ({
				voice,
				seconds: round2(inside.reduce((sum, s) => (s.speaker === voice ? sum + (s.end - s.start) : sum), 0)),
				embedding: made[k]?.length ? Array.from(made[k] as ArrayLike<number>) : null,
			}));
		}
		const part: SpeakerChunkPart = { start: span.start, end: span.end, segments: spans.length === 1 ? local.map((s) => ({ start: s.start, end: s.end, speaker: s.speaker })) : inside, prints };
		chunks.push(part);
		await keep("chunk", i, stamp, part);
	}
	const segments = stitchVoices(chunks, numClusters);
	const turns = collapseTurns(segments);
	const seconds = voiceSeconds(turns);

	const votesByVoice = new Map<number, number[][]>();
	const clipsByVoice = new Map<number, number>();
	const voicesList = [...seconds.keys()].sort((a, b) => a - b);
	const width = frameSize ? MOTION_WIDTH : 0;
	const scale = frameSize ? MOTION_WIDTH / frameSize.width : 0;
	const height = frameSize ? Math.round(frameSize.height * scale) : 0;
	const allClips = voicesList.flatMap((voice) => pickClips(turns, voice).map((clip) => ({ voice, clip })));
	let done = 0;
	for (const { voice, clip } of allClips) {
		done++;
		onProgress({
			progress: 70 + Math.round((done / Math.max(1, allClips.length)) * 28),
			message: `Matching voices to faces (${done}/${allClips.length})`,
		});
		clipsByVoice.set(voice, (clipsByVoice.get(voice) ?? 0) + 1);
		if (!frameSize) continue;
		try {
			const still = await deps.frameAt((clip.start + clip.end) / 2);
			const here = (await deps.faces(still)).filter((f) => f.box.width >= MIN_FACE_PX);
			if (!here.length) continue;
			const frames = await deps.gray(clip, width, height);
			if (frames.length < 3) continue;
			const scored = here
				.map((f) => ({ ...f, score: talkScore(frames, width, height, f.box, scale) }))
				.sort((a, b) => b.score - a.score);
			// One face alone has nothing to beat, so it must clearly talk.
			const winner = scored.length === 1 ? (scored[0].score >= 1.2 ? scored[0] : null) : scored[0];
			if (!winner) continue;
			const list = votesByVoice.get(voice) ?? [];
			list.push(winner.embedding);
			votesByVoice.set(voice, list);
		} catch {
			/* one clip less */
		}
	}
	for (const voice of voicesList) if (!votesByVoice.has(voice)) votesByVoice.set(voice, []);
	const { matched, merged } = settleMatches(assignFaces(votesByVoice), seconds, seen, counted.stillsWithFaces);
	const voices = voicesList.map((voice) => {
		const m = matched.get(voice);
		return {
			voice,
			seconds: round2(seconds.get(voice) ?? 0),
			clips: clipsByVoice.get(voice) ?? 0,
			votes: m?.votes ?? 0,
			embedding: m?.embedding ?? null,
			...(m?.by ? { by: m.by } : {}),
		};
	});
	onProgress({
		progress: 100,
		message: merged
			? `${voices.length} voices, but one holds nearly all the talk while ${people} people show: no faces matched`
			: `${voices.length} voices, ${matched.size} matched to faces`,
	});
	return {
		durationSec: round2(durationSec),
		model: SPEAKERS_MODEL_ID,
		people,
		voices,
		turns,
		...(merged ? { note: `one voice holds nearly all the talk while ${people} people show; faces left unmatched` } : {}),
	};
}
