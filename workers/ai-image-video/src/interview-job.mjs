/**
 * Street interview on a Comfy box. Same sequence as the Lightning GPU panel:
 * draw each person and the place, put both people in one frame, speak the
 * line, run one scene clip, then join the clips.
 */

import { spawnFfprobe } from "./ffprobe-run.mjs";
import { assertAllowedLocalRef } from "./box-guards.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bedPath, classifyBedFromImage, classifyBedFromPrompt } from "./ambient-bed.mjs";
import { runSceneJob } from "./comfy-jobs.mjs";
import { detectFaceRect } from "./face-box.mjs";
import { composeWorkflowName } from "./comfy-bundle-status.mjs";
import { workflowDigest } from "./comfy-runtime.mjs";
import { extendEditedStill } from "./frame-extend.mjs";
import {
	backgroundStillNegative,
	backgroundStillPrompt,
	characterStillNegative,
	characterStillPrompt,
	faceYaw,
	INTERVIEW_CHUNK_TAIL_SEC,
	INTERVIEW_CUTAWAY_SEC,
	INTERVIEW_JCUT_SEC,
	INTERVIEW_PLATE_CHILD_WAIT_MS,
	INTERVIEW_REACTION_SEC,
	INTERVIEW_REACTION_DRAW_SEC,
	INTERVIEW_SETTLE_SEC,
	INTERVIEW_FPS,
	interviewDrawSeconds,
	interviewSettleTrimArgs,
	interviewLastFrameArgs,
	interviewAddPart,
	interviewSinglePrompt,
	interviewSingleMatches,
	interviewReactionKeep,
	interviewRerollRecord,
	INTERVIEW_SPEECH_TAIL_SEC,
	INTERVIEW_UPSCALE,
	INTERVIEW_UPSCALE_MODEL,
	INTERVIEW_UPSCALE_PASS,
	interviewBeatSeconds,
	interviewCloseCrop,
	interviewCloseCropAtFace,
	interviewCueWindow,
	interviewCutaway,
	interviewCutawayFilter,
	interviewFaceTurned,
	interviewJoinFilter,
	interviewJoinPlan,
	interviewLineJobArgs,
	interviewListenerLooksAway,
	interviewListenerScore,
	interviewMergeShortCues,
	interviewMotion,
	interviewOpeningFilter,
	interviewOptions,
	interviewPlaceFallbackPrompt,
	interviewPlacePrompt,
	interviewPlateJobArgs,
	interviewPlateScore,
	interviewPlateSeed,
	interviewRedoPlan,
	interviewRerollSeed,
	interviewCuts,
	interviewPushAmount,
	interviewPushFilter,
	interviewReactionMotion,
	interviewListenerStillPrompt,
	interviewShotPlan,
	interviewSrt,
	interviewTwoShotStart,
	interviewVoiceFilter,
	interviewYawSampleTimes,
	parseInterviewBeats,
	splitInterviewLine,
	stillCacheText,
} from "./interview.mjs";
import { upscaleBinariesPresent } from "./upscale-binaries.mjs";
import { upscaleStillBytes, upscaleVideoFile } from "./upscale-job.mjs";
import { h264Args, withNvencFit, withNvencFitGraph } from "./h264-encode.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLATE = { width: 832, height: 480 };
/**
 * The plate is composed larger than the clip and Wan scales it down. At the
 * clip size the compose drew two faces into a 480-tall frame (Qwen 2.1
 * renders at the plate's own pixel count, ~0.4 MP), which is where the
 * painterly look of job 1095c13a came from. 1.5x is ~0.9 MP: twice the
 * face detail for about twice the compose time, once per background.
 */
const PLATE_COMPOSE_SCALE = 1.5;

function even(n, fallback) {
	const v = Math.round(Number(n));
	const base = Number.isFinite(v) && v >= 64 ? v : fallback;
	return base - (base % 2);
}

function httpUrl(value) {
	if (typeof value !== "string") return "";
	const text = value.trim();
	return /^https?:\/\//i.test(text) ? text : "";
}

function alignBeats(raw) {
	const parsed = parseInterviewBeats(raw);
	const list = Array.isArray(raw) ? raw : [];
	let cursor = 0;
	return parsed.map((beat) => {
		while (cursor < list.length && !String(list[cursor]?.text || "").trim()) cursor += 1;
		const source = list[cursor] || {};
		cursor += 1;
		const translation = String(source.translation || "").trim();
		return {
			...beat,
			speak: translation || beat.text,
			backgroundUrl: httpUrl(source.backgroundUrl),
		};
	});
}

function sideFrom(args, prefix) {
	return {
		prompt: String(args[`${prefix}Prompt`] || "").trim(),
		engine: args[`${prefix}Engine`] === "chatterbox" ? "chatterbox" : "kokoro",
		voice: String(args[`${prefix}Voice`] || "af_heart").trim() || "af_heart",
		imageUrl: httpUrl(args[`${prefix}ImageUrl`]),
		refAudioUrl: httpUrl(args[`${prefix}RefAudioUrl`]),
	};
}

function runFfmpeg(args, timeoutMs) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error("ffmpeg timed out"));
		}, timeoutMs);
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error(stderr.trim().slice(-400) || `ffmpeg exited ${code}`));
		});
	});
}

async function lastFrame(videoPath, dest) {
	await runFfmpeg(interviewLastFrameArgs(videoPath, dest), 60_000);
	let buf = await readFile(dest).catch(() => null);
	if (!buf || buf.byteLength < 32) {
		// Nothing decoded in the tail: read the clip through from its start.
		await runFfmpeg(interviewLastFrameArgs(videoPath, dest, 0), 120_000);
		buf = await readFile(dest).catch(() => null);
	}
	if (!buf || buf.byteLength < 32) throw new Error("Could not read the last frame.");
	return dest;
}

/** One frame at a time in the clip, as a PNG. */
async function frameAt(videoPath, sec, dest) {
	await runFfmpeg(["-y", "-ss", String(Math.max(0, Number(sec) || 0)), "-i", videoPath, "-frames:v", "1", dest], 60_000);
	return dest;
}

/**
 * How far the speaker's face is turned on a single, read on the chunk's
 * middle and last frames (the first frame is the start still). The
 * detector takes the largest face; the single holds one person.
 */
async function chunkYaws(raw, dir, tag) {
	const sec = await probeDurationSec(raw);
	const yaws = [];
	const times = interviewYawSampleTimes(sec);
	for (let n = 0; n < times.length; n++) {
		try {
			const still = await frameAt(raw, times[n], join(dir, `${tag}-yaw-${n}.png`));
			const face = await detectFaceRect(await readFile(still), { image: true });
			const yaw = faceYaw(face?.kps);
			if (yaw != null) yaws.push(yaw);
		} catch (err) {
			console.warn("[interview] yaw sample skipped:", err?.message ?? err);
		}
	}
	return yaws;
}

function meanAbs(values) {
	if (!values.length) return null;
	return Math.round((values.reduce((sum, v) => sum + Math.abs(v), 0) / values.length) * 100) / 100;
}

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function ffprobeValue(path, entries, stream = "v:0") {
	return new Promise((resolve, reject) => {
		const child = spawnFfprobe([
			"-v",
			"error",
			...(stream ? ["-select_streams", stream] : []),
			"-show_entries",
			entries,
			"-of",
			"csv=p=0",
			path,
		]);
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			err += d;
		});
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve(out.trim());
			else reject(new Error(err.trim().slice(-300) || `ffprobe exited ${code}`));
		});
	});
}

async function imageSize(path) {
	const [w, h] = (await ffprobeValue(path, "stream=width,height")).split(",").map(Number);
	return { width: w, height: h };
}

async function probeDurationSec(path) {
	const v = Number(await ffprobeValue(path, "format=duration", ""));
	return Number.isFinite(v) ? v : 0;
}

/**
 * The single: a window on one person's side of the plate, scaled to the
 * clip. Centred on that person's detected face when the detector finds it,
 * else on the fixed side.
 */
async function cropPlate(platePath, who, frame, dest) {
	const size = await imageSize(platePath);
	let crop = null;
	try {
		// Both faces: the speaker's for the window, the other's for how far
		// the window may reach toward them (look room without their face).
		const faces = await platefaces(platePath);
		const face = who === "right" ? faces.right : faces.left;
		const other = who === "right" ? faces.left : faces.right;
		if (face) crop = interviewCloseCropAtFace(size.width, size.height, face, frame, who, other);
	} catch (err) {
		console.warn("[interview] face crop skipped:", err?.message ?? err);
	}
	if (!crop) crop = interviewCloseCrop(size.width, size.height, who, frame);
	if (!crop) return null;
	await runFfmpeg(
		[
			"-y",
			"-i",
			platePath,
			"-vf",
			`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=${frame.width}:${frame.height}:flags=lanczos`,
			dest,
		],
		60_000,
	);
	return dest;
}

async function hasAudio(path) {
	return (await ffprobeValue(path, "stream=codec_type", "a")).includes("audio");
}

/**
 * Every clip reaches the same size, picture and sound, before the join:
 * Real-ESRGAN's photo model at 4x when the box has it (the 2x video model
 * smooths skin), scaled down to the output size with a slow push-in; a
 * Lanczos resize otherwise. Audio is re-laid as 48 kHz stereo AAC, and a
 * clip without any (a reaction cut) gets silence, so the concat sees one
 * layout. The clip records whether it was sharpened, so a fallback on one
 * box shows instead of being guessed at.
 */
