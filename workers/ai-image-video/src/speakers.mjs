/**
 * Who is talking (source_index_speakers), for one video at a time.
 *
 * 1. Count the people: AuraFace on stills spread over the file, grouped by
 *    likeness. That count is how many voices to separate, which keeps one
 *    person from splitting into two over a long file.
 * 2. Separate the voices: pyannote segmentation 3.0 and NeMo TitaNet small
 *    through sherpa-onnx, on the CPU, in a child process so the job loop keeps
 *    sending progress while it runs.
 *    A file longer than one piece (CHUNK_SEC) is separated piece by piece,
 *    each saved as it is done so a run that stops loses one piece at most;
 *    the pieces' voices are then told apart across pieces by voiceprint
 *    (stitchVoices). A file that fits in one piece is separated whole.
 * 3. Match each voice to a face: in clips where only that voice talks, the
 *    face whose mouth moves most (against the motion of its own upper face,
 *    so a moving head does not count) gets a vote, and the face most voted
 *    for, by likeness, is that voice's face.
 *
 * Measured on a 72-minute two-person Zoom call (2026-11-05, an M-series Mac,
 * 6 threads): separation 5.5 minutes, 99.5% of the first 10 minutes on the
 * right person; 22 of 24 clips voted for the right face.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cosine } from "./similarity.mjs";
import { retryFileOnce, sourceCache } from "./source-cache.mjs";
import { extractVideoFrame } from "./still-image.mjs";

export const SPEAKER_MODEL_DIR = process.env.SPEAKER_MODEL_DIR || "/opt/speakers";
export const SEGMENTATION_MODEL = join(SPEAKER_MODEL_DIR, "pyannote-segmentation-3-0.onnx");
export const EMBEDDING_MODEL = join(SPEAKER_MODEL_DIR, "nemo_en_titanet_small.onnx");
export const SPEAKERS_MODEL_ID = "pyannote-seg-3.0+titanet-small";

const SAMPLE_RATE = 16000;
/** Without a face count, a new voice starts below this likeness (tuned on the Zoom call: 0.9 found two). */
const VOICE_THRESHOLD = 0.9;
const MAX_VOICES = 6;
/** Stills read to count the people. */
const COUNT_STILLS = 24;
/** Two faces at or above this AuraFace likeness are one person (lib/source-vision/math.ts CLUSTER_FACE). */
const SAME_FACE = 0.5;
const CLIPS_PER_VOICE = 12;
/** A stretch with only one voice in it is worth a clip from this length. */
const SOLO_MIN_SEC = 3;
const CLIP_MAX_SEC = 8;
/** A voice with fewer clips than a face needs votes gets shorter clips, about this long. */
const CLIP_SHORT_SEC = 3;
/** The votes a face needs (assignFaces). */
const CLIPS_WANTED = 3;
const MOTION_FPS = 10;
const MOTION_WIDTH = 640;
/** Faces smaller than this many source pixels across are too small to read a mouth. */
const MIN_FACE_PX = 40;
/** A voice with less of the talk than this is an interjection, not a person to match (settleMatches). */
const MAIN_VOICE_SHARE = 0.1;
/** One voice with this much of the talk while two people show is a failed separation. */
const MERGED_SHARE = 0.95;
/** A person on fewer of the stills that show anyone is a passing face, not a main one. */
const MAIN_PERSON_SHARE = 0.25;
/** With several open voices and one free person, the leading voice takes it only with this many times the next one's talk. */
const OPEN_VOICE_LEAD = 2;
/** A long file's sound is separated in pieces this long, each saved when it is done. */
export const CHUNK_SEC = 300;
/**
 * A piece is separated together with this much sound before and after it,
 * and only what falls inside the piece is kept: a voice that says a few
 * seconds at a piece's edge is told apart by what it says next door.
 */
const CHUNK_MARGIN_SEC = 30;
/**
 * A piece is separated by likeness alone, at this threshold, whatever the
 * faces count: told to find exactly so many voices, the separator can lose a
 * voice that says little in the piece, and that cannot be mended afterwards.
 * A voice split in two here costs nothing; the voiceprints join it again,
 * and the face count is applied there (stitchVoices).
 */
