/**
 * The Salad transcription server: Whisper small (multilingual) on CUDA, one file at a
 * time on the card, several files open. Runs on the loop every thin Salad
 * server shares (workers/ai-image-video/src/salad-job-loop.mjs): a heartbeat on its
 * own timer, a claim that names the box it adopts from, fetch timeouts, a
 * PATCH that reports a non-2xx instead of throwing, and a SIGTERM that
 * saves where each file is and exits without writing `error`.
 *
 * Each finished chunk's words are saved as they finish (one transcribe_chunks
 * row per chunk; the merged transcript at most every 5 minutes), so the next
 * box picks up from `args.resume` when this one is replaced.
 */

import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { safeTokenEqual } from "../../ai-image-video/src/box-guards.mjs";
import { trackChild } from "../../ai-image-video/src/job-cancel.mjs";
import { argsWithResume, createSaladJobLoop } from "../../ai-image-video/src/salad-job-loop.mjs";
import { isUnansweredPatch } from "../../ai-image-video/src/wake-cadence.mjs";
import {
	BODY_SAVE_EVERY_MS,
	chunkPlan,
	chunkSaveResult,
	createTurnTaker,
	instanceIdFromEnv,
	languageOf,
	mergeParts,
	previewResult,
	sourcesOf,
	transcriptDocument,
} from "./merge.mjs";
import { transcribeReady } from "./ready.mjs";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const APP = (process.env.WORKER_APP_BASE_URL || "").replace(/\/$/, "");
const TOKEN = process.env.SALAD_CONTROL_TOKEN || "";
const IMAGE_TAG = process.env.WORKER_IMAGE_TAG || "transcribe";
const POLL_MS = Number(process.env.WORKER_DRAIN_INTERVAL_MS || 15000);
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
/** Files open at once. The card takes one chunk at a time (createTurnTaker). */
const CONCURRENCY = Math.max(1, Number(process.env.WORKER_TRANSCRIBE_CONCURRENCY) || 2);

const INSTANCE_ID = instanceIdFromEnv();
const turns = createTurnTaker();
/** @type {Map<string, object>} jobId → open session */
const sessions = new Map();
let gpuReady = false;

function log(...args) {
	console.log("[transcribe]", ...args);
}
function warn(...args) {
	console.warn("[transcribe]", ...args);
}

/** A child the job's cancel (and the process exit) can reach. */
function run(bin, args, opts) {
	const pending = execFileAsync(bin, args, opts);
	trackChild(pending.child);
	return pending;
}