async function finishClip(clip, dest, { target, shot, durationSec, freeComfy, dir, tag }) {
	let picture = clip;
	let sharpened = false;
	if (upscaleBinariesPresent()) {
		try {
			if (typeof freeComfy === "function") await freeComfy();
			const up = join(dir, `${tag}-x${INTERVIEW_UPSCALE_PASS}.mp4`);
			await upscaleVideoFile(clip, up, { scale: INTERVIEW_UPSCALE_PASS, model: INTERVIEW_UPSCALE_MODEL });
			picture = up;
			sharpened = true;
		} catch (err) {
			console.warn("[interview] upscale skipped:", err?.message ?? err);
		}
	}
	const sound = await hasAudio(picture);
	const dur = Number(durationSec) || (await probeDurationSec(picture)) || 1;
	await runFfmpeg(
		[
			"-y",
			"-i",
			picture,
			...(sound ? [] : ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]),
			"-vf",
			withNvencFit(interviewPushFilter(dur, interviewPushAmount(shot), target.width, target.height, INTERVIEW_FPS)),
			"-map",
			"0:v:0",
			"-map",
			sound ? "0:a:0" : "1:a:0",
			...h264Args({ crf: 16 }),
			"-pix_fmt",
			"yuv420p",
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-ar",
			"48000",
			"-ac",
			"2",
			"-shortest",
			dest,
		],
		600_000,
	);
	return { path: dest, sharpened };
}

/** Level and room tone on a spoken line, in place; the viseme file beside it stays valid. */
async function conditionSpeech(wav) {
	const tmp = `${wav}.cond.wav`;
	await runFfmpeg(["-y", "-i", wav, "-af", interviewVoiceFilter(), "-c:a", "pcm_s16le", tmp], 60_000);
	await writeFile(wav, await readFile(tmp));
	await rm(tmp, { force: true }).catch(() => {});
	return wav;
}

/** One ambient loop under the whole interview, faded in and out once. */
async function mixBedIntoVideo(video, bed, dest, gain = 0.14) {
	const dur = Math.max(1, await probeDurationSec(video));
	await runFfmpeg(
		[
			"-y",
			"-i",
			video,
			"-stream_loop",
			"-1",
			"-i",
			bed,
			"-filter_complex",
			`[1:a]volume=${gain},afade=t=in:st=0:d=0.4,afade=t=out:st=${Math.max(0.3, dur - 0.6)}:d=0.5[bed];[0:a][bed]amix=inputs=2:duration=first:dropout_transition=0,alimiter=limit=0.95[a]`,
			"-map",
			"0:v:0",
			"-map",
			"[a]",
			"-c:v",
			"copy",
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-t",
			String(dur),
			dest,
		],
		300_000,
	);
	return dest;
}

/** The bed comes from the place description, then the plate, then the street. */
function interviewBed(placePrompt, platePath) {
	const id = classifyBedFromPrompt(placePrompt) || classifyBedFromImage(platePath) || "street";
	return { id, path: id === "none" ? null : bedPath(id) };
}

/**
 * The join. Video is a straight concat pinned to one rate; audio follows
 * the J-cut plan, so an answer on a single is heard a few frames before
 * the cut to the speaker.
 */
async function joinClips(items, plan, dest, fps = INTERVIEW_FPS) {
	if (items.length === 1) {
		await writeFile(dest, await readFile(items[0].path));
		return dest;
	}
	await runFfmpeg(
		[
			"-y",
			...items.flatMap((item) => ["-i", item.path]),
			"-filter_complex",
			withNvencFitGraph(interviewJoinFilter(plan, fps), "v"),
			"-map",
			"[vnv]",
			"-map",
			"[a]",
			...h264Args({ crf: 18 }),
			"-pix_fmt",
			"yuv420p",
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-movflags",
			"+faststart",
			dest,
		],
		300_000,
	);
	return dest;
}

/**
 * The establishing shot: the empty place, sharpened like the lines, drifts
 * slowly for a second or two with silence under it (the bed is mixed over
 * the whole join later).
 */
/**
 * The empty place sharpened once per job (x4 photo model when present),
 * for the opener and the place cutaways. tools.backgroundUp caches it;
 * a background change on a later line clears it.
 */
async function sharpenedPlace(tools) {
	const { dir, backgroundPath } = tools;
	if (!backgroundPath) return null;
	if (tools.backgroundUp && tools.backgroundUpFor === backgroundPath) return tools.backgroundUp;
	tools.backgroundUp = backgroundPath;
	tools.backgroundUpFor = backgroundPath;
	if (upscaleBinariesPresent()) {
		try {
			if (typeof tools.freeComfy === "function") await tools.freeComfy();
			const up = await upscaleStillBytes(await readFile(backgroundPath), { scale: INTERVIEW_UPSCALE_PASS });
			if (!up.skipped && up.bytes?.byteLength) {
				tools.backgroundUp = join(dir, `place-x4-${tools.placeUps = (tools.placeUps || 0) + 1}.png`);
				await writeFile(tools.backgroundUp, up.bytes);
			}
		} catch (err) {
			console.warn("[interview] place upscale skipped:", err?.message ?? err);
		}
	}
	return tools.backgroundUp;
}

/**
 * The plate sharpened once per job (x4 photo model when present), for the
 * opener. tools.plateUp caches it; a plate change on a later line clears it.
 */
async function sharpenedPlate(tools) {
	const { dir, plate } = tools;
	if (!plate) return null;
	if (tools.plateUp && tools.plateUpFor === plate) return tools.plateUp;
	tools.plateUp = plate;
	tools.plateUpFor = plate;
	if (upscaleBinariesPresent()) {
		try {
			if (typeof tools.freeComfy === "function") await tools.freeComfy();
			const up = await upscaleStillBytes(await readFile(plate), { scale: INTERVIEW_UPSCALE_PASS });
			if (!up.skipped && up.bytes?.byteLength) {
				tools.plateUp = join(dir, `plate-x4-${tools.plateUps = (tools.plateUps || 0) + 1}.png`);
				await writeFile(tools.plateUp, up.bytes);
			}
		} catch (err) {
			console.warn("[interview] plate upscale skipped:", err?.message ?? err);
		}
	}
	return tools.plateUp;
}

/** A still as a silent clip through a drift filter (the opener, a place cutaway), at the join's rate. */
async function stillDrift(still, dest, durationSec, filter, fps = INTERVIEW_FPS) {
	await runFfmpeg(
		[
			"-y",
			"-loop",
			"1",
			"-framerate",
			String(fps),
			"-t",
			String(durationSec),
			"-i",
			still,
			"-f",
			"lavfi",
			"-t",
			String(durationSec),
			"-i",
			"anullsrc=r=48000:cl=stereo",
			"-vf",
			withNvencFit(filter),
			"-map",
			"0:v:0",
			"-map",
			"1:a:0",
			...h264Args({ crf: 16 }),
			"-pix_fmt",
			"yuv420p",
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-ar",
			"48000",
			"-ac",
			"2",
			"-shortest",
			dest,
		],
		300_000,
	);
	return dest;
}

/** The opener: the plate with both people, pulling out to the frame the first line starts from. */
async function openingClip(tools, target, durationSec) {
	const still = (await sharpenedPlate(tools)) || tools.plate;
	const fps = INTERVIEW_FPS;
	return stillDrift(still, join(tools.dir, "opening-out.mp4"), durationSec, interviewOpeningFilter(durationSec, target.width, target.height, fps), fps);
}

/**
 * A beat on the empty place in the middle of a long answer: the opener's
 * still drifting the other way. ffmpeg only, so a line on another box
 * draws it from the shared background too. Null without a background.
 */
async function placeCutaway(tools, i, c) {
	const still = await sharpenedPlace(tools);
	if (!still) return null;
	const { dir, output } = tools;
	const dest = await stillDrift(
		still,
		join(dir, `line-${i}-${c}-place-out.mp4`),
		INTERVIEW_CUTAWAY_SEC,
		interviewCutawayFilter(INTERVIEW_CUTAWAY_SEC, output.width, output.height, INTERVIEW_FPS),
		INTERVIEW_FPS,
	);
	return {
		path: dest,
		line: i,
		kind: "place",
		shot: "wide",
		durationSec: (await probeDurationSec(dest)) || INTERVIEW_CUTAWAY_SEC,
		text: "",
		onsetSec: 0,
		endSec: 0,
		jcut: false,
		sharpened: still !== tools.backgroundPath,
	};
}

/** The viseme events the synthesis wrote beside a wav, for the caption window. */
async function visemeEvents(wav) {
	try {
		const doc = JSON.parse(await readFile(`${wav}.visemes.json`, "utf8"));
		return Array.isArray(doc?.events) ? doc.events : [];
	} catch {
		return [];
	}
}

function synthSpeech({ text, voiceId, refAudioPath, outPath }) {
	return new Promise((resolve, reject) => {
		const args = [join(ROOT, "scripts", "tts-synth.py"), "--text", text, "--out", outPath];
		if (refAudioPath) args.push("--ref-audio", refAudioPath);
		else args.push("--voice", voiceId || "af_heart");
		const child = spawn("python3", args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, CHATTERBOX_DEVICE: "cpu" },
		});
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		const timeoutMs = refAudioPath ? 10 * 60_000 : 120_000;
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error("Voice synthesis timed out"));
		}, timeoutMs);
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(outPath);
			else reject(new Error(stderr.trim().slice(-400) || `Voice synthesis exited ${code}`));
		});
	});
}

