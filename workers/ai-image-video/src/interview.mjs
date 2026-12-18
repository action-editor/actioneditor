/**
 * A street interview is a list of spoken lines. Each line is its own clip.
 * The first line starts on the opening background. Later lines continue from
 * the previous clip, or start again on a new background.
 *
 * This file is copied into the 3090 image. The Lightning panel re-exports it.
 */

import { h264Args, withNvencFit } from "./h264-encode.mjs";

export function interviewBeatSeconds(text) {
	const words = String(text || "")
		.trim()
		.split(/\s+/)
		.filter(Boolean).length;
	if (!words) return 4;
	return Math.min(8, Math.max(4, Math.ceil(words / 2.2)));
}

/**
 * Wan settles a small held object when it starts from a still: on job
 * a82d8e13 the reporter's microphone turned, shrank and changed hands
 * through the first seven frames of every chunk, which read as a flicker.
 * Each chunk's speech now starts INTERVIEW_SETTLE_SEC into the draw
 * (speechStartSec) and interviewSettleTrimArgs cuts that lead from picture
 * and sound together before the clip is read or finished, so the settling
 * happens off screen and the words land where they did before. The viseme
 * file beside the wav is unchanged by the lead, so the caption window
 * still reads from it.
 */
export const INTERVIEW_SETTLE_SEC = 0.35;

/** The draw for a chunk: the beat's seconds plus the settle lead, within Wan's range. */
export function interviewDrawSeconds(text, settleSec = INTERVIEW_SETTLE_SEC) {
	return Math.min(12, Math.round((interviewBeatSeconds(text) + Math.max(0, Number(settleSec) || 0)) * 100) / 100);
}

/** ffmpeg arguments that cut the settle lead from the front of a drawn chunk, picture and sound alike. */
export function interviewSettleTrimArgs(src, dest, leadSec = INTERVIEW_SETTLE_SEC) {
	const lead = Math.max(0, Number(leadSec) || 0);
	return ["-y", "-ss", lead.toFixed(3), "-i", src, "-vf", withNvencFit(""), ...h264Args({ crf: 14 }), "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", dest];
}

/**
 * ffmpeg arguments that write a clip's last picture frame. The settle trim
 * re-encodes the sound as AAC, whose last frame runs up to 85 ms past the
 * picture, and a seek from the container's end (-sseof -0.08) then landed
 * after the last picture frame and wrote nothing (job b6aeaf87, 2026-11-05,
 * line 1 chunk 1: picture 1.6875 s, sound 1.741 s). The seek now starts
 * tailSec before the end and every decoded frame overwrites the one file
 * (-update 1), so the file holds the last picture frame whatever the
 * sound's length; a clip shorter than the tail decodes from its start.
 */
export function interviewLastFrameArgs(src, dest, tailSec = 0.5) {
	const tail = Math.max(0, Number(tailSec) || 0);
	return ["-y", ...(tail > 0 ? ["-sseof", `-${tail.toFixed(3)}`] : []), "-i", src, "-update", "1", dest];
}

/**
 * The clips' frame rate is Wan's 16. The join of run15 (job a82d8e13) came
 * out at 25 with every third frame doubled, because the opener was drawn
 * at 24 and ffmpeg picked 25 for the mix; the judder read as flicker on
 * the mic. The opener and the place cutaway are now drawn at the join's
 * rate and the join is pinned to it (interviewJoinFilter). No frames are
 * interpolated: RIFE was removed on 4 December 2026 (its training data,
 * Vimeo-90K, carries no licence; plan decision D20).
 */
export const INTERVIEW_FPS = 16;

/**
 * The single is drawn again at the editor's native size before it is
 * animated. The crop is a 0.84 window of the plate blown up 1.65x, so on
 * run15 the single read softer than the two-shot beside it; the editor
 * draws the same shot at about a megapixel and the clip starts from that.
 * Positive wording only (the compose graphs run at CFG 1).
 */
export function interviewSinglePrompt(who) {
	const toward = who === "right" ? "left" : "right";
	return (
		"Picture 1 is a close shot of one person in a street interview. Draw the same shot in full detail: the same person with the same face, hair, clothes, pose, expression and framing, " +
		"with the same background, light and camera position as in Picture 1, " +
		`looking toward the ${toward} edge of the frame at the person they are talking to, the face, eyes, hair and fabric sharp and finely detailed, mouth closed.`
	);
}

/**
 * Whether the editor's single still shows the crop's face where the crop
 * had it: a face found, near the same place (within 12 percent of the
 * frame) and near the same size (0.7 to 1.4 of it). An edit that moved or
 * lost the face is dropped for the plain crop.
 * @param {{ x: number, y: number, w?: number, h?: number, width?: number, height?: number } | null} cropFace
 * @param {{ x: number, y: number, w?: number, h?: number, width?: number, height?: number } | null} editFace
 */
export function interviewSingleMatches(cropFace, editFace, frame) {
	const read = (face) => {
		const x = Number(face?.x);
		const y = Number(face?.y);
		const w = Number(face?.w ?? face?.width);
		const h = Number(face?.h ?? face?.height);
		if (![x, y, w, h].every((n) => Number.isFinite(n)) || w <= 0 || h <= 0) return null;
		return { cx: x + w / 2, cy: y + h / 2, w, h };
	};
	const a = read(cropFace);
	const b = read(editFace);
	const W = Number(frame?.width);
	const H = Number(frame?.height);
	if (!a || !b || !(W > 0) || !(H > 0)) return false;
	if (Math.abs(a.cx - b.cx) > 0.12 * W || Math.abs(a.cy - b.cy) > 0.12 * H) return false;
	const ratio = b.w / a.w;
	return ratio >= 0.7 && ratio <= 1.4;
}

/**
 * Waist-up, not full body. The plate is a medium close-up, so a full-body
 * still handed the compose a face a few dozen pixels tall and the plate
 * came back painterly (job 1095c13a). A waist-up still carries the face at
 * the size the plate needs.
 */
/**
 * Every prompt here names what should be in the picture. "No people" and
 * "no bench" drew people and benches: the model reads the noun and skips
 * the "no". What must stay out goes in the still negative, which the
 * txt2img graph runs at CFG 4, so it has an effect there. The compose and
 * Wan graphs run at CFG 1, where a negative is inert, so those prompts are
 * positive only.
 */
export function characterStillPrompt(description, side = "") {
	const desc = String(description || "").trim();
	if (!desc) return "";
	// Eye lines: the left person's gaze goes a little to the viewer's right
	// and the right person's a little to the viewer's left, so the two-shot
	// reads as a conversation instead of two people staring at the lens.
	const gaze =
		side === "left"
			? "eyes turned a little to the viewer's right, toward someone beside the camera"
			: side === "right"
				? "eyes turned a little to the viewer's left, toward someone beside the camera"
				: "eyes open";
	return `${desc}, medium shot from the waist up, facing the camera, mouth closed, ${gaze}, arms relaxed at the sides, one person alone, standing on a plain seamless light studio backdrop, photoreal, sharp detailed face`;
}