async function download(url, dest) {
	const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
	if (!res.ok || !res.body) throw new Error(`fetch ${res.status} ${url}`);
	await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

async function extractWav(input, wav) {
	const args = ["-y", "-i", input, "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", wav];
	try {
		await run("ffmpeg", args, { timeout: 30 * 60_000 });
		return;
	} catch (err) {
		const message = `${err?.stderr ?? ""}\n${err?.message ?? ""}`;
		if (/does not contain any stream/i.test(message)) {
			throw new Error("no audio track");
		}
		if (!/Decoder \(codec none\) not found|unknown codec/.test(message)) throw err;
	}
	// ffmpeg 4.4 has no ipcm decoder. Force a PCM layout the demuxer can read.
	let last = null;
	for (const codec of ["pcm_s16le", "pcm_s16be", "pcm_s24le", "pcm_s24be"]) {
		try {
			await run(
				"ffmpeg",
				["-y", "-c:a", codec, "-i", input, "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", wav],
				{ timeout: 30 * 60_000 },
			);
			return;
		} catch (err) {
			last = err;
		}
	}
	throw last;
}

/** `language` null: Whisper names the language it hears. */
async function transcribeWav(wav, language) {
	const { stdout } = await run("python3", ["transcribe.py", wav, language ?? "auto"], {
		timeout: 50 * 60_000,
		cwd: HERE,
		maxBuffer: 32 * 1024 * 1024,
	});
	return JSON.parse(stdout);
}

async function probeDuration(path) {
	const { stdout } = await run(
		"ffprobe",
		["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
		{ timeout: 30_000 },
	);
	const n = Number(String(stdout).trim());
	if (!Number.isFinite(n) || n < 0) throw new Error("could not read duration");
	return n;
}

async function sliceWav(wav, startSec, seconds, dest) {
	await run(
		"ffmpeg",
		["-y", "-ss", String(startSec), "-t", String(seconds), "-i", wav, "-ac", "1", "-ar", "16000", dest],
		{ timeout: 10 * 60_000 },
	);
}

async function extractUrl(url, dir, index) {
	const media = join(dir, `in-${index}`);
	const wav = join(dir, `audio-${index}.wav`);
	await download(url, media);
	await extractWav(media, wav);
	await rm(media, { force: true });
	return wav;
}

function chunkProgress(chunksDone, chunksTotal) {
	const pct = chunksTotal > 0 ? Math.round((chunksDone / chunksTotal) * 100) : chunksDone;
	const showing =
		chunksTotal > 0 ? Math.min(chunksTotal, chunksDone + (chunksDone < chunksTotal ? 1 : 0)) : chunksDone;
	return {
		progress: Math.min(99, pct),
		message: `Cloud · Chunk ${showing} of ${chunksTotal}`,
		phase: "transcribing",
		chunksDone,
		chunksTotal,
	};
}

/**
 * One save: chunk counts and the chunk just finished. The merged words so
 * far go along at most every BODY_SAVE_EVERY_MS, for the partial transcript
 * the app shows. "stopped" when the row is no longer ours.
 */
async function saveChunk(patchJob, session, chunk = null) {
	const now = Date.now();
	const withBody = chunk != null && now - session.lastBodyAt >= BODY_SAVE_EVERY_MS;
	const merged = withBody ? mergeParts(session.pieces, session.totalDurationSec, session.language) : null;
	const saved = await patchJob({
		jobId: session.job.jobId,
		status: "running",
		claimed_by: INSTANCE_ID,
		result: chunkSaveResult(merged, session.completed, session.slices.length, { chunk, withBody }),
		progress: chunkProgress(session.completed, session.slices.length),
	});
	if (saved?.ok === false) return "unsaved";
	if (withBody) session.lastBodyAt = now;
	return saved?.skipped ? "stopped" : "ok";
}

/**
 * Download, extract and plan the chunks. The url is checked before the temp
 * dir exists, and the dir is removed when anything after it throws.
 */
async function openSession(job, patchJob) {
	// `args.resume`, or `job.resume` when only a v2 claim carried it.
	const args = argsWithResume(job);
	const sources = sourcesOf(args);
	const dir = await mkdtemp(join(tmpdir(), "stt-"));
	try {
		const slices = [];
		for (let s = 0; s < sources.length; s++) {
			const wav = await extractUrl(sources[s].url, dir, s);
			const duration = await probeDuration(wav);
			const plan = chunkPlan(duration);
			for (const slice of plan) {
				slices.push({
					wav,
					localStart: slice.startSec,
					seconds: slice.seconds,
					globalStart: sources[s].startSec + slice.startSec,
					whole: plan.length === 1,
				});
			}
		}
		const skip = Math.min(Number(args.resume?.chunksDone) || 0, slices.length);
		const pieces = [];
		if (skip > 0 && Array.isArray(args.resume?.transcript?.words)) {
			pieces.push({ startSec: 0, words: args.resume.transcript.words });
		}
		const session = {
			job,
			userId: String(job.userId ?? ""),
			dir,
			slices,
			next: skip,
			pieces,
			completed: skip,
			started: Date.now(),
			lastBodyAt: Date.now(),
			totalDurationSec: Number(args.totalDurationSec) || null,
			language: languageOf(args.language),
		};
		if (skip > 0) log(`${job.jobId} resume: skipping ${skip} of ${slices.length} chunks`);
		if (slices.length > 0) {
			const saved = await saveChunk(patchJob, session);
			if (saved === "stopped") {
				await rm(dir, { recursive: true, force: true });
				return null;
			}
		}
		return session;
	} catch (e) {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
		throw e;
	}
}

/** Transcribe the next slice and save. Returns "done", "stopped" or "more". */
async function oneChunk(session, patchJob) {
	const slice = session.slices[session.next];
	if (!slice) return "done";
	let target = slice.wav;
	if (!slice.whole) {
		target = join(session.dir, `slice-${session.next}.wav`);
		await sliceWav(slice.wav, slice.localStart, slice.seconds, target);
	}
	const local = await transcribeWav(target, session.language);
	if (target !== slice.wav) await rm(target, { force: true });
	session.pieces.push({ startSec: slice.globalStart, words: local.words });
	// The first chunk with speech settles the language for the rest of the
	// file, so a later quiet or mixed chunk is not heard as another one.
	if (!session.language && local.words?.length) session.language = languageOf(local.language);
	const chunk = {
		index: session.next,
		startSec: slice.globalStart,
		words: local.words,
		...(session.language ? { language: session.language } : {}),
	};
	session.next += 1;
	session.completed += 1;
	const saved = await saveChunk(patchJob, session, chunk);
	log(`${session.job.jobId} chunk ${session.completed}/${session.slices.length} ${saved}`);
	if (saved === "stopped") return "stopped";
	return session.next >= session.slices.length ? "done" : "more";
}

async function finishSession(session, patchJob) {
	const doc = mergeParts(session.pieces, session.totalDurationSec, session.language);
	if (!doc.words.length) Object.assign(doc, transcriptDocument([], null, session.language));
	const reply = await patchJob({
		jobId: session.job.jobId,
		status: "done",
		duration_ms: Date.now() - session.started,
		result: { ...previewResult(doc), transcript: doc },
	});
	if (reply?.ok === false) {
		throw Object.assign(new Error(`final save failed: ${reply.error ?? reply.status}`), { unanswered: isUnansweredPatch(reply) });
	}
}

async function closeSession(session) {
	sessions.delete(session.job.jobId);
	await rm(session.dir, { recursive: true, force: true }).catch(() => {});
}

function heartbeatParams() {
	return {
		family: "transcribe",
		gpuMode: "idle",
		maxContexts: String(CONCURRENCY),
		stt: gpuReady ? "1" : "0",
		imageTag: IMAGE_TAG,
	};
}

const loop = createSaladJobLoop({
	name: "transcribe",
	// Claims through /api/worker/claim once the app turns claim v2 on for it.
	runnerKind: "salad_transcribe",
	instanceId: INSTANCE_ID,
	appBaseUrl: APP,
	controlToken: TOKEN,
	pollMs: POLL_MS,
	concurrency: CONCURRENCY,
	heartbeatParams,
	pendingKeys: ["transcribeJobs"],
	ready: async () => {
		const ready = await transcribeReady();
		gpuReady = ready.ok;
		return ready;
	},
	run: async (job, ctx) => {
		const session = await openSession(job, ctx.patchJob);
		if (!session) {
			log(`${job.jobId} not ours any more, leaving it`);
			return;
		}
		sessions.set(job.jobId, session);
		try {
			for (;;) {
				if (loop.stopping) return;
				await turns.take(session);
				let outcome;
				try {
					outcome = await oneChunk(session, ctx.patchJob);
				} finally {
					turns.release();
				}
				if (outcome === "stopped") return;
				if (outcome === "done") {
					await finishSession(session, ctx.patchJob);
					return;
				}
			}
		} finally {
			await closeSession(session);
		}
	},
	// Each chunk was saved as it finished. Write the counts once more so the
	// row says where this box got to, then free the disk; the loop exits 0
	// and the next replica resumes from `args.resume`.
	onShutdown: async (job) => {
		const session = sessions.get(job.jobId);
		if (!session) return;
		await loop.patchJob({
			jobId: job.jobId,
			status: "running",
			claimed_by: INSTANCE_ID,
			progress: chunkProgress(session.completed, session.slices.length),
		});
		await closeSession(session);
	},
});

const server = createServer(async (req, res) => {
	const path = (req.url || "/").split("?")[0];
	if (req.method === "GET" && path === "/healthz") {
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
		return;
	}
	if (req.method === "GET" && path === "/readyz") {
		const ready = await transcribeReady();
		gpuReady = ready.ok;
		res.writeHead(ready.ok ? 200 : 503, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				...ready,
				instanceId: INSTANCE_ID,
				jobs: loop.activeJobs(),
				stopping: loop.stopping,
			}),
		);
		return;
	}
	if (req.method === "POST" && path === "/control/wake") {
		// The site sent a job (lib/fleet/job-offer.ts): say so, then claim it.
		const auth = String(req.headers.authorization || "");
		if (!TOKEN || !safeTokenEqual(auth.replace(/^Bearer\s+/i, ""), TOKEN)) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		loop.wake();
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ received: true, instanceId: INSTANCE_ID, jobs: loop.activeCount() }));
		return;
	}
	res.writeHead(404, { "Content-Type": "application/json" });
	res.end(JSON.stringify({ error: "not found" }));
});

server.listen(PORT, () => {
	log(`listening ${PORT} instance ${INSTANCE_ID}`);
	if (!APP || !TOKEN) warn("WORKER_APP_BASE_URL and SALAD_CONTROL_TOKEN are required to take jobs");
});

loop.start();