function reporter(reportProgress, parts = null) {
	let last = { progress: 0, message: "" };
	const report = (progress, message) => {
		last = { progress, message };
		if (typeof reportProgress === "function") {
			reportProgress({
				progress,
				message,
				phase: "interview",
				source: "worker",
				stage: "creating",
				// The voices and clips that have landed, so the dialog shows them before the join.
				...(parts?.length ? { parts: parts.slice() } : {}),
			});
		}
	};
	// A voice or a clip that landed: the same progress line again, with the piece on it.
	report.part = (part) => {
		if (!parts) return;
		interviewAddPart(parts, part);
		report(last.progress, last.message);
	};
	return report;
}

/** A line's finished clips by url, for the dialog, before the join. */
function announceClips(report, i, clips, who) {
	if (typeof report?.part !== "function" || !Array.isArray(clips)) return;
	clips.forEach((clip, k) => {
		if (!clip?.url) return;
		report.part({ kind: "clip", line: i, chunk: k, who, clipKind: clip.kind, shot: clip.shot, text: clip.text || "", durationSec: clip.durationSec, url: clip.url });
	});
}

/** A line's voices as another box recorded them, for the dialog. */
function announceVoices(report, voices) {
	if (typeof report?.part !== "function" || !Array.isArray(voices)) return;
	for (const voice of voices) report.part(voice);
}

function sidesFrom(args) {
	return { left: sideFrom(args, "left"), right: sideFrom(args, "right") };
}

function frameFrom(args) {
	return {
		width: even(args.width, PLATE.width),
		height: even(args.height, PLATE.height),
	};
}

/** The pieces one line needs: the scene runner, the voice, the post pass. */
function lineTools({ job, deps, dir, frame, output, left, right, leftPath, rightPath, plate, backgroundPath, report, runStill }) {
	const { runLockedWorkflow, fetchBytes, writeComfyInput, freeComfy, reportProgress } = deps;
	const readRef = async (ref) => {
		if (typeof ref === "string" && ref.startsWith("/")) {
			// Paths this job wrote (its openreel-interview-* folder); never one a job names elsewhere.
			return new Uint8Array(await readFile(assertAllowedLocalRef(ref)));
		}
		return fetchBytes(ref);
	};
	const scene = (jobId, sceneArgs) =>
		runSceneJob(
			{ jobId, tool: "editor_animate_scene", args: sceneArgs },
			{ runLockedWorkflow, fetchBytes: readRef, writeComfyInput, freeComfy, reportProgress },
		);
	const sceneBase = {
		width: frame.width,
		height: frame.height,
		aspectRatio: job.args?.aspectRatio,
		framing: "full",
		// One bed goes under the whole interview after the join.
		bed: "none",
	};
	return { job, deps, dir, frame, output, left, right, leftPath, rightPath, plate, backgroundPath: backgroundPath || null, report, scene, sceneBase, freeComfy, fetchBytes, runStill: typeof runStill === "function" ? runStill : null };
}

/**
 * The listener's crop with the head turned toward the speaker, through the
 * image editor (and the still cache, so a plate pays once). The edited
 * picture comes back at the editor's rounding, scaled to the clip frame;
 * its yaw is read so the clip records what the animation started from.
 */
async function turnedListener(tools, listen, who, i) {
	const { runStill, frame, dir } = tools;
	if (typeof runStill !== "function") return null;
	const made = await runStill({
		image1: listen,
		prompt: interviewListenerStillPrompt(who),
		width: frame.width,
		height: frame.height,
	});
	if (!made?.bytes?.byteLength) return null;
	const rawPath = join(dir, `react-${i}-turned-raw.png`);
	await writeFile(rawPath, made.bytes);
	const dest = join(dir, `react-${i}-turned.png`);
	await runFfmpeg(["-y", "-i", rawPath, "-vf", `scale=${frame.width}:${frame.height}:force_original_aspect_ratio=increase,crop=${frame.width}:${frame.height}`, dest], 60_000);
	let yaw = null;
	try {
		const face = await detectFaceRect(await readFile(dest), { image: true });
		const read = faceYaw(face?.kps);
		if (read != null) yaw = Math.round(read * 100) / 100;
	} catch (err) {
		console.warn("[interview] turned listener yaw skipped:", err?.message ?? err);
	}
	return { path: dest, yaw, cached: Boolean(made.cached) };
}

/**
 * One spoken line: its chunks, each continuing from the last frame of the
 * one before, a cut to the listener on a long answer, and the post pass on
 * every clip. Returns the finished clips in order with what the captions
 * and the join need, and the Wan output of the last chunk for chaining.
 */