/** What the character still must leave out. Goes to the txt2img negative. */
export function characterStillNegative() {
	return "chair, bench, stool, furniture, second person, extra person, crowd, blurry, low quality, watermark, extra fingers, deformed";
}

/** A frame taller than it is wide: the place is drawn for a portrait window. */
export function isPortraitFrame(frame) {
	const w = Number(frame?.width);
	const h = Number(frame?.height);
	return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > w * 1.1;
}

/**
 * The place, framed for the clip. The landscape wrapper asks for open ground
 * up front; at 9:16 that filled the lower half of the still with bare, washed
 * pavement (job 0d07e057, 2026-11-04). Portrait names what should rise on
 * both sides and keeps the ground to a strip at the bottom.
 */
export function backgroundStillPrompt(description, frame) {
	const desc = String(description || "").trim();
	if (!desc) return "";
	if (isPortraitFrame(frame)) {
		return `${desc}, a deserted scene seen at eye level with the camera looking straight ahead, the place's walls, trees or storefronts rising close on both sides and filling the frame to the top, only a short stretch of clean open ground in the lowest part of the frame close to the camera, anything living far off in the distance, crisp detail and even light`;
	}
	return `${desc}, a deserted scene, open clear ground in the foreground close to the camera, anything living far off in the distance`;
}

/** What the background still must leave out. Goes to the txt2img negative. */
export function backgroundStillNegative() {
	return "person, people, pedestrian, passerby, figure, silhouette, face, crowd, animal, blurry, low quality, watermark";
}

/**
 * One compose with three pictures: the place, the left person, the right
 * person. Placing the two people in two passes ("add this person, keep
 * anyone already there") lost the second person's identity and left a
 * third figure at the frame edge (job 1095c13a: the woman came out as a
 * second man). Naming each picture and its side in one edit keeps both.
 * The background line names what to keep (buildings, ground, light, time
 * of day): "every seat in it empty" made Qwen draw an indoor hall of empty
 * seats in place of the outdoor street (ZeroGPU studio test, 2026-12-05).
 */
export function interviewPlacePrompt() {
	return "Picture 1 is the place. Picture 2 is the first person. Picture 3 is the second person. Put the person from Picture 2 on the left and the person from Picture 3 on the right, both standing in the foreground only a few feet from the camera and the same distance from it, cropped around the waist, heads near the top of the frame, faces large and sharp, turned a little toward each other. Exactly two people in the foreground, each drawn once, with clear open ground around them. Both stand upright on their feet. Keep each person's face, hair, clothes, body size and weight exactly as in their own picture, and anything they are holding, such as a microphone. A microphone is held out between them, toward the other person, the way a street reporter holds one. Behind them is the place from Picture 1, kept exactly as it is: the same buildings, ground, light and time of day.";
}

/** The two-pass fallback (one person per edit) when the three-picture compose fails. */
export function interviewPlaceFallbackPrompt() {
	return "A medium close-up, camera only a few feet away. Both people are large in the foreground and stand near each other, cropped around the waist, heads near the top, faces large and sharp. They are the same distance from the camera. Place the first character on the left and the second character on the right. Both are standing upright and facing one another. Exactly two people, each drawn once, filling the foreground. Behind them the place stays exactly as it is: the same buildings, ground, light and time of day. Keep each character's face, body, and clothes.";
}

/**
 * A clip ends this long after the last word. The talking scene's own tail
 * (0.18 s) cuts an answer off at the word; an interview wants the speaker
 * to finish and the listener to react before the cut.
 */
export const INTERVIEW_SPEECH_TAIL_SEC = 0.7;

/** Clips are upscaled this much after Wan; Wan itself renders the 832x480 frame. */
export const INTERVIEW_UPSCALE = 2;
/**
 * The upscale runs the photo model at 4x and scales down to 2x: the 2x video
 * model (realesr-animevideov3) smooths skin on photoreal faces.
 */
export const INTERVIEW_UPSCALE_PASS = 4;
export const INTERVIEW_UPSCALE_MODEL = "realesrgan-x4plus";

/**
 * Wan renders at most 81 frames, 5 s at 16 fps, so a line that speaks for
 * longer outruns its picture. A long line is split into chunks of at most
 * this many words (Kokoro speaks 2.2 to 2.8 words a second), each its own
 * clip continuing from the last frame of the one before.
 */
export const INTERVIEW_CHUNK_MAX_WORDS = 9;
/** The tail after a chunk that another chunk follows; the last chunk keeps the full tail. */
export const INTERVIEW_CHUNK_TAIL_SEC = 0.12;

export const INTERVIEW_CHUNK_MIN_WORDS = 3;

/**
 * A long line in chunks Wan can hold: as few chunks as the cap allows, as
 * even in length as the words permit, breaking at a sentence end before a
 * clause end before a plain word gap, and never a chunk under three words.
 * The greedy cut at the cap left "…to the market for" / "flowers." on job
 * 6b07e3d6 (2026-11-05): a one-word clip, a render and an upscale for a
 * shot nobody can read. A plain word break costs about a three-word
 * imbalance, so a clause end wins unless it leaves the halves lopsided.
 */
const CHUNK_END_WORDS = new Set(["a", "an", "the", "to", "of", "for", "and", "but", "or", "nor", "so", "in", "on", "at", "with", "from", "by", "as", "if", "that", "i", "we", "you", "he", "she", "they", "it", "am", "is", "are", "was", "were", "be", "my", "our", "your", "his", "her", "their", "its", "i'm", "we're", "you're", "they're", "he's", "she's", "it's", "i'll", "we'll", "you'll", "i've", "we've", "you've"]);