const PIECE_THRESHOLD = 0.7;
/** A last piece shorter than this joins the piece before it. */
const CHUNK_TAIL_MIN_SEC = 60;
/** The most sound of one voice a voiceprint is made from, longest turns first. */
const PRINT_MAX_SEC = 30;
/** A voice heard for less than this in a piece does not found a voice of the file; it joins the one it sounds most like. */
const PRINT_MIN_SEC = 3;
/** Without a face count, two pieces' voices at or above this voiceprint likeness are one voice. */
const PRINT_SAME = 0.7;
/**
 * With a face count, voices at or above this likeness still join once the
 * count is reached: the separator treats the count the same way, as the most
 * voices to find, so two people on screen and one voice talking stay one voice.
 */
const PRINT_SURE = 0.8;
/** Saved pieces made under other rules are not read (lib/source-vision/speaker-parts.ts). */
const SPEAKER_PARTS_VERSION = 1;

const require = createRequire(import.meta.url);

/** The package and both models are on this box. */
export function speakersReady() {
	if (!existsSync(SEGMENTATION_MODEL) || !existsSync(EMBEDDING_MODEL)) return false;
	try {
		require.resolve("sherpa-onnx-node");
		return true;
	} catch {
		return false;
	}
}

/**
 * The separator's segments as turns: the same voice with less than half a
 * second between is one turn, and voices are renumbered by how long they
 * talk, so voice 0 talks most.
 */