async function renderLine(tools, { i, total, beat, who, shot, start, singleStill = null }) {
	const { job, deps, dir, output, left, right, leftPath, rightPath, plate, report, scene, sceneBase, freeComfy, fetchBytes, frame } = tools;
	const other = who === "right" ? "left" : "right";
	const speaker = who === "right" ? right : left;
	const refAudio = speaker.engine === "chatterbox" ? speaker.refAudioUrl : "";
	if (speaker.engine === "chatterbox" && !refAudio) {
		throw new Error(
			`${who === "right" ? "Right" : "Left"} uses Chatterbox, so upload a short recording of that voice.`,
		);
	}
	let refPath = "";
	if (refAudio) {
		refPath = join(dir, `${who}-ref.wav`);
		await writeFile(refPath, Buffer.from(await fetchBytes(refAudio)));
	}
	// A long answer is several clips, each continuing from the last frame
	// of the one before, so the picture never runs out before the voice. A
	// single on a long answer cuts to the listener once.
	const chunks = splitInterviewLine(beat.speak);
	if (!chunks.length) chunks.push(beat.speak);
	const clips = [];
	let chunkStart = start;
	let raw = null;
	for (let c = 0; c < chunks.length; c++) {
		const tag = `line-${i}${chunks.length > 1 ? `-${c}` : ""}`;
		// The desktop app speaks with its own Kokoro (no eSpeak); a box runs tts-synth.py.
		const wav = await (typeof deps?.synthSpeech === "function" ? deps.synthSpeech : synthSpeech)({
			text: chunks[c],
			voiceId: speaker.voice,
			refAudioPath: refPath,
			outPath: join(dir, `${tag}.wav`),
		});
		try {
			await conditionSpeech(wav);
		} catch (err) {
			console.warn("[interview] voice conditioning skipped:", err?.message ?? err);
		}
		// The voice goes up as soon as it is spoken, so the dialog plays it while the picture draws.
		if (typeof deps?.uploadPart === "function" && typeof report?.part === "function") {
			try {
				const voiceUrl = await deps.uploadPart(`${tag}-voice`, await readFile(wav), "audio/wav", "wav");
				if (voiceUrl) report.part({ kind: "voice", line: i, chunk: c, who, text: chunks[c], url: voiceUrl });
			} catch (err) {
				console.warn(`[interview] ${tag} voice upload skipped:`, err?.message ?? err);
			}
		}
		const last = c === chunks.length - 1;
		// One chunk at a seed: the graph's own on the first draw, a seed of
		// the chunk's own on the re-roll.
		const draw = async (seed) => {
			if (typeof freeComfy === "function") await freeComfy();
			const produced = await scene(`${job.jobId}-${tag}${seed ? `-r${seed}` : ""}`, {
				...sceneBase,
				...(seed ? { seed } : {}),
				image: chunkStart,
				script: chunks[c],
				motionPrompt: interviewMotion(who, c === 0 ? beat.motion : "keeps speaking", shot),
				// The words start after the settle lead, which is cut off below.
				durationSec: interviewDrawSeconds(chunks[c]),
				speechStartSec: INTERVIEW_SETTLE_SEC,
				speechTailSec: last ? INTERVIEW_SPEECH_TAIL_SEC : INTERVIEW_CHUNK_TAIL_SEC,
				cast: [
					{
						name: who === "right" ? "Right" : "Left",
						lines: [chunks[c]],
						voiceId: speaker.voice,
						hint: who,
						referenceImage: who === "right" ? rightPath : leftPath,
						speechUrl: wav,
						referenceAudioUrl: refAudio,
					},
				],
			});
			if (!produced?.bytes?.byteLength) {
				throw new Error(`Line ${i + 1} finished without a video.`);
			}
			const drawn = join(dir, `${tag}${seed ? "-reroll" : ""}-drawn.mp4`);
			await writeFile(drawn, Buffer.from(produced.bytes));
			// The settle lead (the held mic finding its shape) comes off the
			// front of picture and sound together.
			const path = join(dir, `${tag}${seed ? "-reroll" : ""}.mp4`);
			await runFfmpeg(interviewSettleTrimArgs(drawn, path), 120_000);
			return path;
		};
		raw = await draw(0);
		// Face-direction check on a single: a face turned past the limit
		// (job 0d07e057's portrait single came out in profile) is drawn once
		// more at a new seed and the straighter take is kept.
		let yaw = null;
		let rerolled = false;
		let reroll = null;
		if (shot === "close") {
			const yaws = await chunkYaws(raw, dir, tag);
			yaw = meanAbs(yaws);
			if (interviewFaceTurned(yaws)) {
				report(Math.round(10 + ((i + 0.5) / total) * 80), `Line ${i + 1}: the face turned away, drawing the chunk again`);
				try {
					const again = await draw(interviewRerollSeed(i, c));
					const againYaw = meanAbs(await chunkYaws(again, dir, `${tag}-r`));
					console.log(`[interview] ${tag} yaw ${yaw} -> ${againYaw} at seed ${interviewRerollSeed(i, c)}`);
					reroll = interviewRerollRecord({ firstYaw: yaw, yaw: againYaw });
					if (againYaw == null || againYaw <= yaw) {
						raw = again;
						yaw = againYaw ?? yaw;
						rerolled = true;
						reroll.kept = true;
					}
				} catch (err) {
					console.warn("[interview] re-roll skipped:", err?.message ?? err);
					reroll = interviewRerollRecord({ firstYaw: yaw, error: err?.message ?? err });
				}
			}
		}
		report(Math.round(10 + ((i + 0.9) / total) * 80), `Sharpening line ${i + 1}`);
		const rawSec = await probeDurationSec(raw);
		const { path: finished, sharpened } = await finishClip(raw, join(dir, `${tag}-out.mp4`), {
			target: output,
			shot,
			durationSec: rawSec,
			freeComfy,
			dir,
			tag,
		});
		const window = interviewCueWindow(await visemeEvents(wav), rawSec, last ? INTERVIEW_SPEECH_TAIL_SEC : INTERVIEW_CHUNK_TAIL_SEC);
		clips.push({
			path: finished,
			line: i,
			kind: "speech",
			shot,
			durationSec: (await probeDurationSec(finished)) || rawSec,
			text: chunks[c],
			onsetSec: window.onsetSec,
			endSec: window.endSec,
			// The answer's sound leads the cut to the speaker's single.
			jcut: c === 0 && shot === "close",
			sharpened,
			...(yaw != null ? { yaw } : {}),
			...(rerolled ? { rerolled } : {}),
			...(reroll ? { reroll } : {}),
			...(c === 0 && singleStill ? { singleStill } : {}),
		});
		const cutaway = interviewCutaway({ line: i, chunk: c, chunks: chunks.length, shot });
		if (cutaway === "place") {
			try {
				const clip = await placeCutaway(tools, i, c);
				if (clip) clips.push(clip);
			} catch (err) {
				console.warn("[interview] place cutaway skipped:", err?.message ?? err);
			}
		} else if (cutaway === "reaction") {
			try {
				const listen = await cropPlate(plate, other, frame, join(dir, `react-${i}.png`));
				if (listen) {
					// The still is turned toward the speaker before it is animated;
					// the plain crop stands in when the edit fails.
					let turned = null;
					try {
						report(Math.round(10 + ((i + 0.55) / total) * 80), `Line ${i + 1}: turning the listener toward the speaker`);
						turned = await turnedListener(tools, listen, other, i);
						if (turned) console.log(`[interview] line-${i} listener still turned, yaw ${turned.yaw}${turned.cached ? " (cached)" : ""}`);
					} catch (err) {
						console.warn("[interview] listener turn skipped:", err?.message ?? err);
					}
					const listenerStill = turned ? { turned: true, ...(turned.yaw != null ? { yaw: turned.yaw } : {}) } : { turned: false };
					// The listener's take at a seed; the eye-line check may ask for one more.
					const drawReaction = async (seed) => {
						if (typeof freeComfy === "function") await freeComfy();
						const reaction = await scene(`${job.jobId}-line-${i}-react${seed ? `-r${seed}` : ""}`, {
							...sceneBase,
							...(seed ? { seed } : {}),
							image: turned?.path || listen,
							script: "",
							motionPrompt: interviewReactionMotion(other),
							durationSec: INTERVIEW_REACTION_DRAW_SEC,
							cast: [],
						});
						if (!reaction?.bytes?.byteLength) return null;
						// The draw is longer than the cut so the head has time to
						// turn; the cut keeps its tail.
						const full = join(dir, `line-${i}-react${seed ? "-reroll" : ""}-full.mp4`);
						await writeFile(full, Buffer.from(reaction.bytes));
						const keep = interviewReactionKeep(await probeDurationSec(full));
						const path = join(dir, `line-${i}-react${seed ? "-reroll" : ""}.mp4`);
						await runFfmpeg(["-y", "-ss", String(keep.startSec), "-i", full, "-t", String(keep.durationSec), "-an", "-vf", withNvencFit(""), ...h264Args({ crf: 14 }), "-pix_fmt", "yuv420p", path], 120_000);
						return path;
					};
					const meanYaw = (yaws) => (yaws.length ? Math.round((yaws.reduce((sum, y) => sum + y, 0) / yaws.length) * 100) / 100 : null);
					let rawReact = await drawReaction(0);
					let listenerYaw = null;
					let reactRerolled = false;
					let reactReroll = null;
					if (rawReact) {
						const yaws = await chunkYaws(rawReact, dir, `line-${i}-react`);
						listenerYaw = meanYaw(yaws);
						if (interviewListenerLooksAway(yaws, other)) {
							report(Math.round(10 + ((i + 0.6) / total) * 80), `Line ${i + 1}: the listener looked at the camera, drawing the cut again`);
							const before = interviewListenerScore(yaws, other);
							try {
								const again = await drawReaction(interviewRerollSeed(i, 50 + c));
								const againYaws = again ? await chunkYaws(again, dir, `line-${i}-react-r`) : [];
								const after = interviewListenerScore(againYaws, other);
								console.log(`[interview] line-${i} listener score ${before} -> ${after}`);
								reactReroll = interviewRerollRecord({ firstYaw: listenerYaw, firstScore: before, yaw: meanYaw(againYaws), score: after, error: again ? null : "no video" });
								if (again && (after == null || before == null || after <= before)) {
									rawReact = again;
									listenerYaw = meanYaw(againYaws) ?? listenerYaw;
									reactRerolled = true;
									reactReroll.kept = true;
								}
							} catch (err) {
								console.warn("[interview] reaction re-roll skipped:", err?.message ?? err);
								reactReroll = interviewRerollRecord({ firstYaw: listenerYaw, firstScore: before, error: err?.message ?? err });
							}
						}
					}
					if (rawReact) {
						const { path: finishedReact, sharpened: reactSharpened } = await finishClip(rawReact, join(dir, `line-${i}-react-out.mp4`), {
							target: output,
							shot: "close",
							durationSec: await probeDurationSec(rawReact),
							freeComfy,
							dir,
							tag: `line-${i}-react`,
						});
						clips.push({
							path: finishedReact,
							line: i,
							kind: "reaction",
							shot: "close",
							durationSec: (await probeDurationSec(finishedReact)) || INTERVIEW_REACTION_SEC,
							text: "",
							onsetSec: 0,
							endSec: 0,
							jcut: false,
							sharpened: reactSharpened,
							...(listenerYaw != null ? { yaw: listenerYaw } : {}),
							...(reactRerolled ? { rerolled: true } : {}),
							...(reactReroll ? { reroll: reactReroll } : {}),
							listenerStill,
						});
					}
				}
			} catch (err) {
				console.warn("[interview] reaction cut skipped:", err?.message ?? err);
			}
		}
		// The next chunk continues from this one's last frame, unless a
		// cutaway sits between them: the cut hides the join, and a fresh
		// start from the still keeps Wan's drift (softer, flatter with each
		// chained chunk) from compounding.
		if (!last) chunkStart = cutaway ? start : await lastFrame(raw, join(dir, `${tag}-last.png`));
	}
	return { clips, raw };
}

/**
 * The single drawn again at the editor's native size (interviewSinglePrompt)
 * through the still runner and its cache, so a plate pays once per speaker.
 * The crop's face must still be where it was (interviewSingleMatches), or
 * the crop stands in. Returns the still to animate and what the clip records.
 */
async function detailedSingle(tools, crop, who, i) {
	const { runStill, frame, dir } = tools;
	if (typeof runStill !== "function") return { path: crop, singleStill: { edited: false } };
	try {
		const made = await runStill({ image1: crop, prompt: interviewSinglePrompt(who), width: frame.width, height: frame.height });
		if (!made?.bytes?.byteLength) return { path: crop, singleStill: { edited: false, error: "no picture" } };
		const rawPath = join(dir, `close-${i}-detail-raw.png`);
		await writeFile(rawPath, made.bytes);
		const dest = join(dir, `close-${i}-detail.png`);
		await runFfmpeg(["-y", "-i", rawPath, "-vf", `scale=${frame.width}:${frame.height}:force_original_aspect_ratio=increase,crop=${frame.width}:${frame.height}`, dest], 60_000);
		const before = await detectFaceRect(await readFile(crop), { image: true }).catch(() => null);
		const after = await detectFaceRect(await readFile(dest), { image: true }).catch(() => null);
		if (!interviewSingleMatches(before, after, frame)) {
			console.warn(`[interview] close-${i}: the detailed single moved the face; keeping the crop`);
			return { path: crop, singleStill: { edited: false, moved: true, cached: Boolean(made.cached) } };
		}
		console.log(`[interview] close-${i} drawn in detail${made.cached ? " (cached)" : ""}`);
		return { path: dest, singleStill: { edited: true, cached: Boolean(made.cached) } };
	} catch (err) {
		console.warn("[interview] detailed single skipped:", err?.message ?? err);
		return { path: crop, singleStill: { edited: false, error: String(err?.message ?? err).slice(0, 200) } };
	}
}

/**
 * The window the line starts on: the single on the speaker, drawn in
 * detail, or the plate. The record says what the single started from.
 */
async function lineStart(tools, { i, who, shot, plate }) {
	if (shot === "close") {
		const crop = await cropPlate(plate, who, tools.frame, join(tools.dir, `close-${i}.png`));
		if (!crop) return { path: plate, singleStill: null };
		return detailedSingle(tools, crop, who, i);
	}
	return { path: plate, singleStill: null };
}

async function fetchTo(fetchBytes, url, dest) {
	await writeFile(dest, Buffer.from(await fetchBytes(url)));
	return dest;
}

/**
 * A finished line's clips under this job's upload link, so the result can
 * name them (result.lines) and a redo of another line keeps these as they
 * are. A refused upload leaves that clip without a url; a redo then
 * refuses to keep that line rather than guess.
 */