export function splitInterviewLine(text, maxWords = INTERVIEW_CHUNK_MAX_WORDS, minWords = INTERVIEW_CHUNK_MIN_WORDS) {
	const words = String(text || "")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	const n = words.length;
	if (!n) return [];
	const max = Math.max(1, Math.floor(Number(maxWords) || INTERVIEW_CHUNK_MAX_WORDS));
	if (n <= max) return [words.join(" ")];
	const min = Math.max(1, Math.min(Math.floor(Number(minWords) || 1), max));
	// The break cost after word i: a sentence end is free, a clause end
	// nearly so, a bare word gap dear, and dearer still after a word no
	// phrase ends on ("and then I" / "am off").
	const bare = (i) => !/[.!?,;:]["')\]]*$/.test(words[i]);
	const breakCost = (i) => {
		if (/[.!?]["')\]]*$/.test(words[i])) return 0;
		if (/[,;:]["')\]]*$/.test(words[i])) return 1;
		return 9 + (CHUNK_END_WORDS.has(words[i].toLowerCase().replace(/[^a-z']/g, "")) ? 3 : 0);
	};
	const solve = (k) => {
		if (k < 1 || k * min > n) return null;
		const target = n / k;
		const INF = Number.POSITIVE_INFINITY;
		const best = Array.from({ length: n + 1 }, () => new Array(k + 1).fill(INF));
		const from = Array.from({ length: n + 1 }, () => new Array(k + 1).fill(-1));
		best[0][0] = 0;
		for (let c = 1; c <= k; c++) {
			for (let j = min; j <= n; j++) {
				for (let len = min; len <= max && len <= j; len++) {
					const prev = best[j - len][c - 1];
					if (prev === INF) continue;
					const cost = prev + (len - target) ** 2 + (j < n ? breakCost(j - 1) : 0);
					if (cost < best[j][c]) {
						best[j][c] = cost;
						from[j][c] = len;
					}
				}
			}
		}
		if (best[n][k] === INF) return null;
		const lens = [];
		let j = n;
		for (let c = k; c > 0; c--) {
			lens.unshift(from[j][c]);
			j -= from[j][c];
		}
		let at = 0;
		let bareBreaks = 0;
		const chunks = lens.map((len, index) => {
			const chunk = words.slice(at, at + len).join(" ");
			at += len;
			if (index < lens.length - 1 && bare(at - 1)) bareBreaks += 1;
			return chunk;
		});
		return { chunks, bareBreaks };
	};
	// As few chunks as the cap allows; one more only when that lets every
	// break fall on a sentence or clause end where the fewer could not.
	let k = Math.ceil(n / max);
	while (k > 1 && k * min > n) k -= 1;
	const fewer = solve(k);
	if (!fewer) {
		const runs = [];
		for (let i = 0; i < n; i += max) runs.push(words.slice(i, i + max).join(" "));
		return runs;
	}
	if (fewer.bareBreaks > 0) {
		const more = solve(k + 1);
		if (more && more.bareBreaks === 0) return more.chunks;
	}
	return fewer.chunks;
}

/** A short cut to the listener between the chunks of a long answer. */
export const INTERVIEW_REACTION_SEC = 1.2;
export const INTERVIEW_CUTAWAY_SEC = INTERVIEW_REACTION_SEC;

/**
 * What Wan draws for the listener: longer than the cut, because a take
 * from a still of someone facing the lens needs the first second for the
 * head to turn (job aa76eaaf's 1.2 s reaction stayed on the camera at yaw
 * 0.03). The cut keeps the last INTERVIEW_REACTION_SEC of the draw.
 */
export const INTERVIEW_REACTION_DRAW_SEC = 2;

/** The window kept from a reaction draw: its last keepSec, or all of a shorter draw. */
export function interviewReactionKeep(drawSec, keepSec = INTERVIEW_REACTION_SEC) {
	const d = Math.max(0, Number(drawSec) || 0);
	const want = Math.max(0.2, Number(keepSec) || INTERVIEW_REACTION_SEC);
	const k = d > 0 ? Math.min(want, d) : want;
	return { startSec: Math.round(Math.max(0, d - k) * 1000) / 1000, durationSec: Math.round(k * 1000) / 1000 };
}

/**
 * What a re-roll leaves on the clip so a run shows what happened: whether
 * the second take was kept, the reads of both takes, or the failure. Job
 * aa76eaaf recorded only yaw and rerolled, which could not tell a re-roll
 * that lost from one that never ran.
 * @param {{ kept?: boolean, firstYaw?: number | null, firstScore?: number | null, yaw?: number | null, score?: number | null, error?: unknown }} [reads]
 * @returns {{ kept: boolean, firstYaw?: number, firstScore?: number, yaw?: number, score?: number, error?: string }}
 */
export function interviewRerollRecord({ kept = false, firstYaw = null, firstScore = null, yaw = null, score = null, error = null } = {}) {
	const record = { kept: Boolean(kept) };
	if (firstYaw != null) record.firstYaw = firstYaw;
	if (firstScore != null) record.firstScore = firstScore;
	if (yaw != null) record.yaw = yaw;
	if (score != null) record.score = score;
	if (error) record.error = String(error).slice(0, 200);
	return record;
}

/**
 * What a long answer on a single cuts away to after its first chunk: the
 * listener, or the place (a second drift on the empty place, the opener's
 * move reversed, which reads as b-roll and costs no render). Singles come
 * every other line, so the choice alternates on floor(line / 2); an answer
 * of three chunks or more gets the other one after its second chunk. The
 * rule reads only the line's own index, so a line on another box agrees.
 * Null when the chunk has no cutaway.
 */
export function interviewCutaway({ line, chunk, chunks, shot }) {
	if (shot !== "close") return null;
	const count = Math.max(0, Math.floor(Number(chunks) || 0));
	if (count < 2) return null;
	const ordinal = Math.floor(Math.max(0, Math.floor(Number(line) || 0)) / 2);
	const first = ordinal % 2 === 0 ? "reaction" : "place";
	const second = first === "reaction" ? "place" : "reaction";
	if (chunk === 0) return first;
	if (chunk === 1 && count >= 3) return second;
	return null;
}

/** The place cutaway drifts left and opens up a little, the opposite move to the opener, with the fade left to the opener. */
export function interviewCutawayFilter(durationSec, width, height, fps = INTERVIEW_FPS) {
	const d = Math.max(0.5, Number(durationSec) || INTERVIEW_CUTAWAY_SEC);
	// The window opens from 0.88 to 0.92 of the place and slides left.
	return interviewZoomFilter({ durationSec: d, fps, width, height, zoom: [1 / 0.88, 1 / 0.92], x: [0.65, 0.35], y: [0.45, 0.45] });
}

/**
 * A slow zoom on a still or a clip, as zoompan. ffmpeg's crop filter reads
 * its width and height once and moves only x and y per frame, so every size
 * drift written as a crop (the opener's pull-out, the place cutaway's widen,
 * the push-in on a long chunk) was a still picture; job17 (2026-11-05)
 * measured zero change between the opener's frames. zoompan evaluates the
 * zoom on every output frame: `zoom` is the factor at the start and the end
 * (1 is the whole picture), `x` and `y` where the window sits in the slack
 * (0 to 1) at the start and the end, d=1 gives one output frame per input
 * frame, so the move takes exactly the clip's frames and ends on its last.
 */
export function interviewZoomFilter({ durationSec, fps = INTERVIEW_FPS, width, height, zoom, x = [0.5, 0.5], y = [0.5, 0.5] }) {
	const rate = Math.max(1, Number(fps) || INTERVIEW_FPS);
	const frames = Math.max(2, Math.round(Math.max(0.1, Number(durationSec) || 1) * rate));
	const num = (v) => String(Number(Number(v).toFixed(4)));
	const ramp = ([a, b]) => (Math.abs(b - a) < 1e-9 ? num(a) : `(${num(a)}+${num(b - a)}*min((on-1)/${frames - 1},1))`);
	return (
		`zoompan=z='${ramp(zoom)}':x='(iw-iw/zoom)*${ramp(x)}':y='(ih-ih/zoom)*${ramp(y)}'` +
		`:d=1:s=${width}x${height}:fps=${num(rate)}`
	);
}

/**
 * How far a face is turned from the camera, from the detector's five
 * points (eyes, nose, mouth corners): the nose's offset from the midpoint
 * of the eyes over half the eye spacing. About 0 straight on, 0.3 at 20
 * degrees, 0.8 at 45, past 1 near profile; the sign is the direction. The
 * stills look a little toward each other on purpose, so the limit sits at
 * the 45-degree mark. Null without the points.
 */
export const INTERVIEW_YAW_LIMIT = 0.75;

export function faceYaw(kps) {
	if (!Array.isArray(kps) || kps.length < 3) return null;
	const lx = Number(kps[0]?.[0]);
	const rx = Number(kps[1]?.[0]);
	const nx = Number(kps[2]?.[0]);
	if (![lx, rx, nx].every(Number.isFinite)) return null;
	const spacing = Math.abs(rx - lx);
	if (spacing < 2) return null;
	const yaw = (nx - (lx + rx) / 2) / (spacing / 2);
	return Math.max(-3, Math.min(3, Math.round(yaw * 100) / 100));
}

/** The chunk is drawn again when its sampled frames average past the limit. */
export function interviewFaceTurned(yaws, limit = INTERVIEW_YAW_LIMIT) {
	const seen = (Array.isArray(yaws) ? yaws : []).map(Number).filter(Number.isFinite);
	if (!seen.length) return false;
	return seen.reduce((sum, yaw) => sum + Math.abs(yaw), 0) / seen.length > limit;
}

/** Where the yaw is read on a chunk: the middle and the last frame. */
export function interviewYawSampleTimes(durationSec) {
	const d = Math.max(0.2, Number(durationSec) || 0);
	return [Math.round(d * 0.5 * 1000) / 1000, Math.max(0, Math.round((d - 0.1) * 1000) / 1000)];
}

/**
 * The seed a turned-away chunk is drawn again at. The scene graph samples
 * at seed 0 unless told otherwise (comfy-jobs passes 0 when none is given
 * and the runtime writes it), so the first draw is the graph's own and the
 * re-roll steps to one of its own per line and chunk.
 */
export function interviewRerollSeed(line, chunk = 0) {
	const l = Math.max(0, Math.floor(Number(line) || 0));
	const c = Math.max(0, Math.floor(Number(chunk) || 0));
	return 100003 + l * 97 + c * 7;
}

/**
 * The listener's still, turned before it is animated. Wan keeps the pose
 * of the still it starts from: two 2 s draws from the plate crop of a man
 * facing the lens both stayed on the lens (jobs aa76eaaf and b0e20843,
 * 2026-11-05, re-roll scores 0.41 and 2.03), so the turn is asked of the
 * image editor instead, once per plate, and the motion prompt then holds
 * a pose that already exists. Positive wording only: the compose graphs
 * run at CFG 1, where a negative is inert.
 */
export function interviewListenerStillPrompt(who) {
	const toward = who === "right" ? "left" : "right";
	return `Picture 1 is one person listening in a street interview. Keep this same person with the same face, hair, clothes, body, framing, background, light and camera position as in Picture 1. Turn the head clearly toward the ${toward} edge of the frame, about forty-five degrees, with the eyes looking the same way at the person who stands just out of view there and is speaking to them. Mouth closed, a calm attentive expression, standing upright in place.`;
}

export function interviewReactionMotion(who) {
	const side = who === "right" ? "person on the right" : "person on the left";
	const toward = who === "right" ? "left" : "right";
	return `street interview close-up, camera locked on the ${side}, who listens with head and eyes turned a little toward the ${toward} edge of the frame where the person speaking stands just out of view, a small nod, mouth closed, standing upright in place`;
}

/**
 * Whether the listener's take looks at the speaker: the nose should sit
 * toward the speaker's side (positive yaw means the head turned toward
 * the viewer's right), neither at the lens nor in profile. The reaction on
 * job 6b07e3d6 looked straight into the camera. A take that fails is drawn
 * once more; interviewListenerScore picks the better of the two (lower).
 */
export const INTERVIEW_LISTENER_YAW = { min: 0.15, ideal: 0.45, max: 1.3 };

export function interviewListenerScore(yaws, who) {
	const seen = (Array.isArray(yaws) ? yaws : []).map(Number).filter(Number.isFinite);
	if (!seen.length) return null;
	const mean = seen.reduce((sum, yaw) => sum + yaw, 0) / seen.length;
	// The listener on the left turns toward the viewer's right.
	const toward = who === "right" ? -mean : mean;
	if (toward < 0) return 2 + Math.abs(toward);
	return Math.round(Math.abs(toward - INTERVIEW_LISTENER_YAW.ideal) * 100) / 100;
}

export function interviewListenerLooksAway(yaws, who) {
	const seen = (Array.isArray(yaws) ? yaws : []).map(Number).filter(Number.isFinite);
	if (!seen.length) return false;
	const mean = seen.reduce((sum, yaw) => sum + yaw, 0) / seen.length;
	const toward = who === "right" ? -mean : mean;
	return toward < INTERVIEW_LISTENER_YAW.min || toward > INTERVIEW_LISTENER_YAW.max;
}

/**
 * Two-shots after the first continue from the last two-shot's final frame,
 * so the cut back is not the identical plate frame, and every third one
 * starts from the plate again so the chain never runs deeper than two.
 */
export function interviewTwoShotStart(twoShotIndex) {
	return twoShotIndex % 3 === 0 ? "plate" : "chain";
}

/** A slow push-in, in post: the two-shot grows 3 percent over the clip, a single 2. */
export function interviewPushAmount(shot) {
	return shot === "close" ? 0.02 : 0.03;
}

export function interviewPushFilter(durationSec, amount, width, height, fps = INTERVIEW_FPS) {
	const a = Number(amount) || 0;
	return interviewZoomFilter({ durationSec, fps, width, height, zoom: [1, 1 + a] });
}

/**
 * Each line is its own text-to-speech take, so levels differ between lines
 * and the dry studio voice sits on top of the street. Normalise the level
 * and add a touch of outdoor room tone. Timing is unchanged, so the viseme
 * file made at synthesis still lines up.
 */
export function interviewVoiceFilter() {
	return "loudnorm=I=-16:TP=-1.5:LRA=11,highpass=f=80,aecho=0.7:0.25:11:0.05";
}

export function interviewMotion(who, motion, shot = "two") {
	const side = who === "right" ? "person on the right" : "person on the left";
	const base =
		shot === "close"
			? `street interview close-up, camera locked on the ${side}, who speaks, face large and sharp, standing upright in place with feet planted`
			: `street interview, camera locked close on both people, faces stay large, the ${side} speaks, the other listens with small nods and eyes on the speaker, both people stay standing upright in place with their feet planted`;
	const extra = String(motion || "").trim();
	return extra ? `${base}, ${extra}` : base;
}

/**
 * Which camera each line uses. A real street interview cuts between the
 * two-shot and a single on whoever is answering. The first line and any
 * line on a new background establish the place in the two-shot; after
 * that the lines alternate, a single then the two-shot, unless the line
 * asks for a shot of its own.
 */
export function interviewShotPlan(beats) {
	return beats.map((beat, index) => {
		if (beat?.shot === "close" || beat?.shot === "two") return beat.shot;
		if (index === 0 || beat?.start === "background") return "two";
		return index % 2 === 1 ? "close" : "two";
	});
}

/**
 * The single: a window on the speaker's side of the plate, which the caller
 * scales to the clip frame. The plate is composed at 1.5x the clip with the
 * two people on their own halves, so a window 0.48 of the plate wide holds
 * one person alone and is still the clip's own resolution or better. A
 * window the clip's full width (job 26cbf44f, 2026-11-04) sliced the other
 * person's face at the frame edge. Null when the plate is no larger than
 * the clip.
 */
/**
 * The same window, centred on a detected face instead of the fixed side,
 * but kept on that person's half of the plate: with the mic held out the
 * two stand close, and a window centred on one face reached the other's
 * (job 4f632f20, 2026-11-04). With the other face known, the window
 * reaches toward it for look room, stopping short of that face.
 * @param {{ x: number, y: number, w: number, h: number } | null} [otherFace]
 */
export function interviewCloseCropAtFace(plateWidth, plateHeight, face, frame, who = "left", otherFace = null) {
	const base = interviewCloseCrop(plateWidth, plateHeight, who, frame);
	if (!base) return null;
	const fx = Number(face?.x);
	const fy = Number(face?.y);
	const fw = Number(face?.w ?? face?.width);
	const fh = Number(face?.h ?? face?.height);
	if (![fx, fy, fw, fh].every((n) => Number.isFinite(n)) || fw <= 0 || fh <= 0) return null;
	const W = Number(plateWidth);
	const H = Number(plateHeight);
	const cx = fx + fw / 2;
	const cy = fy + fh / 2;
	const w = Number(frame?.width);
	const h = Number(frame?.height);
	// The speaker sits on the far third, looking into the room toward the
	// other person, whose shoulder and the mic may enter the near edge. The
	// window may reach up to that person's face (its near edge plus a
	// margin) when the detector found it, else only to the plate's middle.
	const ox = Number(otherFace?.x);
	const ow = Number(otherFace?.w ?? otherFace?.width);
	const otherKnown = Number.isFinite(ox) && Number.isFinite(ow) && ow > 0;
	const margin = Math.round(0.02 * W);
	const bound = who === "right" ? (otherKnown ? ox + ow + margin : Math.round(0.47 * W)) : (otherKnown ? ox - margin : Math.round(0.53 * W));
	const target = who === "right" ? 0.62 : 0.38;
	const fit = (width) => {
		const height = Math.min(H, Math.round((width * h) / w / 2) * 2);
		let x = cx - target * width;
		if (who === "right") x = Math.min(Math.max(x, bound), W - width);
		else x = Math.max(Math.min(x, bound - width), 0);
		x = Math.round(Math.min(Math.max(x, 0), W - width));
		// The face sits in the upper third of the single.
		const y = Math.round(Math.min(Math.max(cy - height * 0.32, 0), H - height));
		return { x, y, width, height, pos: (cx - x) / width };
	};
	let crop = fit(base.width);
	// When the other face pins the window, a slightly tighter one gives the
	// speaker back some room; the plate is 1.5x the clip, so 0.84 of the
	// window is still near the clip's own resolution.
	for (const scale of [0.92, 0.84]) {
		if (Math.abs(crop.pos - target) < 0.06) break;
		const tighter = fit(Math.round((base.width * scale) / 2) * 2);
		if (Math.abs(tighter.pos - target) < Math.abs(crop.pos - target)) crop = tighter;
	}
	return { x: crop.x, y: crop.y, width: crop.width, height: crop.height };
}

export function interviewCloseCrop(plateWidth, plateHeight, who, frame) {
	const W = Number(plateWidth);
	const H = Number(plateHeight);
	const w = Number(frame?.width);
	const h = Number(frame?.height);
	if (![W, H, w, h].every((n) => Number.isFinite(n) && n > 0)) return null;
	if (W < w * 1.2 || H < h) return null;
	const width = Math.min(W, Math.round((0.48 * W) / 2) * 2);
	const height = Math.min(H, Math.round((width * h) / w / 2) * 2);
	const cx = who === "right" ? 0.72 * W : 0.28 * W;
	const x = Math.round(Math.min(Math.max(cx - width / 2, 0), W - width));
	const y = Math.round(Math.min(Math.max(0.1 * H, 0), H - height));
	return { x, y, width, height };
}

export function parseInterviewBeats(raw) {
	let list = raw;
	if (typeof raw === "string") {
		const text = raw.trim();
		if (!text) list = [];
		else {
			try {
				list = JSON.parse(text);
			} catch {
				throw new Error("The dialog could not be read.");
			}
		}
	}
	if (!Array.isArray(list)) throw new Error("Add at least one line of dialog.");
	const beats = [];
	for (const row of list) {
		const text = String(row?.text || "").trim();
		if (!text) continue;
		const who = row?.who === "right" ? "right" : "left";
		// Every line starts fresh from the plate unless it asks to continue:
		// a line grown from the previous clip's last frame is a re-encode of
		// a re-encode, and by the fourth line both faces had softened.
		const start =
			row?.start === "background" ? "background" : row?.start === "previous" ? "previous" : "plate";
		const shot = row?.shot === "close" || row?.shot === "two" ? row.shot : "";
		beats.push({
			who,
			text,
			motion: String(row?.motion || "").trim(),
			start: beats.length === 0 ? "plate" : start,
			shot,
			backgroundPrompt: String(row?.backgroundPrompt || "").trim(),
			backgroundPath: typeof row?.backgroundPath === "string" ? row.backgroundPath : "",
		});
	}
	if (!beats.length) throw new Error("Add at least one line of dialog.");
	if (beats.length > 12) throw new Error("An interview can have up to 12 lines.");
	return beats;
}

function sideReady(side) {
	return Boolean(String(side?.imagePath || "").trim() || String(side?.prompt || "").trim());
}

/** Throws when a side, the place, or a new background is missing. */
export function validateInterview(input) {
	const left = input?.left || {};
	const right = input?.right || {};
	const background = input?.background || {};
	if (!sideReady(left)) throw new Error("Left needs a photo or a description.");
	if (!sideReady(right)) throw new Error("Right needs a photo or a description.");
	if (left.engine === "chatterbox" && !String(left.refAudio || "").trim()) {
		throw new Error("Left uses Chatterbox, so upload a short recording of that voice.");
	}
	if (right.engine === "chatterbox" && !String(right.refAudio || "").trim()) {
		throw new Error("Right uses Chatterbox, so upload a short recording of that voice.");
	}
	if (!sideReady(background)) throw new Error("Add a background photo or describe the place.");
	const beats = parseInterviewBeats(input?.beats);
	beats.forEach((beat, index) => {
		if (beat.start === "background" && !sideReady({ imagePath: beat.backgroundPath, prompt: beat.backgroundPrompt })) {
			throw new Error(`Line ${index + 1} needs a new background photo or a description.`);
		}
	});
	return beats;
}

/**
 * The options a Street Interview takes beyond its people, place and lines.
 * Flat on the job args, so the editor panel, the MCP tool and the Lightning
 * form all pass the same keys.
 *
 * - openingSec: an establishing shot of the empty place with a slow drift
 *   before the first two-shot. 0 turns it off.
 * - jcut: the answer's sound starts a few frames before the picture cuts
 *   to the single on the speaker.
 * - plateCandidates: how many composes of the plate to draw; the face
 *   layout checker keeps the best one.
 * - parallel: once the plate exists, lines that start from it are
 *   independent, so other Comfy boxes may render them at the same time.
 */
export const INTERVIEW_OPENING_SEC_DEFAULT = 1.5;
export const INTERVIEW_OPENING_SEC_MAX = 3;
export const INTERVIEW_PLATE_CANDIDATES_DEFAULT = 3;
export const INTERVIEW_PLATE_CANDIDATES_MAX = 3;
export const INTERVIEW_JCUT_SEC = 0.2;

export function interviewOptions(args) {
	const input = args && typeof args === "object" ? args : {};
	let openingSec = 0;
	if (input.openingSec != null && input.openingSec !== "") {
		const n = Number(input.openingSec);
		if (Number.isFinite(n) && n > 0) openingSec = Math.min(INTERVIEW_OPENING_SEC_MAX, n);
	} else if (input.opening === true || input.opening === "true" || input.opening === "on") {
		openingSec = INTERVIEW_OPENING_SEC_DEFAULT;
	}
	let plateCandidates = INTERVIEW_PLATE_CANDIDATES_DEFAULT;
	if (input.plateCandidates != null && input.plateCandidates !== "") {
		const n = Math.round(Number(input.plateCandidates));
		if (Number.isFinite(n) && n >= 1) plateCandidates = Math.min(INTERVIEW_PLATE_CANDIDATES_MAX, n);
	}
	const off = (v) => v === false || v === "false" || v === "off" || v === 0 || v === "0";
	return {
		openingSec: Math.round(openingSec * 100) / 100,
		jcut: !off(input.jcut),
		plateCandidates,
		parallel: !off(input.parallel),
		// A still drawn before for the same words and size comes back from
		// storage instead of txt2img; off draws everything again.
		stillCache: !off(input.stillCache),
	};
}

/**
 * The establishing shot: the plate with both people already there, fading
 * up on a window a little right of centre that eases out until its last
 * frame is the whole plate. The first line's two-shot starts from that same
 * plate, so the people are on screen from the first frame and the opener
 * runs into the line instead of cutting to it (run15 opened on the empty
 * place and the pair popped in on the cut). The window is a crop with the
 * time in its expressions on a looped still, scaled to the output; `fps`
 * is the still's rate, so the pull-out lands on the last drawn frame.
 */
export function interviewOpeningFilter(durationSec, width, height, fps = INTERVIEW_FPS) {
	const total = Math.max(0.5, Number(durationSec) || INTERVIEW_OPENING_SEC_DEFAULT);
	// From 0.90 of the plate, a little right of centre, out to the whole plate on the last frame.
	return `${interviewZoomFilter({ durationSec: total, fps, width, height, zoom: [1 / 0.9, 1], x: [0.6, 0.6], y: [0.5, 0.5] })},fade=t=in:st=0:d=0.3`;
}

/**
 * Where each clip's sound sits in the join. A J-cut item's sound starts
 * `jcutSec` before its picture: the clip before it loses that much of its
 * tail (the speech tail after the last word) and the item's own sound is
 * padded by the same amount at its end, so the audio track stays as long
 * as the video track and a plain concat lays both.
 */
/**
 * A cutaway (the listener, the place) in the middle of an answer lays its
 * picture over the start of the next chunk while that chunk's sound plays:
 * the cutaway's own sound is dropped, the next chunk's picture is trimmed
 * by the cutaway's length at its start, its sound runs in full. The answer
 * never pauses. A chunk too short to lose that much picture (under the
 * cutaway plus INTERVIEW_OVERLAY_REST_SEC) drops the cutaway instead of
 * opening a silent hole, which is what job 6b07e3d6 had (1.5 s of nothing
 * between "old friend," and "and then").
 */
export const INTERVIEW_OVERLAY_REST_SEC = 0.5;

export function isInterviewCutaway(item) {
	return item?.kind === "reaction" || item?.kind === "place";
}

export function interviewJoinPlan(items, jcutSec = INTERVIEW_JCUT_SEC) {
	const J = Math.max(0, Number(jcutSec) || 0);
	const plan = [];
	let offset = 0;
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		const full = Math.max(0.05, Number(item.durationSec) || 0);
		const row = { index: i, durationSec: full, audioSec: full, startSec: offset, leadSec: 0, trimSec: 0, padSec: 0, skipSec: 0, silent: false, drop: false };
		const before = plan[i - 1];
		if (before?.silent && !before.drop) {
			// The chunk under the cutaway: sound in full from the cutaway's start, picture from where the cutaway ends.
			row.skipSec = before.durationSec;
			row.durationSec = Math.max(0.05, full - row.skipSec);
			row.leadSec = row.skipSec;
		} else {
			const lead = i > 0 && item.jcut === true && J > 0 && Math.min(full, Number(items[i - 1].durationSec) || 0) > J * 3 ? J : 0;
			row.leadSec = lead;
			row.padSec = lead;
			if (lead > 0) before.trimSec = lead;
		}
		const next = items[i + 1];
		if (isInterviewCutaway(item) && next && next.kind === "speech" && next.line === item.line) {
			if ((Number(next.durationSec) || 0) >= full + INTERVIEW_OVERLAY_REST_SEC) {
				row.silent = true;
			} else {
				row.drop = true;
				row.durationSec = 0;
				row.audioSec = 0;
			}
		}
		plan.push(row);
		offset += row.durationSec;
	}
	return plan;
}

/**
 * The ffmpeg filter graph for a join plan: video concat pinned to one rate
 * (a clip at another rate is resampled there instead of ffmpeg picking 25
 * for the mix), audio trimmed and padded per item, then concat.
 */
export function interviewJoinFilter(plan, fps = INTERVIEW_FPS) {
	const shown = plan.filter((row) => !row.drop);
	const heard = plan.filter((row) => !row.drop && !row.silent);
	const pre = [];
	const videoLabels = shown.map((row) => {
		if (!(row.skipSec > 0)) return `[${row.index}:v]`;
		pre.push(`[${row.index}:v]trim=start=${row.skipSec.toFixed(3)},setpts=PTS-STARTPTS[v${row.index}]`);
		return `[v${row.index}]`;
	});
	const video = `${videoLabels.join("")}concat=n=${shown.length}:v=1:a=0,fps=${Math.max(1, Number(fps) || INTERVIEW_FPS)}[v]`;
	const audio = heard.map((row) => {
		const steps = [];
		const audioSec = Number.isFinite(row.audioSec) ? row.audioSec : row.durationSec;
		if (row.trimSec > 0) {
			steps.push(`atrim=0:${(audioSec - row.trimSec).toFixed(3)}`, "asetpts=PTS-STARTPTS");
		}
		if (row.padSec > 0) steps.push(`apad=pad_dur=${row.padSec.toFixed(3)}`);
		if (!steps.length) steps.push("anull");
		return `[${row.index}:a]${steps.join(",")}[a${row.index}]`;
	});
	const join = `${heard.map((row) => `[a${row.index}]`).join("")}concat=n=${heard.length}:v=0:a=1[a]`;
	return [...pre, video, ...audio, join].join(";");
}

/**
 * When the words start and stop inside a spoken clip, from the viseme
 * events the synthesis wrote beside the wav. Falls back to the whole clip
 * minus the speech tail.
 */
export function interviewCueWindow(events, durationSec, tailSec = INTERVIEW_SPEECH_TAIL_SEC) {
	const dur = Math.max(0.1, Number(durationSec) || 0);
	const voiced = (Array.isArray(events) ? events : []).filter(
		(ev) => ev && ev.v !== "sil" && Number.isFinite(Number(ev.t)) && Number(ev.d) > 0,
	);
	if (!voiced.length) return { onsetSec: 0, endSec: Math.round(Math.max(0.1, dur - tailSec) * 1000) / 1000 };
	const onset = Math.max(0, Math.min(...voiced.map((ev) => Number(ev.t))));
	const end = Math.min(dur, Math.max(...voiced.map((ev) => Number(ev.t) + Number(ev.d))));
	return { onsetSec: Math.round(onset * 1000) / 1000, endSec: Math.round(Math.max(onset + 0.1, end) * 1000) / 1000 };
}

function srtTime(sec) {
	const ms = Math.max(0, Math.round(Number(sec) * 1000));
	const h = Math.floor(ms / 3_600_000);
	const m = Math.floor((ms % 3_600_000) / 60_000);
	const s = Math.floor((ms % 60_000) / 1000);
	const pad = (n, w) => String(n).padStart(w, "0");
	return `${pad(h, 2)}:${pad(m, 2)}:${pad(s, 2)},${pad(ms % 1000, 3)}`;
}

/** An SRT file from cues [{ startSec, endSec, text }], in order, overlaps closed. */
/**
 * A cue too short to read (under minSec) joins the cue before it, words
 * and window both, so a one-word tail never flashes by on its own.
 */
export const INTERVIEW_CUE_MIN_SEC = 0.7;

export function interviewMergeShortCues(cues, minSec = INTERVIEW_CUE_MIN_SEC) {
	const rows = (Array.isArray(cues) ? cues : [])
		.filter((cue) => cue && String(cue.text || "").trim())
		.map((cue) => ({ startSec: Number(cue.startSec) || 0, endSec: Number(cue.endSec) || 0, text: String(cue.text).trim() }))
		.sort((a, b) => a.startSec - b.startSec);
	const out = [];
	for (const row of rows) {
		const last = out[out.length - 1];
		if (last && row.endSec - row.startSec < minSec) {
			last.text = `${last.text} ${row.text}`;
			last.endSec = Math.max(last.endSec, row.endSec);
			continue;
		}
		out.push({ ...row });
	}
	return out;
}

export function interviewSrt(cues) {
	const rows = (Array.isArray(cues) ? cues : [])
		.filter((cue) => cue && String(cue.text || "").trim())
		.map((cue) => ({ start: Number(cue.startSec) || 0, end: Number(cue.endSec) || 0, text: String(cue.text).trim() }))
		.sort((a, b) => a.start - b.start);
	const out = [];
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		const next = rows[i + 1];
		let end = Math.max(row.start + 0.3, row.end);
		if (next && end > next.start - 0.05) end = Math.max(row.start + 0.2, next.start - 0.05);
		out.push(`${i + 1}\n${srtTime(row.start)} --> ${srtTime(end)}\n${row.text}\n`);
	}
	return out.join("\n");
}

/**
 * How well a composed plate matches the brief: the left person's face on
 * the left half, the right person's on the right, both a good size, level
 * with each other and clearly apart. Faces come from the detector with a
 * side hint; a plate with one face answers both hints with the same box.
 * Higher is better; a missing face scores below any plate with two.
 */
export function interviewPlateScore(size, leftFace, rightFace) {
	const W = Math.max(1, Number(size?.width) || 1);
	const H = Math.max(1, Number(size?.height) || 1);
	const box = (f) =>
		f && Number(f.w) > 0 && Number(f.h) > 0
			? { cx: (Number(f.x) + Number(f.w) / 2) / W, cy: (Number(f.y) + Number(f.h) / 2) / H, h: Number(f.h) / H }
			: null;
	const L = box(leftFace);
	const R = box(rightFace);
	if (!L && !R) return -100;
	if (!L || !R) return -50;
	let score = 0;
	// Each on their own half.
	score += L.cx < 0.5 ? 20 : -40;
	score += R.cx > 0.5 ? 20 : -40;
	// Clearly two people, not one face answering both hints.
	const apart = R.cx - L.cx;
	score += apart >= 0.2 ? 20 : apart > 0.05 ? 5 : -60;
	// Face height near a fifth of the frame: large enough for Wan, not a close-up.
	const sizeScore = (h) => 20 - Math.min(20, Math.abs(h - 0.22) * 150);
	score += sizeScore(L.h) + sizeScore(R.h);
	// The same distance from the camera.
	const ratio = Math.max(L.h, R.h) / Math.max(0.001, Math.min(L.h, R.h));
	score += ratio <= 1.25 ? 10 : ratio <= 1.5 ? 4 : -10;
	// Heads in the upper half, level with each other.
	score += Math.abs(L.cy - R.cy) <= 0.08 ? 10 : 0;
	score += L.cy < 0.55 && R.cy < 0.55 ? 10 : -10;
	return Math.round(score * 10) / 10;
}

/**
 * A line rendered on another box: everything that line needs and nothing
 * the parent keeps. Chained two-shots cannot cross boxes, so a parallel
 * line starts from the plate.
 */
export function interviewLineJobArgs(parentArgs, line) {
	const args = { ...(parentArgs && typeof parentArgs === "object" ? parentArgs : {}) };
	delete args.beats;
	delete args.__instanceId;
	delete args.instanceId;
	delete args.__parallelBoxes;
	delete args.parallel;
	return {
		...args,
		__line: {
			index: Number(line.index) || 0,
			beat: line.beat,
			shot: line.shot === "close" ? "close" : "two",
			plateUrl: String(line.plateUrl || ""),
			leftUrl: String(line.leftUrl || ""),
			rightUrl: String(line.rightUrl || ""),
			// The empty place, for a place cutaway in a long answer.
			backgroundUrl: String(line.backgroundUrl || ""),
			frame: line.frame,
			output: line.output,
		},
		__parentJobId: String(line.parentJobId || ""),
		__comfyJob: true,
		__workerOnly: true,
	};
}

/**
 * The compose graph samples at one fixed seed, so three draws of the plate
 * with the same pictures are the same picture (job c0a98802, 2026-11-04,
 * three byte-identical candidates). Each candidate gets its own seed: the
 * first keeps the graph's own, so a one-candidate run draws what it always
 * drew, and the rest step away from it.
 */
export const INTERVIEW_PLATE_SEED_FIRST = 1;

/**
 * A plate candidate on another box: the stills by url, the seed to sample
 * at, and the parent. The parent composes candidate 1 itself while the
 * others draw elsewhere, the spawn path the lines use.
 */
export const INTERVIEW_PLATE_CHILD_WAIT_MS = 25 * 60_000;

export function interviewPlateJobArgs(parentArgs, plate) {
	const args = { ...(parentArgs && typeof parentArgs === "object" ? parentArgs : {}) };
	delete args.beats;
	delete args.__instanceId;
	delete args.instanceId;
	delete args.__parallelBoxes;
	delete args.parallel;
	delete args.plateCandidates;
	return {
		...args,
		__plate: {
			index: Number(plate.index) || 0,
			seed: Number(plate.seed) || 0,
			backgroundUrl: String(plate.backgroundUrl || ""),
			leftUrl: String(plate.leftUrl || ""),
			rightUrl: String(plate.rightUrl || ""),
			frame: plate.frame,
		},
		__parentJobId: String(plate.parentJobId || ""),
		__comfyJob: true,
		__workerOnly: true,
	};
}

/**
 * The locked still graphs sample at a fixed seed, so a draw is a function
 * of the graph and its inputs. The cache text names the workflow and its
 * file digest, every scalar input in key order, and a digest per picture
 * input in order; the caller hashes it. Bump the version when a draw must
 * change for the same inputs.
 */
export const STILL_CACHE_VERSION = 1;

export function stillCacheText({ workflow, digest, inputs, pictures }) {
	const scalars = {};
	for (const key of Object.keys(inputs || {}).sort()) {
		const value = inputs[key];
		if (value == null || typeof value === "object" || typeof value === "function") continue;
		if (key === "images" || /^image\d*$/.test(key)) continue;
		scalars[key] = value;
	}
	return JSON.stringify({
		v: STILL_CACHE_VERSION,
		workflow: String(workflow || ""),
		digest: String(digest || ""),
		scalars,
		pictures: (Array.isArray(pictures) ? pictures : []).map((p) => [String(p.key), String(p.digest)]),
	});
}

export function interviewPlateSeed(index) {
	const i = Math.max(0, Math.floor(Number(index) || 0));
	return INTERVIEW_PLATE_SEED_FIRST + i;
}

/**
 * A redo renders only the named lines (1-based, as the progress messages
 * count them) and keeps every other line's finished clips from the earlier
 * result. Nothing named means the whole interview. A kept line must have
 * its clips in priorLines, or the redo is refused rather than silently
 * drawing that line again.
 */
export function interviewRedoPlan({ lines, priorLines } = {}, count) {
	const total = Math.max(0, Math.floor(Number(count) || 0));
	const wanted = (Array.isArray(lines) ? lines : typeof lines === "string" ? lines.split(/[\s,]+/) : [])
		.map((n) => Math.floor(Number(n)))
		.filter((n) => Number.isFinite(n) && n >= 1 && n <= total);
	const render = [...new Set(wanted)].sort((a, b) => a - b).map((n) => n - 1);
	if (!render.length) return { render: Array.from({ length: total }, (_, i) => i), reuse: {} };
	const prior = {};
	for (const row of Array.isArray(priorLines) ? priorLines : []) {
		const index = Math.floor(Number(row?.index));
		const clips = Array.isArray(row?.clips) ? row.clips.filter((clip) => clip && typeof clip.url === "string" && clip.url) : [];
		if (Number.isFinite(index) && clips.length) prior[index] = clips;
	}
	const reuse = {};
	for (let i = 0; i < total; i++) {
		if (render.includes(i)) continue;
		if (!prior[i]) throw new Error(`Line ${i + 1} has no earlier clips to keep; name it in lines too, or render the whole interview.`);
		reuse[i] = prior[i];
	}
	return { render, reuse };
}

/** Where each clip starts in the joined piece, for markers on the timeline. */
export function interviewCuts(items, plan) {
	const cuts = [];
	for (let k = 0; k < items.length && k < plan.length; k++) {
		if (plan[k].drop) continue;
		const line = Number.isFinite(Number(items[k].line)) ? Math.floor(Number(items[k].line)) : -1;
		cuts.push({
			atSec: Math.round(Number(plan[k].startSec) * 1000) / 1000,
			line,
			kind: String(items[k].kind || "speech"),
			shot: String(items[k].shot || "two"),
		});
	}
	return cuts;
}

/**
 * The pieces an interview shows as they land, before the join: a chunk's
 * voice (kind "voice") and a line's finished clip (kind "clip"), each by
 * url. The worker keeps one list per job and sends it with every progress
 * report; the dialog plays the voices and the clips under their lines and
 * the final video at the end. One entry per kind, line and chunk: a piece
 * drawn again takes the place of the first.
 */
export function interviewPartKey(part) {
	if (part?.kind === "still") return `still:${part.part || ""}`;
	return `${part?.kind}:${Number(part?.line) || 0}:${Number(part?.chunk) || 0}`;
}

/** The stills in the order they are drawn: the two people, the place, the composed scene. */
export const INTERVIEW_STILL_PARTS = ["left", "right", "background", "plate"];

const PART_KIND_ORDER = { still: 0, voice: 1, clip: 2 };

/** Stills first in drawing order, then every line's voices, then every line's clips. */
export function interviewPartOrder(a, b) {
	const kindA = PART_KIND_ORDER[a?.kind] ?? 3;
	const kindB = PART_KIND_ORDER[b?.kind] ?? 3;
	if (kindA !== kindB) return kindA - kindB;
	if (a?.kind === "still") return INTERVIEW_STILL_PARTS.indexOf(a.part) - INTERVIEW_STILL_PARTS.indexOf(b.part);
	return (Number(a?.line) || 0) - (Number(b?.line) || 0) || (Number(a?.chunk) || 0) - (Number(b?.chunk) || 0);
}

export function interviewAddPart(parts, part) {
	if (!Array.isArray(parts) || !part?.url || !(part.kind in PART_KIND_ORDER)) return parts;
	if (part.kind === "still" && !INTERVIEW_STILL_PARTS.includes(part.part)) return parts;
	const key = interviewPartKey(part);
	const at = parts.findIndex((p) => interviewPartKey(p) === key);
	if (at >= 0) parts[at] = part;
	else parts.push(part);
	parts.sort(interviewPartOrder);
	return parts;
}

/** The pieces a finished result holds: its stills, its voices and each line's clips by url. */
export function interviewPartsFromResult(result) {
	const parts = [];
	const stills = result?.stills && typeof result.stills === "object" ? result.stills : {};
	for (const part of INTERVIEW_STILL_PARTS) {
		if (typeof stills[part] === "string" && stills[part]) interviewAddPart(parts, { kind: "still", part, url: stills[part] });
	}
	for (const voice of Array.isArray(result?.voices) ? result.voices : []) interviewAddPart(parts, voice);
	for (const line of Array.isArray(result?.lines) ? result.lines : []) {
		const clips = Array.isArray(line?.clips) ? line.clips : [];
		clips.forEach((clip, k) => {
			if (!clip?.url) return;
			interviewAddPart(parts, {
				kind: "clip",
				line: Number(line.index) || 0,
				chunk: k,
				...(clip.who ? { who: clip.who } : {}),
				clipKind: clip.kind,
				shot: clip.shot,
				text: clip.text || "",
				durationSec: clip.durationSec,
				url: clip.url,
			});
		});
	}
	return parts;
}