export function collapseTurns(segments, gapSec = 0.5) {
	const sorted = [...(segments ?? [])]
		.filter((s) => Number.isFinite(s?.start) && Number.isFinite(s?.end) && s.end > s.start)
		.sort((a, b) => a.start - b.start);
	const talk = new Map();
	for (const s of sorted) talk.set(s.speaker, (talk.get(s.speaker) ?? 0) + (s.end - s.start));
	const order = [...talk.entries()].sort((a, b) => b[1] - a[1]).map(([speaker]) => speaker);
	const renumber = new Map(order.map((speaker, i) => [speaker, i]));
	const lastOf = new Map();
	const turns = [];
	for (const s of sorted) {
		const voice = renumber.get(s.speaker);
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

function round2(n) {
	return Math.round(n * 100) / 100;
}

/** Seconds each voice talks. */
export function voiceSeconds(turns) {
	const out = new Map();
	for (const t of turns) out.set(t.voice, (out.get(t.voice) ?? 0) + (t.end - t.start));
	return out;
}

/**
 * The stretches of a voice's turns where nobody else talks: each turn with
 * the parts another voice talks over cut out of it.
 */
export function soloSpans(turns, voice) {
	const others = turns.filter((t) => t.voice !== voice);
	const out = [];
	for (const t of turns) {
		if (t.voice !== voice) continue;
		let spans = [{ start: t.start, end: t.end }];
		for (const o of others) {
			if (o.end <= t.start || o.start >= t.end) continue;
			spans = spans.flatMap((s) => {
				if (o.end <= s.start || o.start >= s.end) return [s];
				const kept = [];
				if (o.start > s.start) kept.push({ start: s.start, end: o.start });
				if (o.end < s.end) kept.push({ start: o.end, end: s.end });
				return kept;
			});
		}
		out.push(...spans);
	}
	return out.sort((a, b) => a.start - b.start);
}

/**
 * Up to `max` clips where only this voice talks, spread over the file. A
 * clip stays half a second inside its stretch and lasts at most CLIP_MAX_SEC;
 * a longer stretch gives several.
 *
 * A stretch counts from SOLO_MIN_SEC. Whole turns of five seconds with no
 * other voice anywhere in them left a testimonial montage with one or two
 * clips a voice (speakers hand over within a tenth of a second, and each
 * talks for 5 to 10 s at a time), so no voice could reach the three votes a
 * face needs. A voice that still has fewer than CLIPS_WANTED gets its
 * stretches cut into shorter clips.
 */
export function pickClips(turns, voice, max = CLIPS_PER_VOICE) {
	const spans = soloSpans(turns, voice)
		.filter((s) => s.end - s.start >= SOLO_MIN_SEC)
		.map((s) => ({ start: s.start + 0.5, end: s.end - 0.5 }));
	if (!spans.length) return [];
	const cut = (longest) =>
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

/**
 * Groups of unit vectors by likeness to each group's mean face. A face joins
 * the group whose mean it is most like, at `min` or above; then groups whose
 * means are that alike merge. Against the first member alone, a dark or
 * turned first face split one person in two (Jordan Hale Ep. 50, 2026-11-06:
 * his 920 s voice was left without a face).
 */
export function groupByLikeness(items, min = SAME_FACE) {
	const groups = [];
	for (const item of items) {
		let home = null;
		let best = -Infinity;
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

/**
 * How many people the stills show: groups of faces seen on at least two
 * stills, or one person when only one face ever shows.
 */
export function countPeople(stillFaces) {
	return peopleSeen(stillFaces).length;
}

/** The people the stills show (seen on at least two), each with its mean face and how many stills show it. */
export function peopleSeen(stillFaces) {
	const all = stillFaces.flatMap((faces, still) => faces.map((f) => ({ ...f, still })));
	return groupByLikeness(all)
		.map((g) => ({ embedding: meanVector(g.items.map((f) => f.embedding)), stills: new Set(g.items.map((f) => f.still)).size }))
		.filter((p) => p.stills >= 2);
}

/**
 * What the votes leave open, settled from who talks and who shows:
 *
 * - One voice holding MERGED_SHARE of the talk while two or more people show
 *   means the separation put several people in one voice (Jordan Hale Ep. 50
 *   Part 2, 2026-11-06: 96% in one voice, matched to the host while the guest
 *   talked). Following that voice would show the wrong person, so no voice
 *   gets a face and Follow shows the whole picture.
 * - When exactly one main person is nobody's yet, the one main voice with no
 *   face takes it, or with several such voices the one that talks at least
 *   twice as much as the next. This covers a guest whose clips lose the vote
 *   to a livelier host (Parts 1 and 4), one person talking alone, whose single
 *   face cannot win a vote against nobody (the short clips), and an
 *   interviewee on camera with the interviewer off it (ATE).
 *   Only main people count, so a face passing on two stills changes nothing.
 *
 * A main voice has at least MAIN_VOICE_SHARE of the talk; a main person shows
 * on at least MAIN_PERSON_SHARE of the stills that show anyone.
 */
export function settleMatches(matched, seconds, people, stillsWithFaces) {
	const out = new Map(matched);
	const total = [...seconds.values()].reduce((a, b) => a + b, 0);
	if (total <= 0) return { matched: out, merged: false };
	const mainPeople = people.filter((p) => p.stills >= Math.max(2, MAIN_PERSON_SHARE * stillsWithFaces));
	const top = Math.max(...seconds.values());
	if (mainPeople.length >= 2 && top / total >= MERGED_SHARE) return { matched: new Map(), merged: true };
	const mainVoices = [...seconds.entries()].filter(([, sec]) => sec / total >= MAIN_VOICE_SHARE).map(([voice]) => voice);
	const open = mainVoices.filter((voice) => !out.has(voice)).sort((a, b) => seconds.get(b) - seconds.get(a));
	const free = mainPeople.filter((p) => ![...out.values()].some((m) => m.embedding && cosine(m.embedding, p.embedding) >= SAME_FACE));
	// Several open voices and one person: the person goes to a voice that
	// clearly talks most, as an interviewee on camera does against the
	// interviewer off it (Jordan Hale ATE: 135 s against 38 s).
	const clearLead = open.length === 1 || (open.length > 1 && seconds.get(open[0]) >= OPEN_VOICE_LEAD * seconds.get(open[1]));
	if (open.length >= 1 && free.length === 1 && clearLead) {
		out.set(open[0], { votes: 0, embedding: free[0].embedding, by: "elimination" });
	}
	return { matched: out, merged: false };
}

function normalize(v) {
	const n = Math.hypot(...v);
	return n > 0 ? v.map((x) => x / n) : v;
}

function meanVector(list) {
	const out = new Array(list[0].length).fill(0);
	for (const v of list) for (let i = 0; i < v.length; i++) out[i] += v[i];
	return normalize(out.map((x) => x / list.length));
}

/**
 * Each voice's face from its clips' votes. A vote is the AuraFace vector of
 * the face that moved its mouth most in one clip. A voice gets the person
 * with most of its votes when that is at least 3 votes and half of them; a
 * person two voices claim goes to the voice with more votes for it.
 */
export function assignFaces(votesByVoice) {
	const all = [];
	for (const [voice, votes] of votesByVoice) for (const v of votes) all.push({ voice, embedding: v });
	const people = groupByLikeness(all);
	const claims = [];
	for (const [voice, votes] of votesByVoice) {
		let best = null;
		people.forEach((p, person) => {
			const count = p.items.filter((i) => i.voice === voice).length;
			if (!best || count > best.count) best = { person, count };
		});
		if (best && best.count >= 3 && best.count >= votes.length / 2) claims.push({ voice, ...best });
	}
	const out = new Map();
	const taken = new Set();
	for (const c of claims.sort((a, b) => b.count - a.count)) {
		if (taken.has(c.person)) continue;
		taken.add(c.person);
		out.set(c.voice, {
			votes: c.count,
			embedding: meanVector(people[c.person].items.map((i) => i.embedding)),
		});
	}
	return out;
}

/** The mouth (lower 40% of the face, middle 60% across) and the upper face (eyes and brow), in motion-frame pixels. */
export function faceRegions(box, scale) {
	const across = (from, to) => [Math.round((box.x + box.width * from) * scale), Math.round((box.x + box.width * to) * scale)];
	const down = (from, to) => [Math.round((box.y + box.height * from) * scale), Math.round((box.y + box.height * to) * scale)];
	const [x0, x1] = across(0.2, 0.8);
	const [my0, my1] = down(0.6, 1.0);
	const [uy0, uy1] = down(0.1, 0.45);
	return { mouth: { x0, x1, y0: my0, y1: my1 }, upper: { x0, x1, y0: uy0, y1: uy1 } };
}

/** Mean absolute change between neighbouring gray frames inside a region. */
export function motionIn(frames, width, height, r) {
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
export function talkScore(frames, width, height, box, scale) {
	const { mouth, upper } = faceRegions(box, scale);
	return motionIn(frames, width, height, mouth) / Math.max(0.5, motionIn(frames, width, height, upper));
}

/** What a saved part was made under: the models, the piece length and the voice count asked for. */
export function partsStamp(numClusters) {
	return `v${SPEAKER_PARTS_VERSION}|${SPEAKERS_MODEL_ID}|c${CHUNK_SEC}m${CHUNK_MARGIN_SEC}t${PIECE_THRESHOLD}|n${numClusters}`;
}

export function chunkSpans(durationSec) {
	const out = [];
	for (let start = 0; start < durationSec; start += CHUNK_SEC) {
		const end = durationSec - (start + CHUNK_SEC) < CHUNK_TAIL_MIN_SEC ? durationSec : start + CHUNK_SEC;
		out.push({ start, end });
		if (end >= durationSec) break;
	}
	return out;
}

/** The stretches of one voice a voiceprint is made from: its longest turns, up to PRINT_MAX_SEC, in time order. */
export function printSpans(segments, voice) {
	const own = segments
		.filter((s) => s.speaker === voice && s.end > s.start)
		.map((s) => ({ start: s.start, end: s.end }))
		.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
	const out = [];
	let total = 0;
	for (const s of own) {
		if (total >= PRINT_MAX_SEC) break;
		const take = Math.min(s.end - s.start, PRINT_MAX_SEC - total);
		out.push({ start: s.start, end: s.start + take });
		total += take;
	}
	return out.sort((a, b) => a.start - b.start);
}

function pieceVoices(segments) {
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
export function stitchVoices(chunks, target) {
	if (chunks.length === 1) return chunks[0].segments.map((s) => ({ start: s.start, end: s.end, speaker: s.speaker }));
	const items = [];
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
	const groups = strong.map((i) => ({ sum: i.embedding.map((x) => x * i.seconds), members: [i] }));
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
			const heard = (g, here) => g.members.reduce((sum, m) => (!here || m.chunk === item.chunk ? sum + m.seconds : sum), 0);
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
	const first = (g) =>
		Math.min(...g.members.map((m) => Math.min(...chunks[m.chunk].segments.filter((s) => s.speaker === m.voice).map((s) => s.start))));
	const order = groups.map((g, i) => ({ i, at: first(g) })).sort((x, y) => x.at - y.at || x.i - y.i);
	const voiceOf = new Map();
	order.forEach(({ i }, voice) => {
		for (const m of groups[i].members) voiceOf.set(`${m.chunk}:${m.voice}`, voice);
	});
	return chunks
		.flatMap((c, chunk) => c.segments.map((s) => ({ start: s.start, end: s.end, speaker: voiceOf.get(`${chunk}:${s.speaker}`) ?? 0 })))
		.sort((x, y) => x.start - y.start || x.end - y.end);
}

function runFfmpeg(args, maxBytes) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-nostdin", "-v", "error", ...args], { stdio: ["ignore", "pipe", "pipe"] });
		const chunks = [];
		let size = 0;
		let err = "";
		child.stdout.on("data", (c) => {
			size += c.length;
			if (size > maxBytes) {
				child.kill("SIGKILL");
				reject(new Error("ffmpeg output too large"));
				return;
			}
			chunks.push(c);
		});
		child.stderr.on("data", (c) => {
			err = (err + c.toString()).slice(-800);
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve(Buffer.concat(chunks));
			else reject(new Error(`ffmpeg exited ${code}: ${err.trim()}`));
		});
	});
}

/** The file's sound as 16 kHz mono floats. Three hours at most. */
export async function readAudio(url) {
	const pcm = await runFfmpeg(["-i", url, "-vn", "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "-"], 3 * 3600 * SAMPLE_RATE * 2);
	const samples = new Float32Array(Math.floor(pcm.length / 2));
	for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
	return samples;
}

async function grayFrames(url, clip, width, height) {
	const raw = await runFfmpeg(
		[
			"-ss",
			String(clip.start),
			"-t",
			String(clip.end - clip.start),
			"-i",
			url,
			"-vf",
			`fps=${MOTION_FPS},scale=${width}:${height},format=gray`,
			"-f",
			"rawvideo",
			"-",
		],
		width * height * MOTION_FPS * (CLIP_MAX_SEC + 2),
	);
	const frames = [];
	for (let i = 0; i + width * height <= raw.length; i += width * height) frames.push(raw.subarray(i, i + width * height));
	return frames;
}

/**
 * Runs speakers-diarize.mjs in a child process on some sound: it carries its
 * own ONNX Runtime and blocks for minutes, so neither may happen in the job
 * loop's process.
 */
async function runSherpa(samples, config) {
	const dir = await mkdtemp(join(tmpdir(), "speakers-"));
	try {
		const samplesPath = join(dir, "samples.f32");
		const configPath = join(dir, "config.json");
		await writeFile(samplesPath, Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
		await writeFile(
			configPath,
			JSON.stringify({
				segmentation: SEGMENTATION_MODEL,
				embedding: EMBEDDING_MODEL,
				numThreads: Math.max(1, availableParallelism()),
				...config,
			}),
		);
		const script = fileURLToPath(new URL("./speakers-diarize.mjs", import.meta.url));
		const out = await new Promise((resolve, reject) => {
			const child = spawn(process.execPath, [script, samplesPath, configPath], { stdio: ["ignore", "pipe", "pipe"] });
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (c) => {
				stdout += c.toString();
			});
			child.stderr.on("data", (c) => {
				stderr = (stderr + c.toString()).slice(-800);
			});
			child.on("error", reject);
			child.on("close", (code, signal) => {
				try {
					resolve(JSON.parse(stdout));
				} catch {
					reject(new Error(`voice separation stopped (${signal ?? code}): ${stderr.trim()}`));
				}
			});
		});
		if (out?.error) throw new Error(out.error);
		return out ?? {};
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function separateVoices(samples, numClusters, threshold = VOICE_THRESHOLD) {
	const out = await runSherpa(samples, { numClusters, threshold });
	return Array.isArray(out.segments) ? out.segments : [];
}

/** One voiceprint for each list of stretches of `samples` (seconds from its start); null where there is too little sound. */
async function voicePrints(samples, spans) {
	if (!spans.length) return [];
	const out = await runSherpa(samples, { mode: "prints", spans });
	return spans.map((_, i) => (Array.isArray(out.prints?.[i]) ? out.prints[i] : null));
}

/**
 * One file: { provider, fileId, durationSec, model, people, voices, turns }.
 * `deps` are test seams (faces, frame, separate, voiceprints, audio, gray)
 * and `parts`: { load(), save(kind, idx, stamp, payload) }, what an earlier
 * run of this file saved and where this one saves (both may fail quietly).
 */
export async function speakersForFile(file, onProgress = () => {}, deps = {}) {
	const url = String(file?.url ?? "");
	if (!url) throw new Error("the file has no URL");
	// ffmpeg used to stream the URL for the sound, every still and every
	// clip; one CDN reset failed the file. Now it reads one copy on the box's
	// disk, resumed after a reset and shared with the other passes.
	if (!deps.local) {
		onProgress({ progress: 1, message: "Downloading the video" });
		const src = await (deps.sourceCache ?? sourceCache()).acquire(file);
		try {
			return await speakersForFile({ ...file, url: src.path }, onProgress, { ...deps, local: true });
		} finally {
			src.release();
		}
	}
	const faces = deps.faces ?? (await import("./vision-index.mjs")).facesInFrame;
	const frameAt = deps.frame ?? ((ss) => extractVideoFrame(url, { ss }));
	const separate = deps.separate ?? separateVoices;
	// A stand-in separator with no voiceprints separates the file whole.
	const voiceprints = deps.voiceprints ?? (deps.separate ? null : voicePrints);
	const audio = deps.audio ?? readAudio;
	const gray = deps.gray ?? ((clip, w, h) => grayFrames(url, clip, w, h));

	onProgress({ progress: 2, message: "Reading the sound" });
	const samples = await audio(url);
	const durationSec = samples.length / SAMPLE_RATE;
	if (durationSec < 2) throw new Error("the file has no sound to separate");

	const saved = deps.parts ? await deps.parts.load().catch(() => null) : null;
	const keep = async (kind, idx, stamp, payload) => {
		await deps.parts?.save(kind, idx, stamp, payload).catch(() => {});
	};

	const peopleStamp = partsStamp(0);
	const kept = saved?.people;
	let counted;
	if (kept && kept.stamp === peopleStamp && Math.abs(Number(kept.payload?.durationSec) - durationSec) <= 1 && Array.isArray(kept.payload.people)) {
		counted = kept.payload;
	} else {
		onProgress({ progress: 8, message: "Counting the people" });
		const stillFaces = [];
		let frame = null;
		for (let i = 0; i < COUNT_STILLS; i++) {
			const ss = ((i + 0.5) / COUNT_STILLS) * durationSec;
			try {
				const still = await frameAt(ss);
				frame = frame ?? { width: still.width, height: still.height };
				stillFaces.push((await faces(still)).filter((f) => f.box.width >= MIN_FACE_PX));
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
	const spans = voiceprints ? chunkSpans(durationSec) : [{ start: 0, end: durationSec }];
	const stamp = partsStamp(numClusters);
	const chunks = [];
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
		const at = {
			progress: 15 + Math.round((i / spans.length) * 55),
			message: spans.length > 1 ? `${what} (part ${i + 1} of ${spans.length})` : what,
		};
		onProgress(at);
		// The separator says nothing until it is done, so the job keeps reporting
		// that it is alive (the row's idle timer reads progress).
		const started = Date.now();
		const tick = setInterval(() => {
			const sec = Math.round((Date.now() - started) / 1000);
			onProgress({ progress: at.progress, message: `${at.message} (${Math.floor(sec / 60)}m ${sec % 60}s)` });
		}, 30_000);
		let part;
		try {
			// The piece with its margins; times the separator gives count from `from`.
			const from = spans.length === 1 ? 0 : Math.max(0, span.start - CHUNK_MARGIN_SEC);
			const to = spans.length === 1 ? durationSec : Math.min(durationSec, span.end + CHUNK_MARGIN_SEC);
			const piece =
				spans.length === 1
					? samples
					: samples.subarray(Math.round(from * SAMPLE_RATE), Math.min(samples.length, Math.round(to * SAMPLE_RATE)));
			const local = spans.length === 1 ? await separate(piece, numClusters, VOICE_THRESHOLD) : await separate(piece, -1, PIECE_THRESHOLD);
			const inside = local
				.map((s) => ({ start: Math.max(span.start, s.start + from), end: Math.min(span.end, s.end + from), speaker: s.speaker }))
				.filter((s) => s.end > s.start);
			let prints = [];
			if (spans.length > 1 && voiceprints) {
				const voices = pieceVoices(inside);
				// A voiceprint may draw on the margins too: more of the voice to go by.
				const made = await voiceprints(
					piece,
					voices.map((voice) => printSpans(local, voice)),
				);
				prints = voices.map((voice, k) => ({
					voice,
					seconds: round2(inside.reduce((sum, s) => (s.speaker === voice ? sum + (s.end - s.start) : sum), 0)),
					embedding: made[k]?.length ? Array.from(made[k]) : null,
				}));
			}
			part = { start: span.start, end: span.end, segments: spans.length === 1 ? local.map((s) => ({ start: s.start, end: s.end, speaker: s.speaker })) : inside, prints };
		} finally {
			clearInterval(tick);
		}
		chunks.push(part);
		await keep("chunk", i, stamp, part);
	}
	const segments = stitchVoices(chunks, numClusters);
	const turns = collapseTurns(segments);
	const seconds = voiceSeconds(turns);

	const votesByVoice = new Map();
	const clipsByVoice = new Map();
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
			const still = await frameAt((clip.start + clip.end) / 2);
			const here = (await faces(still)).filter((f) => f.box.width >= MIN_FACE_PX);
			if (!here.length) continue;
			const frames = await gray(clip, width, height);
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
	const { matched, merged } = settleMatches(
		assignFaces(votesByVoice),
		seconds,
		seen,
		counted.stillsWithFaces,
	);
	const voices = voicesList.map((voice) => ({
		voice,
		seconds: round2(seconds.get(voice) ?? 0),
		clips: clipsByVoice.get(voice) ?? 0,
		votes: matched.get(voice)?.votes ?? 0,
		embedding: matched.get(voice)?.embedding ?? null,
		...(matched.get(voice)?.by ? { by: matched.get(voice).by } : {}),
	}));
	onProgress({
		progress: 100,
		message: merged
			? `${voices.length} voices, but one holds nearly all the talk while ${people} people show: no faces matched`
			: `${voices.length} voices, ${matched.size} matched to faces`,
	});
	return {
		provider: file.provider,
		fileId: file.fileId,
		durationSec: round2(durationSec),
		model: SPEAKERS_MODEL_ID,
		people,
		voices,
		turns,
		...(merged ? { note: `one voice holds nearly all the talk while ${people} people show; faces left unmatched` } : {}),
	};
}

/** Every file in the job; a failed file is reported with its error and the rest go on. */
export async function runSpeakerIndex(args, onProgress = () => {}, onFile = async () => {}, deps = {}) {
	if (!deps.separate && !speakersReady()) throw new Error("the voice models are not on this box");
	const files = Array.isArray(args?.files) ? args.files : [];
	const out = [];
	for (let i = 0; i < files.length; i++) {
		const file = files[i];
		const report = (blob) =>
			onProgress({
				...blob,
				progress: Math.round(((i + (blob.progress ?? 0) / 100) / Math.max(1, files.length)) * 100),
				message: `${file.name || file.fileId}: ${blob.message}`,
			});
		let entry;
		try {
			// One more try after a network error (a download that kept failing).
			const result = await retryFileOnce(file.name || file.fileId, () => speakersForFile(file, report, { ...deps, parts: deps.parts ?? deps.partsFor?.(file) }), deps.retry);
			entry = { ok: true, ...result };
		} catch (e) {
			entry = { ok: false, provider: file.provider, fileId: file.fileId, error: String(e?.message ?? e).slice(0, 500) };
		}
		// The caller may save the file now and hand back what stands in for it
		// in the done result (a marker once the app has saved it).
		const kept = await onFile(file, { ...entry, model: entry.model ?? SPEAKERS_MODEL_ID });
		out.push(kept && typeof kept === "object" ? kept : entry);
	}
	return { ok: out.some((f) => f.ok), model: SPEAKERS_MODEL_ID, files: out };
}