async function publishLine(deps, i, clips) {
	if (typeof deps.uploadPart !== "function") return clips;
	const out = [];
	for (let k = 0; k < clips.length; k++) {
		const clip = clips[k];
		if (clip.url) {
			out.push(clip);
			continue;
		}
		let url = null;
		try {
			url = await deps.uploadPart(`line-${i}-${k}`, await readFile(clip.path), "video/mp4", "mp4");
		} catch (err) {
			console.warn(`[interview] line ${i + 1} clip ${k} upload failed:`, err?.message ?? err);
		}
		out.push(url ? { ...clip, url } : clip);
	}
	return out;
}

/** The earlier result's clips for a line a redo keeps, back on disk for the join. */
async function priorClips(fetchBytes, dir, i, clips) {
	const local = [];
	for (let k = 0; k < clips.length; k++) {
		const dest = join(dir, `line-${i}-${k}-prior.mp4`);
		await fetchTo(fetchBytes, clips[k].url, dest);
		local.push({ ...clips[k], line: i, path: dest, durationSec: (await probeDurationSec(dest)) || Number(clips[k].durationSec) || 1 });
	}
	return local;
}

/** What the result says about each line: the clips by url, without the paths. */
function describeLines(byLine) {
	const lines = [];
	for (let i = 0; i < byLine.length; i++) {
		const clips = byLine[i];
		if (!clips) continue;
		lines.push({ index: i, clips: clips.map(({ path, ...rest }) => ({ ...rest, line: i })) });
	}
	return lines;
}

/**
 * One line on another box (args.__line, spawned by the parent). The plate
 * and the stills come down, the line renders the same way, and the clips
 * go up under this job's own upload link for the parent to join.
 */
async function runInterviewLineJob(job, deps) {
	const args = job.args ?? {};
	const line = args.__line;
	const parts = [];
	const report = reporter(deps.reportProgress, parts);
	const dir = await mkdtemp(join(tmpdir(), "openreel-interview-line-"));
	try {
		if (typeof deps.uploadPart !== "function") throw new Error("This box cannot return an interview line.");
		report(8, `Line ${Number(line.index) + 1}: fetching the plate`);
		const plate = await fetchTo(deps.fetchBytes, line.plateUrl, join(dir, "plate.png"));
		const leftPath = await fetchTo(deps.fetchBytes, line.leftUrl, join(dir, "left.png"));
		const rightPath = await fetchTo(deps.fetchBytes, line.rightUrl, join(dir, "right.png"));
		const backgroundPath = httpUrl(line.backgroundUrl)
			? await fetchTo(deps.fetchBytes, line.backgroundUrl, join(dir, "background.png")).catch(() => null)
			: null;
		const frame = line.frame && line.frame.width ? { width: even(line.frame.width, PLATE.width), height: even(line.frame.height, PLATE.height) } : frameFrom(args);
		const output = line.output && line.output.width ? line.output : { width: frame.width * INTERVIEW_UPSCALE, height: frame.height * INTERVIEW_UPSCALE };
		const { left, right } = sidesFrom(args);
		const runStill = stillRunner(deps, { cache: interviewOptions(args).stillCache });
		const tools = lineTools({ job, deps, dir, frame, output, left, right, leftPath, rightPath, plate, backgroundPath, report, runStill });
		const beat = alignBeats([line.beat])[0];
		if (!beat) throw new Error("The line has no words.");
		const who = beat.who === "right" ? "right" : "left";
		const shot = line.shot === "close" ? "close" : "two";
		const i = Number(line.index) || 0;
		const { path: start, singleStill } = await lineStart(tools, { i, who, shot, plate });
		const { clips } = await renderLine(tools, { i, total: i + 1, beat, who, shot, start, singleStill });
		report(94, `Line ${i + 1}: returning the clips`);
		const lineClips = [];
		for (let k = 0; k < clips.length; k++) {
			const clip = clips[k];
			const url = await deps.uploadPart(`line-${i}-${k}`, await readFile(clip.path), "video/mp4", "mp4");
			if (!url) throw new Error(`Line ${i + 1}: the clip upload was refused.`);
			lineClips.push({ ...clip, path: undefined, url });
		}
		announceClips(report, i, lineClips, who);
		return { lineIndex: i, lineClips, lineVoices: parts.filter((part) => part.kind === "voice") };
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

const CHILD_WAIT_MS = 2 * 60 * 60_000;
const CHILD_POLL_MS = 10_000;

/**
 * One plate candidate for a parent's interview: the stills come down by
 * url, the compose runs at the candidate's seed, the picture goes back up
 * with its layout score so the parent picks without detecting again.
 */
async function runInterviewPlateJob(job, deps) {
	const args = job.args ?? {};
	const spec = args.__plate;
	const report = reporter(deps.reportProgress);
	const n = Math.max(0, Math.floor(Number(spec.index) || 0));
	const dir = await mkdtemp(join(tmpdir(), "openreel-interview-plate-"));
	try {
		if (typeof deps.uploadPart !== "function") throw new Error("This box cannot return a plate candidate.");
		report(8, `Plate candidate ${n + 1}: fetching the stills`);
		const backgroundPath = await fetchTo(deps.fetchBytes, spec.backgroundUrl, join(dir, "background.png"));
		const leftPath = await fetchTo(deps.fetchBytes, spec.leftUrl, join(dir, "left.png"));
		const rightPath = await fetchTo(deps.fetchBytes, spec.rightUrl, join(dir, "right.png"));
		const frame = spec.frame && spec.frame.width ? { width: even(spec.frame.width, PLATE.width), height: even(spec.frame.height, PLATE.height) } : frameFrom(args);
		const runStill = stillRunner(deps, { cache: interviewOptions(args).stillCache });
		report(20, `Composing plate candidate ${n + 1}`);
		const path = await composePlateOnce(job, leftPath, rightPath, backgroundPath, `candidate-${n}.png`, frame, dir, runStill, Number(spec.seed) || interviewPlateSeed(n));
		const score = await plateScore(path);
		report(94, `Plate candidate ${n + 1}: returning the picture`);
		const url = await deps.uploadPart(`plate-candidate-${n}`, await readFile(path), "image/png", "png");
		if (!url) throw new Error(`Plate candidate ${n + 1}: the upload was refused.`);
		return { plateIndex: n, plateUrl: url, score };
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Lines across boxes. Every line becomes a child job any interview box may
 * claim; this box claims what nobody else has taken, in order, and renders
 * it here, then waits for the rest and pulls their clips down. A child that
 * failed elsewhere is rendered here. Returns the clips per line, in order.
 */
async function renderLinesAcrossBoxes(tools, { beats, shots, plate, only, share: sharedUpload }) {
	const { job, deps, dir, frame, output, report, fetchBytes, leftPath, rightPath, backgroundPath } = tools;
	const share = typeof sharedUpload === "function" ? sharedUpload : async (part, path) => deps.uploadPart(`share-${part}`, await readFile(path), "image/png", "png");
	const plateUrl = await share("plate", plate);
	const leftUrl = await share("left", leftPath);
	const rightUrl = await share("right", rightPath);
	// The empty place, for the place cutaways; a line without it keeps the listener cut.
	const backgroundUrl = backgroundPath ? await share("background", backgroundPath).catch(() => null) : null;
	if (!plateUrl || !leftUrl || !rightUrl) return null;
	// A redo offers only the lines it renders; the rest come from the earlier result.
	const targets = beats.map((_, index) => index).filter((index) => !only || only.has(index));
	const spawned = await deps.spawnJobs(
		targets.map((index) => {
			const beat = beats[index];
			return interviewLineJobArgs(job.args, {
				index,
				// The aligned beat as a raw row again, so the child reads it the same way.
				beat: {
					who: beat.who,
					text: beat.text,
					motion: beat.motion,
					start: "plate",
					shot: beat.shot,
					translation: beat.speak !== beat.text ? beat.speak : "",
					backgroundPrompt: beat.backgroundPrompt,
					backgroundUrl: beat.backgroundUrl,
				},
				shot: shots[index],
				plateUrl,
				leftUrl,
				rightUrl,
				backgroundUrl,
				frame,
				output,
				parentJobId: job.jobId,
			});
		}),
	);
	if (!Array.isArray(spawned) || spawned.length !== targets.length) return null;
	console.log(`[interview] ${targets.length} lines offered to the fleet as ${spawned.join(",")}`);
	const spawnedFor = new Map(targets.map((index, p) => [index, spawned[p]]));
	const perLine = new Array(beats.length).fill(null);
	const renderHere = async (index) => {
		const beat = beats[index];
		const who = beat.who === "right" ? "right" : "left";
		const shot = shots[index];
		report(Math.round(10 + (index / beats.length) * 80), `Line ${index + 1} of ${beats.length}`);
		const { path: start, singleStill } = await lineStart(tools, { i: index, who, shot, plate });
		const { clips } = await renderLine(tools, { i: index, total: beats.length, beat, who, shot, start, singleStill });
		perLine[index] = await publishLine(deps, index, clips);
		announceClips(report, index, perLine[index], who);
	};
	for (const index of targets) {
		const mine = await deps.claimJob(spawnedFor.get(index), `Line ${index + 1} on the interview box`);
		if (!mine) continue;
		try {
			await renderHere(index);
			await deps.finishJob(spawnedFor.get(index), { ok: true, lineIndex: index, renderedBy: "parent" });
		} catch (err) {
			await deps.failJob(spawnedFor.get(index), err?.message ?? String(err)).catch(() => {});
			throw err;
		}
	}
	// The rest are on other boxes. Wait, then pull the clips down.
	const deadline = Date.now() + CHILD_WAIT_MS;
	let pending = targets.filter((index) => !perLine[index]);
	while (pending.length) {
		if (Date.now() > deadline) throw new Error("The other boxes did not finish their lines in time.");
		const rows = await deps.childJobs();
		const byId = new Map(rows.map((row) => [row.id, row]));
		let stillRunning = 0;
		for (const index of targets) {
			if (perLine[index]) continue;
			const row = byId.get(spawnedFor.get(index));
			if (!row) {
				stillRunning += 1;
				continue;
			}
			if (row.status === "done") {
				const clips = Array.isArray(row.result?.lineClips) ? row.result.lineClips : null;
				if (!clips) {
					// Finished by this box through the claim above, or by a box that returned nothing.
					if (row.result?.renderedBy === "parent") continue;
					console.warn(`[interview] line ${index + 1} came back without clips; rendering here`);
					await renderHere(index);
					continue;
				}
				report(Math.round(10 + ((index + 0.95) / beats.length) * 80), `Line ${index + 1} back from another box`);
				const local = [];
				for (let k = 0; k < clips.length; k++) {
					const dest = join(dir, `line-${index}-${k}-remote.mp4`);
					await fetchTo(fetchBytes, clips[k].url, dest);
					local.push({ ...clips[k], path: dest, durationSec: (await probeDurationSec(dest)) || clips[k].durationSec });
				}
				perLine[index] = local;
				announceVoices(report, row.result?.lineVoices);
				announceClips(report, index, local, beats[index].who === "right" ? "right" : "left");
			} else if (row.status === "error") {
				console.warn(`[interview] line ${index + 1} failed on another box (${row.error}); rendering here`);
				await renderHere(index);
			} else {
				stillRunning += 1;
			}
		}
		pending = targets.filter((index) => !perLine[index]);
		if (pending.length && stillRunning) {
			report(85, `Waiting for ${pending.length} line${pending.length === 1 ? "" : "s"} on other boxes`);
			await new Promise((resolve) => setTimeout(resolve, CHILD_POLL_MS));
		}
	}
	return perLine;
}

/**
 * The cache key of a locked still: the graph and its inputs, with a digest
 * of every picture input read from disk. Null when a picture input is not
 * a local file (then the draw is not cached).
 */
async function stillKey(name, inputs) {
	if (Array.isArray(inputs.images)) return null;
	const pictures = [];
	for (const key of Object.keys(inputs).sort()) {
		if (!/^image\d*$/.test(key)) continue;
		const value = inputs[key];
		if (typeof value !== "string" || !value.startsWith("/")) return null;
		pictures.push({ key, digest: sha256(await readFile(value)) });
	}
	return sha256(stillCacheText({ workflow: name, digest: workflowDigest(name), inputs, pictures }));
}

/**
 * A locked still, through the storage cache when the job allows it. The
 * graphs sample at a fixed seed, so a rerun with the same words, size and
 * pictures is the same picture: a hit skips the draw (about three minutes
 * of txt2img per person still), a miss draws and puts the result up. A
 * cache that is missing or refuses is a plain draw.
 */
function stillRunner(deps, { cache = true } = {}) {
	const store = cache && deps.stillCache && typeof deps.stillCache.lookup === "function" ? deps.stillCache : null;
	return async (inputs) => {
		const name = inputs.workflow || (inputs.image1 || inputs.images ? composeWorkflowName() : "txt2img");
		const run = async () => {
			const produced = await deps.runLockedWorkflow({ name, inputs, timeoutMs: 20 * 60_000 });
			if (!produced?.bytes?.byteLength) return null;
			return { bytes: Buffer.from(produced.bytes) };
		};
		if (!store) return run();
		let key = null;
		let hit = null;
		try {
			key = await stillKey(name, inputs);
			hit = key ? await store.lookup(key, "png") : null;
			if (hit?.url) {
				const bytes = Buffer.from(await deps.fetchBytes(hit.url));
				if (bytes.byteLength > 0) {
					console.log(`[interview] still ${key.slice(0, 12)} from the cache`);
					return { bytes, cached: true };
				}
			}
		} catch (err) {
			console.warn("[interview] still cache lookup skipped:", err?.message ?? err);
		}
		const made = await run();
		if (made?.bytes?.byteLength && hit?.putUrl && typeof store.put === "function") {
			try {
				await store.put(hit.putUrl, made.bytes, "image/png");
				console.log(`[interview] still ${key.slice(0, 12)} cached`);
			} catch (err) {
				console.warn("[interview] still cache put skipped:", err?.message ?? err);
			}
		}
		return made;
	};
}

export async function runInterviewJob(job, deps) {
	if (job.args?.__line) return runInterviewLineJob(job, deps);
	if (job.args?.__plate) return runInterviewPlateJob(job, deps);
	const { fetchBytes, freeComfy, reportProgress } = deps;
	const args = job.args ?? {};
	const options = interviewOptions(args);
	// The voices and clips that have landed, sent with every progress report.
	const parts = [];
	const report = reporter(reportProgress, parts);
	const frame = frameFrom(args);
	const { left, right } = sidesFrom(args);
	const background = {
		prompt: String(args.backgroundPrompt || "").trim(),
		imageUrl: httpUrl(args.backgroundUrl),
	};
	const beats = alignBeats(args.beats);
	if (!left.prompt && !left.imageUrl) throw new Error("Left needs a photo or a description.");
	if (!right.prompt && !right.imageUrl) throw new Error("Right needs a photo or a description.");
	if (!background.prompt && !background.imageUrl) {
		throw new Error("Add a background photo or describe the place.");
	}
	const dir = await mkdtemp(join(tmpdir(), "openreel-interview-"));
	const runStill = stillRunner(deps, { cache: options.stillCache });
	const drawStill = async (prompt, width, height, leaf, negative = "") => {
		const made = await runStill({
			workflow: "txt2img",
			prompt,
			width,
			height,
			...(negative ? { negative } : {}),
		});
		if (!made?.bytes?.byteLength) throw new Error("The still did not draw.");
		const dest = join(dir, leaf);
		await writeFile(dest, made.bytes);
		return dest;
	};
	const materialize = async (url, prompt, width, height, leaf, negative = "") => {
		if (url) {
			const dest = join(dir, leaf);
			await writeFile(dest, Buffer.from(await fetchBytes(url)));
			return dest;
		}
		if (!prompt) throw new Error("Add a photo or a description.");
		return drawStill(prompt, width, height, leaf, negative);
	};
	try {
		report(5, "Drawing the interview");
		const leftPath = await materialize(
			left.imageUrl,
			characterStillPrompt(left.prompt, "left"),
			768,
			1152,
			"left.png",
			characterStillNegative(),
		);
		const rightPath = await materialize(
			right.imageUrl,
			characterStillPrompt(right.prompt, "right"),
			768,
			1152,
			"right.png",
			characterStillNegative(),
		);
		// The place is drawn at the compose size, so the plate's background is
		// drawn detail rather than the clip frame scaled up.
		const place = async (url, prompt, leaf) =>
			materialize(
				url,
				// Portrait gets its own wrapper (isPortraitFrame).
				backgroundStillPrompt(prompt, frame),
				even(frame.width * PLATE_COMPOSE_SCALE, frame.width),
				even(frame.height * PLATE_COMPOSE_SCALE, frame.height),
				leaf,
				backgroundStillNegative(),
			);
		// Each still goes up the moment it lands (the dialog shows the people
		// and the place while the lines are still being spoken); the same url
		// serves the other boxes and the finished result.
		const shared = {};
		const publishStill = async (part, path) => {
			if (typeof deps.uploadPart !== "function") return null;
			try {
				if (!shared[part]) shared[part] = await deps.uploadPart(`interview-${part}`, await readFile(path), "image/png", "png");
				if (shared[part]) report.part({ kind: "still", part, url: shared[part] });
			} catch (err) {
				console.warn(`[interview] ${part} still publish skipped:`, err?.message ?? err);
			}
			return shared[part] || null;
		};
		await publishStill("left", leftPath);
		await publishStill("right", rightPath);
		const backgroundPath = await place(background.imageUrl, background.prompt, "background.png");
		await publishStill("background", backgroundPath);
		// Lines and plate candidates across boxes when the fleet has more than
		// one interview box and the controller can spawn.
		const fleetBoxes = Number(args.__parallelBoxes) || 0;
		const spawnable = options.parallel && fleetBoxes > 1 && typeof deps.spawnJobs === "function" && typeof deps.uploadPart === "function";
		// The stills by url for the other boxes, each uploaded once.
		const share = async (part, path) => {
			if (!shared[part]) shared[part] = await deps.uploadPart(`share-${part}`, await readFile(path), "image/png", "png");
			return shared[part];
		};
		const compose = (bg, leaf) =>
			composePlate(job, leftPath, rightPath, bg, leaf, frame, dir, runStill, {
				candidates: options.plateCandidates,
				report,
				// Candidates 2 and 3 on other boxes while this one draws the first.
				across: spawnable && options.plateCandidates > 1 ? { deps, share } : null,
			});
		// A redo keeps the earlier plate (args.plateUrl) so the kept lines and
		// the new ones share one picture; otherwise the plate is composed here.
		const plateUrl = httpUrl(args.plateUrl);
		let plate = plateUrl ? await materialize(plateUrl, "", 0, 0, "plate-0.png") : await compose(backgroundPath, "plate-0.png");
		await publishStill("plate", plate);
		// Which lines render here and which come back from the earlier result.
		const redo = interviewRedoPlan({ lines: args.lines, priorLines: args.priorLines }, beats.length);
		const renderSet = new Set(redo.render);
		const byLine = new Array(beats.length).fill(null);
		const stills = [
			{ part: "left", path: leftPath },
			{ part: "right", path: rightPath },
			{ part: "background", path: backgroundPath },
			{ part: "plate", path: plate },
		];
		const shots = interviewShotPlan(beats);
		const output = {
			width: frame.width * INTERVIEW_UPSCALE,
			height: frame.height * INTERVIEW_UPSCALE,
		};
		const tools = lineTools({ job, deps, dir, frame, output, left, right, leftPath, rightPath, plate, backgroundPath, report, runStill });
		// Every finished clip in order, with what the join and the captions need.
		const items = [];
		let openingUrl = httpUrl(args.openingUrl);
		if (options.openingSec > 0) {
			report(9, "Opening on the two of them");
			try {
				const opening = openingUrl
					? await fetchTo(fetchBytes, openingUrl, join(dir, "opening.mp4"))
					: await openingClip(tools, output, options.openingSec);
				items.push({
					path: opening,
					line: -1,
					kind: "opening",
					shot: "wide",
					durationSec: (await probeDurationSec(opening)) || options.openingSec,
					text: "",
					onsetSec: 0,
					endSec: 0,
					jcut: false,
				});
				if (!openingUrl && typeof deps.uploadPart === "function") {
					openingUrl = await deps.uploadPart("opening", await readFile(opening), "video/mp4", "mp4").catch(() => null);
				}
			} catch (err) {
				console.warn("[interview] opening shot skipped:", err?.message ?? err);
			}
		}
		// Lines across boxes: every line starts from the one plate.
		const parallel =
			spawnable &&
			redo.render.length > 1 &&
			!beats.some((beat, index) => index > 0 && beat.start === "background");
		let perLine = null;
		if (parallel) {
			try {
				perLine = await renderLinesAcrossBoxes(tools, { beats, shots, plate, only: renderSet, share });
			} catch (err) {
				console.warn("[interview] lines across boxes failed; rendering here:", err?.message ?? err);
				perLine = null;
			}
		}
		if (perLine) {
			for (let i = 0; i < beats.length; i++) {
				byLine[i] = perLine[i] || (redo.reuse[i] ? await priorClips(fetchBytes, dir, i, redo.reuse[i]) : null);
				if (!byLine[i]) throw new Error(`Line ${i + 1} came back without clips.`);
				items.push(...byLine[i]);
			}
		} else {
			// Wan output of each line before the post pass: the frame the next
			// line continues from, without the push-in baked in.
			const rawClips = [];
			let twoShots = 0;
			let lastTwoShotRaw = null;
			for (let i = 0; i < beats.length; i++) {
				const beat = beats[i];
				const who = beat.who === "right" ? "right" : "left";
				const shot = shots[i];
				report(
					Math.round(10 + (i / beats.length) * 80),
					`Line ${i + 1} of ${beats.length}`,
				);
				if (!renderSet.has(i)) {
					// Kept from the earlier result; the clips come down as they were.
					byLine[i] = await priorClips(fetchBytes, dir, i, redo.reuse[i]);
					items.push(...byLine[i]);
					continue;
				}
				if (i > 0 && beat.start === "background") {
					if (!beat.backgroundUrl && !beat.backgroundPrompt) {
						throw new Error(`Line ${i + 1} needs a new background photo or a description.`);
					}
					const bg = await place(beat.backgroundUrl, beat.backgroundPrompt, `bg-${i}.png`);
					plate = await compose(bg, `plate-${i}.png`);
					tools.plate = plate;
					tools.backgroundPath = bg;
					lastTwoShotRaw = null;
					twoShots = 0;
				}
				// The single is a window on the speaker; a two-shot starts from the
				// plate, or carries on from the last two-shot so the cut back is
				// not the identical frame (every third one returns to the plate).
				let start = plate;
				let singleStill = null;
				if (shot === "close") {
					({ path: start, singleStill } = await lineStart(tools, { i, who, shot, plate }));
				} else if (i > 0 && beat.start === "previous" && shots[i - 1] === "two" && rawClips[i - 1]) {
					start = await lastFrame(rawClips[i - 1], join(dir, `continue-${i}.png`));
				} else if (i > 0 && lastTwoShotRaw && interviewTwoShotStart(twoShots) === "chain") {
					start = await lastFrame(lastTwoShotRaw, join(dir, `continue-${i}.png`));
				}
				const { clips, raw } = await renderLine(tools, { i, total: beats.length, beat, who, shot, start, singleStill });
				byLine[i] = await publishLine(deps, i, clips);
				announceClips(report, i, byLine[i], who);
				items.push(...byLine[i]);
				rawClips[i] = raw;
				if (shot === "two") {
					lastTwoShotRaw = raw;
					twoShots += 1;
				}
			}
		}
		report(92, "Joining");
		const plan = interviewJoinPlan(items, options.jcut ? INTERVIEW_JCUT_SEC : 0);
		const joined = join(dir, "interview.mp4");
		await joinClips(items, plan, joined, INTERVIEW_FPS);
		const cues = [];
		for (let k = 0; k < items.length; k++) {
			if (!items[k].text) continue;
			const base = plan[k].startSec - plan[k].leadSec;
			cues.push({ startSec: base + items[k].onsetSec, endSec: base + items[k].endSec, text: items[k].text });
		}
		const captions = interviewSrt(interviewMergeShortCues(cues));
		let final = joined;
		try {
			const bed = interviewBed(background.prompt, stills.find((still) => still.part === "plate")?.path);
			if (bed.path) {
				final = await mixBedIntoVideo(joined, bed.path, join(dir, "interview-bed.mp4"));
				console.log(`[interview] ambient bed ${bed.id}`);
			}
		} catch (err) {
			console.warn("[interview] ambient bed skipped:", err?.message ?? err);
		}
		const bytes = new Uint8Array(await readFile(final));
		report(96, "Saving");
		const stillBytes = [];
		for (const still of stills) {
			try {
				// Published already: the controller keeps that url instead of uploading again.
				stillBytes.push({ part: still.part, bytes: await readFile(still.path), ...(shared[still.part] ? { url: shared[still.part] } : {}) });
			} catch {
				// A still that never landed on disk is not worth failing the interview.
			}
		}
		return {
			bytes,
			contentType: "video/mp4",
			width: output.width,
			height: output.height,
			stills: stillBytes,
			captions,
			durationSec: plan.length ? plan[plan.length - 1].startSec + plan[plan.length - 1].durationSec : 0,
			fps,
			options,
			parallel: Boolean(perLine),
			// Per line, the finished clips by url, so one line can be redone
			// later; where each clip starts, for markers; the opening clip.
			lines: describeLines(byLine),
			// Each chunk's voice by url, beside the clips, for the dialog.
			voices: parts.filter((part) => part.kind === "voice"),
			cuts: interviewCuts(items, plan),
			...(openingUrl ? { openingUrl } : {}),
			...(redo.render.length < beats.length ? { redoneLines: redo.render.map((i) => i + 1) } : {}),
		};
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

/** The left and right faces on a plate, as the detector finds them with each side's hint. */
async function platefaces(platePath) {
	const bytes = await readFile(platePath);
	const faceFor = async (hint) => {
		try {
			return await detectFaceRect(bytes, { image: true, hint });
		} catch {
			return null;
		}
	};
	return { left: await faceFor("left"), right: await faceFor("right") };
}

/**
 * The plate, from the best of several composes. The compose is the step
 * that most often misplaces a person, so each candidate is scored on where
 * its two faces landed (interviewPlateScore) and the best one is kept.
 */
async function plateScore(path) {
	try {
		const faces = await platefaces(path);
		return interviewPlateScore(await imageSize(path), faces.left, faces.right);
	} catch (err) {
		console.warn("[interview] plate score skipped:", err?.message ?? err);
		return -1000;
	}
}

/**
 * The candidates across boxes: the parent offers candidates 2 and 3 as
 * child rows (each with the stills by url and its own seed), composes the
 * first here, claims any candidate nobody took, then waits for the rest
 * and keeps the best score. The plate stage was 17 of 32 minutes with the
 * three composed in turn. Null when the fleet cannot take them, so the
 * caller composes them here as before.
 */
async function composePlateAcrossBoxes(job, leftPath, rightPath, platePath, leaf, frame, dir, runStill, candidates, across, report) {
	const { deps, share } = across;
	const backgroundUrl = await share(`place-${leaf}`, platePath);
	const leftUrl = await share("left", leftPath);
	const rightUrl = await share("right", rightPath);
	if (!backgroundUrl || !leftUrl || !rightUrl) return null;
	const indexes = [];
	for (let n = 1; n < candidates; n++) indexes.push(n);
	const spawned = await deps.spawnJobs(
		indexes.map((n) =>
			interviewPlateJobArgs(job.args, {
				index: n,
				seed: interviewPlateSeed(n),
				backgroundUrl,
				leftUrl,
				rightUrl,
				frame,
				parentJobId: job.jobId,
			}),
		),
	);
	if (!Array.isArray(spawned) || spawned.length !== indexes.length) return null;
	console.log(`[interview] plate candidates ${indexes.map((n) => n + 1).join(",")} offered to the fleet as ${spawned.join(",")}`);
	const spawnedFor = new Map(indexes.map((n, p) => [n, spawned[p]]));
	const scored = [];
	const composeHere = async (n) => {
		const path = await composePlateOnce(job, leftPath, rightPath, platePath, `candidate-${n}-${leaf}`, frame, dir, runStill, interviewPlateSeed(n));
		const score = await plateScore(path);
		console.log(`[interview] plate candidate ${n + 1}: score ${score}`);
		scored.push({ index: n, path, score });
		return score;
	};
	if (typeof report === "function") report(6, `Composing the plate (1 of ${candidates}, the rest on other boxes)`);
	await composeHere(0);
	// A candidate nobody has taken is composed here too.
	const done = new Set();
	for (const n of indexes) {
		const mine = await deps.claimJob(spawnedFor.get(n), `Plate candidate ${n + 1} on the interview box`);
		if (!mine) continue;
		done.add(n);
		try {
			if (typeof report === "function") report(6 + n, `Composing the plate (${n + 1} of ${candidates})`);
			const score = await composeHere(n);
			await deps.finishJob(spawnedFor.get(n), { ok: true, plateIndex: n, score, renderedBy: "parent" });
		} catch (err) {
			console.warn(`[interview] plate candidate ${n + 1} failed:`, err?.message ?? err);
			await deps.failJob(spawnedFor.get(n), err?.message ?? String(err)).catch(() => {});
		}
	}
	// The rest come back from the other boxes, by url with their score.
	const deadline = Date.now() + INTERVIEW_PLATE_CHILD_WAIT_MS;
	let pending = indexes.filter((n) => !done.has(n));
	while (pending.length && Date.now() < deadline) {
		const rows = await deps.childJobs();
		const byId = new Map(rows.map((row) => [row.id, row]));
		let running = 0;
		for (const n of pending) {
			const row = byId.get(spawnedFor.get(n));
			if (!row) {
				running += 1;
				continue;
			}
			if (row.status === "done") {
				done.add(n);
				const url = httpUrl(row.result?.plateUrl);
				if (!url) {
					console.warn(`[interview] plate candidate ${n + 1} came back without a picture`);
					continue;
				}
				const path = await fetchTo(deps.fetchBytes, url, join(dir, `candidate-${n}-${leaf}`));
				const score = Number.isFinite(Number(row.result?.score)) ? Number(row.result.score) : await plateScore(path);
				console.log(`[interview] plate candidate ${n + 1} back from ${row.result?.renderedBy || "another box"}: score ${score}`);
				scored.push({ index: n, path, score });
			} else if (row.status === "error") {
				done.add(n);
				console.warn(`[interview] plate candidate ${n + 1} failed on another box (${row.error})`);
			} else {
				running += 1;
			}
		}
		pending = indexes.filter((n) => !done.has(n));
		if (pending.length && running) {
			if (typeof report === "function") report(8, `Waiting for ${pending.length} plate candidate${pending.length === 1 ? "" : "s"} on other boxes`);
			await new Promise((resolve) => setTimeout(resolve, CHILD_POLL_MS));
		}
	}
	if (pending.length) console.warn(`[interview] ${pending.length} plate candidate(s) did not come back in time`);
	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	const dest = join(dir, leaf);
	await writeFile(dest, await readFile(scored[0].path));
	return dest;
}

async function composePlate(job, leftPath, rightPath, platePath, leaf, frame, dir, runStill, opts = {}) {
	const candidates = Math.max(1, Math.min(3, Math.round(Number(opts.candidates) || 1)));
	if (candidates <= 1) return composePlateOnce(job, leftPath, rightPath, platePath, leaf, frame, dir, runStill);
	if (opts.across) {
		try {
			const picked = await composePlateAcrossBoxes(job, leftPath, rightPath, platePath, leaf, frame, dir, runStill, candidates, opts.across, opts.report);
			if (picked) return picked;
		} catch (err) {
			console.warn("[interview] plate candidates across boxes failed; composing here:", err?.message ?? err);
		}
	}
	const dest = join(dir, leaf);
	let best = null;
	for (let n = 0; n < candidates; n++) {
		if (typeof opts.report === "function") opts.report(6 + n, `Composing the plate (${n + 1} of ${candidates})`);
		let path;
		try {
			path = await composePlateOnce(job, leftPath, rightPath, platePath, `candidate-${n}-${leaf}`, frame, dir, runStill, interviewPlateSeed(n));
		} catch (err) {
			if (best) {
				console.warn(`[interview] plate candidate ${n + 1} failed:`, err?.message ?? err);
				continue;
			}
			throw err;
		}
		const score = await plateScore(path);
		console.log(`[interview] plate candidate ${n + 1}: score ${score}`);
		if (!best || score > best.score) best = { path, score };
		// A plate that already scores well is kept without drawing the rest.
		if (best.score >= 120) break;
	}
	await writeFile(dest, await readFile(best.path));
	return dest;
}

async function composePlateOnce(job, leftPath, rightPath, platePath, leaf, frame, dir, runStill, seed = 0) {
	const dest = join(dir, leaf);
	// One edit, three pictures. The place is scaled to the compose size here:
	// Qwen 2.1 draws at Picture 1's own pixel count and the edit graph scales
	// to width/height, so the plate carries 1.5x the clip's detail either way.
	const composeW = even(frame.width * PLATE_COMPOSE_SCALE, frame.width);
	const composeH = even(frame.height * PLATE_COMPOSE_SCALE, frame.height);
	let placePath = platePath;
	try {
		const scaled = join(dir, `compose-${leaf}`);
		await runFfmpeg(
			[
				"-y",
				"-i",
				platePath,
				"-vf",
				`scale=${composeW}:${composeH}:force_original_aspect_ratio=increase,crop=${composeW}:${composeH}`,
				scaled,
			],
			60_000,
		);
		placePath = scaled;
	} catch (err) {
		console.warn("[interview] place scale skipped:", err?.message ?? err);
	}
	try {
		const made = await runStill({
			image1: placePath,
			image2: leftPath,
			image3: rightPath,
			prompt: interviewPlacePrompt(),
			width: composeW,
			height: composeH,
			// Each plate candidate samples at its own seed (interviewPlateSeed).
			...(seed > 0 ? { seed } : {}),
		});
		if (made?.bytes?.byteLength) {
			await writeFile(dest, made.bytes);
			return dest;
		}
		console.warn("[interview] three-picture plate came back empty; placing one person at a time");
	} catch (err) {
		console.warn("[interview] three-picture plate failed; placing one person at a time:", err?.message ?? err);
	}
	const bytes = await extendEditedStill({
		editedBytes: await readFile(leftPath),
		subjects: [await readFile(leftPath), await readFile(rightPath)],
		plateBytes: await readFile(platePath),
		reframePlate: true,
		frame: { plan: "sides", width: frame.width, height: frame.height },
		jobId: job.jobId,
		scenePrompt: interviewPlaceFallbackPrompt(),
		backgroundPrompt: interviewPlaceFallbackPrompt(),
		removeBackground: false,
		runStill,
	});
	await writeFile(dest, Buffer.from(bytes));
	return dest;
}

/**
 * A finished interview's upload and the result its row gets: the video, the
 * cast stills and plate (so a bad interview can be read back to the step that
 * went wrong), the captions, and each line's clips and cut times (so one line
 * can be redone and the timeline gets its markers). The box (controller.mjs)
 * and the desktop app's job host give the same result. Null when the video
 * upload was refused.
 * @param {object} interview runInterviewJob's answer for a whole interview
 * @param {{ tool: string, uploadMain: (bytes: Uint8Array, contentType: string) => Promise<string | null>, uploadPart: ((part: string, bytes: Uint8Array, contentType: string, ext: string) => Promise<string | null>) | null }} io
 */
export async function interviewResult(interview, { tool, uploadMain, uploadPart }) {
	const url = await uploadMain(interview.bytes, interview.contentType || "video/mp4");
	if (!url) return null;
	const stills = {};
	for (const still of interview.stills ?? []) {
		if (!still?.bytes?.byteLength || typeof uploadPart !== "function") continue;
		try {
			// Published while the interview ran (publishStill): the same url, no second upload.
			const stillUrl = typeof still.url === "string" && still.url ? still.url : await uploadPart(`interview-${still.part}`, still.bytes, "image/png", "png");
			if (stillUrl) stills[still.part] = stillUrl;
		} catch (e) {
			console.warn(`[comfy] interview ${still.part} still upload failed`, e?.message ?? e);
		}
	}
	// One cue per spoken chunk, timed from the synthesis, for a captions track or a burn-in.
	let captionsUrl = null;
	if (typeof interview.captions === "string" && interview.captions.trim() && typeof uploadPart === "function") {
		try {
			captionsUrl = await uploadPart("captions", Buffer.from(interview.captions, "utf8"), "application/x-subrip", "srt");
		} catch (e) {
			console.warn("[comfy] interview captions upload failed", e?.message ?? e);
		}
	}
	return {
		ok: true,
		provider: "comfy",
		url,
		width: interview.width,
		height: interview.height,
		tool,
		...(Number(interview.durationSec) > 0 ? { durationSec: interview.durationSec } : {}),
		...(Number(interview.fps) > 0 ? { fps: interview.fps } : {}),
		...(captionsUrl ? { captionsUrl } : {}),
		...(interview.options ? { options: interview.options } : {}),
		...(interview.parallel ? { parallel: true } : {}),
		...(Object.keys(stills).length ? { stills } : {}),
		...(Array.isArray(interview.lines) ? { lines: interview.lines } : {}),
		...(Array.isArray(interview.cuts) ? { cuts: interview.cuts } : {}),
		...(Array.isArray(interview.voices) && interview.voices.length ? { voices: interview.voices } : {}),
		...(interview.openingUrl ? { openingUrl: interview.openingUrl } : {}),
		...(Array.isArray(interview.redoneLines) ? { redoneLines: interview.redoneLines } : {}),
	};
}
