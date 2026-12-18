/**
 * stream-runtime.mjs — mediaMTX + outbound RTMP + inner file publisher
 * (playlist) or live compositor ffmpeg. H.264 is the GPU's encoder (h264-encode.mjs):
 * our FFmpeg has no software one.
 */

import { spawn } from "node:child_process";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { config } from "./config.mjs";
import { getGpuMode, switchToChrome } from "./gpu-mode-state.mjs";
import { comfyAlive, comfyBusy } from "./comfy-runtime.mjs";
import {
	beginSpeakRender,
	endSpeakRender,
	getLiveUserId,
	getLivestreamMode,
	livestreamBinariesPresent,
	setLiveUserId,
	setLivestreamMode,
	speakRenderInFlight,
} from "./livestream-state.mjs";
import { createStreamQueue } from "./stream-queue.mjs";
import { createSpeakQueue } from "./stream-speak.mjs";
import { h264Args, h264LiveArgs, withNvencFit } from "./h264-encode.mjs";

const queue = createStreamQueue();
const speak = createSpeakQueue();

let mtxChild = null;
let outboundChild = null;
let innerChild = null;
let liveChild = null;
let livePump = null;
let innerEpoch = 0;
/** @type {string | null} */
let activePlaylistId = null;
/** @type {string | null} */
let idlePath = null;
/** @type {string | null} */
let liveTemplateId = null;
let starting = false;

const PROGRAM = "rtmp://127.0.0.1:1935/program";

function dataDir() {
	return config.livestreamDataDir;
}

function slatePath() {
	return join(dataDir(), "slate.mp4");
}

function itemPath(id) {
	return join(dataDir(), "items", `${id}.mp4`);
}

function normPath(id) {
	return join(dataDir(), "norm", `${id}.mp4`);
}

function rtmpOverridePath() {
	return join(dataDir(), "rtmp.json");
}

function applyRtmpOverride(parsed) {
	if (!parsed || typeof parsed !== "object") return;
	if (typeof parsed.url === "string") {
		config.livestreamRtmpUrl = parsed.url.trim();
	}
	if (typeof parsed.key === "string") {
		config.livestreamRtmpKey = parsed.key.trim();
	}
	if (typeof parsed.playbackUrl === "string") {
		config.livestreamPlaybackUrl = parsed.playbackUrl.trim();
	}
	if (typeof parsed.platform === "string") {
		config.livestreamPlatform = parsed.platform.trim();
	}
}

function loadRtmpOverrideSync() {
	const p = rtmpOverridePath();
	if (!existsSync(p)) return;
	try {
		applyRtmpOverride(JSON.parse(readFileSync(p, "utf8")));
	} catch (e) {
		console.warn("[stream] rtmp.json:", e?.message ?? e);
	}
}

loadRtmpOverrideSync();

function rtmpDest() {
	const url = (config.livestreamRtmpUrl || "").replace(/\/$/, "");
	const key = config.livestreamRtmpKey || "";
	if (!url) return null;
	return key ? `${url}/${key}` : url;
}

function spawnLogged(cmd, args, label) {
	const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
	child.stderr?.on("data", (d) => {
		const line = String(d).trim();
		if (line) console.warn(`[stream:${label}] ${line.slice(-400)}`);
	});
	child.on("error", (e) => console.warn(`[stream:${label}] spawn:`, e?.message ?? e));
	return child;
}

function killChild(child) {
	if (!child || child.killed) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => resolve();
		child.once("exit", done);
		try {
			child.kill("SIGTERM");
		} catch {
			resolve();
			return;
		}
		setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// gone
			}
		}, 2000);
	});
}

async function ensureDirs() {
	await mkdir(join(dataDir(), "items"), { recursive: true });
	await mkdir(join(dataDir(), "norm"), { recursive: true });
}

async function ensureSlate() {
	if (existsSync(slatePath())) return;
	await ensureDirs();
	await new Promise((resolve, reject) => {
		const args = [
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-f",
			"lavfi",
			"-i",
			`color=c=black:s=${config.livestreamWidth}x${config.livestreamHeight}:d=10:r=${config.livestreamFps}`,
			"-f",
			"lavfi",
			"-i",
			"anullsrc=r=48000:cl=stereo",
			"-vf",
			withNvencFit(""),
			...h264Args({ crf: 23 }),
			"-pix_fmt",
			"yuv420p",
			"-c:a",
			"aac",
			"-shortest",
			"-t",
			"10",
			slatePath(),
		];
		const child = spawn("ffmpeg", args, { stdio: "ignore" });
		child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`slate ffmpeg ${code}`))));
		child.on("error", reject);
	});
}

function startMediaMtx() {
	if (mtxChild && !mtxChild.killed) return;
	const bin = config.mediamtxBin;
	if (!existsSync(bin)) {
		const err = new Error("mediaMTX is not installed (INCLUDE_STREAM=1)");
		err.status = 503;
		throw err;
	}
	const args = existsSync(config.mediamtxConfig) ? [config.mediamtxConfig] : [];
	mtxChild = spawnLogged(bin, args, "mtx");
}

function startOutbound() {
	if (outboundChild && !outboundChild.killed) return;
	const dest = rtmpDest();
	if (!dest) return;
	outboundChild = spawnLogged(
		"ffmpeg",
		[
			"-hide_banner",
			"-loglevel",
			"error",
			"-reconnect",
			"1",
			"-reconnect_streamed",
			"1",
			"-reconnect_delay_max",
			"2",
			"-i",
			PROGRAM,
			"-c",
			"copy",
			"-f",
			"flv",
			dest,
		],
		"out",
	);
}

async function stopInner() {
	const c = innerChild;
	innerChild = null;
	await killChild(c);
}

async function stopLiveEncode() {
	if (livePump) {
		livePump.stop = true;
		livePump = null;
	}
	const c = liveChild;
	liveChild = null;
	await killChild(c);
}

function probeJson(file) {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"ffprobe",
			["-v", "error", "-show_streams", "-show_format", "-of", "json", file],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		let out = "";
		child.stdout?.on("data", (d) => {
			out += String(d);
		});
		child.on("exit", (code) => {
			if (code !== 0) return reject(new Error(`ffprobe ${code}`));
			try {
				resolve(JSON.parse(out));
			} catch (e) {
				reject(e);
			}
		});
		child.on("error", reject);
	});
}

function needsNormalize(info) {
	const streams = info?.streams ?? [];
	const v = streams.find((s) => s.codec_type === "video");
	const a = streams.find((s) => s.codec_type === "audio");
	if (!v || v.codec_name !== "h264") return true;
	if (!a || a.codec_name !== "aac") return true;
	const w = Number(v.width);
	const h = Number(v.height);
	if (w !== config.livestreamWidth || h !== config.livestreamHeight) return true;
	return false;
}

async function downloadTo(url, dest) {
	const res = await fetch(url);
	if (!res.ok || !res.body) throw new Error(`download ${res.status} ${url.slice(0, 80)}`);
	const tmp = `${dest}.part`;
	const body = res.body;
	if (!body) throw new Error(`download empty ${url.slice(0, 80)}`);
	await pipeline(Readable.fromWeb(body), createWriteStream(tmp));
	await rename(tmp, dest);
}

async function prefetchItem(item) {
	const id = item.id;
	const dest = itemPath(id);
	const playing = queue.currentPath();
	if (playing && (playing === dest || playing === normPath(id))) {
		return playing;
	}
	if (item.url && !(await existsOk(dest))) {
		await downloadTo(item.url, dest);
	}
	if (!(await existsOk(dest))) return dest;
	let info;
	try {
		info = await probeJson(dest);
	} catch {
		return dest;
	}
	const duration = Number(info?.format?.duration);
	if (Number.isFinite(duration)) item.durationSec = duration;
	if (!needsNormalize(info)) {
		item.path = dest;
		return dest;
	}
	const npath = normPath(id);
	if (playing === npath) return npath;
	await new Promise((resolve, reject) => {
		const child = spawn(
			"ffmpeg",
			[
				"-hide_banner",
				"-loglevel",
				"error",
				"-y",
				"-i",
				dest,
				...h264Args({ crf: 23 }),
				"-pix_fmt",
				"yuv420p",
				"-vf",
				withNvencFit(
					`scale=${config.livestreamWidth}:${config.livestreamHeight}:force_original_aspect_ratio=decrease,pad=${config.livestreamWidth}:${config.livestreamHeight}:(ow-iw)/2:(oh-ih)/2`,
				),
				"-c:a",
				"aac",
				"-ar",
				"48000",
				"-ac",
				"2",
				npath,
			],
			{ stdio: "ignore" },
		);
		child.on("exit", (code) =>
			code === 0 ? resolve() : reject(new Error(`normalize ffmpeg ${code}`)),
		);
		child.on("error", reject);
	});
	item.path = npath;
	return npath;
}

async function existsOk(p) {
	try {
		const s = await stat(p);
		return s.isFile() && s.size > 0;
	} catch {
		return false;
	}
}

function playFile(path, { loopForever = false, seekSec = 0 } = {}) {
	const epoch = ++innerEpoch;
	return new Promise((resolve) => {
		const args = ["-hide_banner", "-loglevel", "error", "-re"];
		if (loopForever) args.push("-stream_loop", "-1");
		if (seekSec > 0) args.push("-ss", String(seekSec));
		args.push("-i", path, "-c", "copy", "-f", "flv", PROGRAM);
		const child = spawnLogged("ffmpeg", args, "in");
		innerChild = child;
		child.on("exit", () => {
			if (innerChild === child) innerChild = null;
			resolve(epoch);
		});
	});
}

let pumpScheduled = false;

function schedulePump() {
	if (pumpScheduled) return;
	pumpScheduled = true;
	queueMicrotask(() => {
		pumpScheduled = false;
		void pumpPlaylist().catch((e) => console.warn("[stream] pump:", e?.message ?? e));
	});
}

async function pumpPlaylist() {
	if (getLivestreamMode() !== "playlist") return;
	if (innerChild && !innerChild.killed) return;
	const next = speakRenderInFlight() ? null : queue.nextReady();
	if (next) {
		const path = next.path || (await prefetchItem(next).catch(() => null)) || slatePath();
		queue.markPlaying(next.id, path);
		const epoch = await playFile(path, { loopForever: false, seekSec: queue.getPlayhead() });
		if (epoch !== innerEpoch) return;
		queue.clearPlaying();
		queue.setPlayhead(0);
		schedulePump();
		return;
	}
	const path = idlePath && existsSync(idlePath) ? idlePath : slatePath();
	queue.markPlaying("__idle__", path);
	const epoch = await playFile(path, { loopForever: true });
	if (epoch !== innerEpoch) return;
	queue.clearPlaying();
	schedulePump();
}

async function startLiveEncode(pool) {
	const userId = getLiveUserId();
	if (!userId || !pool) {
		const err = new Error("live compositor requires userId + pool");
		err.status = 400;
		throw err;
	}
	const args = [
		"-hide_banner",
		"-loglevel",
		"error",
		"-f",
		"image2pipe",
		"-framerate",
		String(config.livestreamFps),
		"-i",
		"pipe:0",
		"-f",
		"lavfi",
		"-i",
		"anullsrc=r=48000:cl=stereo",
		"-vf",
		withNvencFit(""),
		...h264LiveArgs(),
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-shortest",
		"-f",
		"flv",
		PROGRAM,
	];
	const child = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
	liveChild = child;
	child.stderr?.on("data", (d) => {
		const line = String(d).trim();
		if (line) console.warn(`[stream:live] ${line.slice(-300)}`);
	});
	const token = { stop: false };
	livePump = token;
	void (async () => {
		while (!token.stop && liveChild === child) {
			try {
				const jpeg = await pool.evaluateOnExisting(userId, () =>
					window.__livestream?.frameJpeg?.(),
				);
				if (jpeg && child.stdin && !child.stdin.destroyed) {
					child.stdin.write(Buffer.from(jpeg, "base64"));
				}
			} catch {
				// page not ready yet
			}
			await new Promise((r) => setTimeout(r, Math.round(1000 / config.livestreamFps)));
		}
		try {
			child.stdin?.end();
		} catch {
			// gone
		}
	})();
}

export async function bootStreamSupervisor() {
	await ensureDirs();
	loadRtmpOverrideSync();
	await ensureSlate().catch((e) => console.warn("[stream] slate:", e?.message ?? e));
	console.log("[stream] supervisor ready (mediaMTX starts on livestream_start)");
}

/**
 * Runtime dest for this box. Persists under /data/stream/rtmp.json (not Postgres).
 * If livestream is already up, restarts outbound ffmpeg against the new dest.
 */
export async function setStreamRtmp(body = {}) {
	const nextUrl =
		body.url != null ? String(body.url).trim().replace(/\/$/, "") : config.livestreamRtmpUrl;
	const nextKey = body.key != null ? String(body.key).trim() : config.livestreamRtmpKey;
	const nextPlayback =
		body.playbackUrl != null
			? String(body.playbackUrl).trim()
			: config.livestreamPlaybackUrl;
	const nextPlatform =
		body.platform != null ? String(body.platform).trim() : config.livestreamPlatform;
	if (nextUrl && !/^rtmps?:\/\//i.test(nextUrl)) {
		const err = new Error("url must be rtmp:// or rtmps://");
		err.status = 400;
		throw err;
	}
	config.livestreamRtmpUrl = nextUrl;
	config.livestreamRtmpKey = nextKey;
	config.livestreamPlaybackUrl = nextPlayback;
	config.livestreamPlatform = nextPlatform;
	await ensureDirs();
	await writeFile(
		rtmpOverridePath(),
		JSON.stringify({
			url: nextUrl,
			key: nextKey,
			playbackUrl: nextPlayback,
			platform: nextPlatform,
		}),
	);
	const live = getLivestreamMode() !== "off";
	let outboundRestarted = false;
	if (live) {
		await killChild(outboundChild);
		outboundChild = null;
		startOutbound();
		outboundRestarted = Boolean(rtmpDest());
	}
	return { ...streamStatus(), outboundRestarted };
}

export function streamStatus() {
	const dest = rtmpDest();
	const snap = queue.snapshot();
	return {
		live: getLivestreamMode() !== "off",
		mode: getLivestreamMode(),
		activePlaylistId,
		nowPlaying: snap.nowPlayingId,
		playheadSec: snap.playheadSec,
		loop: snap.loop,
		speakQueue: speak.list(),
		gpuMode: getGpuMode(),
		rtmp: {
			ingestHost: config.livestreamRtmpUrl || null,
			key: config.livestreamRtmpKey || null,
			keyConfigured: Boolean(dest),
			playbackUrl: config.livestreamPlaybackUrl || null,
			platform: config.livestreamPlatform || null,
		},
		templateId: liveTemplateId,
		idlePath,
		binaries: livestreamBinariesPresent() || config.livestreamEnabled,
	};
}

export async function startStream(opts, pool) {
	if (process.env.WORKER_NO_LIVESTREAM === "1") {
		const err = new Error("this image does not run livestream (Comfy and SVG only)");
		err.status = 409;
		throw err;
	}
	const mode = opts?.mode === "live" ? "live" : "playlist";
	if (starting) {
		const err = new Error("stream start already in progress");
		err.status = 409;
		throw err;
	}
	starting = true;
	try {
		await ensureDirs();
		await ensureSlate();
		if (mode === "live") {
			if (comfyAlive() || comfyBusy()) {
				const err = new Error("gpuMode=comfy; stop Comfy before live compositor");
				err.status = 409;
				throw err;
			}
			if (pool && (await pool.totalActiveJobs()) > 0) {
				const err = new Error("chrome generate jobs in-flight");
				err.status = 409;
				throw err;
			}
			await stopInner();
			await switchToChrome();
			setLiveUserId(opts.userId || null);
			liveTemplateId = opts.templateId || liveTemplateId;
			if (opts.userId && opts.authorizeUrl && pool) {
				const entry = await pool.ensure({
					userId: opts.userId,
					authorizeUrl: opts.authorizeUrl,
					pipelineId: opts.pipelineId ?? null,
				});
				pool.pin(opts.userId);
				try {
					await entry.page.waitForFunction(
						() => window.__livestreamReady === true,
						null,
						{ timeout: config.readyTimeoutMs },
					);
				} catch {
					console.warn("[stream] /live page did not set __livestreamReady in time");
				}
			}
			startMediaMtx();
			startOutbound();
			setLivestreamMode("live");
			await stopLiveEncode();
			await startLiveEncode(pool);
			return streamStatus();
		}

		await stopLiveEncode();
		if (getLiveUserId() && pool) {
			pool.unpin(getLiveUserId());
		}
		setLiveUserId(null);
		if (opts.playlistId) activePlaylistId = opts.playlistId;
		if (Array.isArray(opts.items)) {
			queue.setItems(opts.items, { cut: false });
			queue.setLoop(opts.loop ?? config.livestreamLoopDefault);
		}
		startMediaMtx();
		startOutbound();
		setLivestreamMode("playlist");
		schedulePump();
		return streamStatus();
	} finally {
		starting = false;
	}
}

export async function stopStream(pool) {
	const liveUser = getLiveUserId();
	await stopInner();
	await stopLiveEncode();
	await killChild(outboundChild);
	outboundChild = null;
	await killChild(mtxChild);
	mtxChild = null;
	if (liveUser && pool) {
		pool.unpin(liveUser);
	}
	setLivestreamMode("off");
	queue.clearPlaying();
	return streamStatus();
}

export async function syncPlaylist(body) {
	if (body?.playlistId) activePlaylistId = body.playlistId;
	if (typeof body?.loop === "boolean") queue.setLoop(body.loop);
	const items = Array.isArray(body?.items) ? body.items : [];
	const result = queue.setItems(items, { cut: body?.cut === true });
	for (const item of items) {
		if (item.url) {
			void prefetchItem(item).catch((e) =>
				console.warn(`[stream] prefetch ${item.id}:`, e?.message ?? e),
			);
		}
	}
	if (result.skip && getLivestreamMode() === "playlist") {
		await stopInner();
		schedulePump();
	} else if (getLivestreamMode() === "playlist" && !innerChild) {
		schedulePump();
	}
	return { ok: true, ...queue.snapshot(), skip: result.skip };
}

export async function skipCurrent() {
	if (getLivestreamMode() !== "playlist") {
		const err = new Error("skip is playlist-mode only");
		err.status = 409;
		throw err;
	}
	const had = innerChild;
	const next = queue.skipTarget();
	await stopInner();
	if (!had) schedulePump();
	return { ok: true, next };
}

export async function seekStream(body, pool) {
	const mode = getLivestreamMode();
	if (mode === "live") {
		const t = Number(body?.timeSec) || 0;
		const userId = getLiveUserId();
		if (userId && pool) {
			await pool.evaluateOnExisting(userId, (sec) => window.__livestream?.seek?.(sec), t);
		}
		queue.setPlayhead(t);
		return { ok: true, mode, playheadSec: t };
	}
	if (mode !== "playlist") {
		const err = new Error("stream is not running");
		err.status = 409;
		throw err;
	}
	const hit = queue.seek({
		itemId: body?.itemId || body?.queueItemId,
		index: body?.index,
		timeSec: body?.timeSec,
	});
	if (!hit.item) {
		const err = new Error("seek target not in active playlist");
		err.status = 400;
		throw err;
	}
	const path = hit.item.path || (await prefetchItem(hit.item));
	queue.markPlaying(hit.item.id, path);
	await stopInner();
	void playFile(path, { seekSec: hit.timeSec }).then((epoch) => {
		if (epoch !== innerEpoch) return;
		queue.clearPlaying();
		schedulePump();
	});
	return { ok: true, mode, itemId: hit.item.id, playheadSec: hit.timeSec };
}

export async function setIdlePath(queueItemId, url) {
	if (!queueItemId) {
		idlePath = null;
		return { ok: true, idlePath: null };
	}
	const item = { id: `idle-${queueItemId}`, url };
	idlePath = await prefetchItem(item);
	return { ok: true, idlePath };
}

export function setTemplate(templateId) {
	liveTemplateId = templateId || null;
	return { ok: true, templateId: liveTemplateId };
}

export async function captionsLive(body, pool) {
	if (getLivestreamMode() !== "live") {
		const err = new Error("captions are live-mode only");
		err.status = 409;
		throw err;
	}
	const userId = getLiveUserId();
	if (!userId || !pool) {
		const err = new Error("live compositor is not pinned");
		err.status = 409;
		throw err;
	}
	return pool.evaluateOnExisting(
		userId,
		(op) => window.__livestream?.setCaptions?.(op),
		body,
	);
}

export async function speakLive(body, pool) {
	if (getLivestreamMode() !== "live") {
		const err = new Error("live speak requires livestreamMode=live");
		err.status = 409;
		throw err;
	}
	const turn = speak.enqueue({
		text: body.text,
		voiceId: body.voiceId,
		delivery: "live",
		lookaheadSec: body.lookaheadSec,
		bargeIn: body.bargeIn === true,
	});
	const userId = getLiveUserId();
	if (userId && pool) {
		await pool.evaluateOnExisting(
			userId,
			(t) => window.__livestream?.speak?.(t),
			turn,
		);
		speak.markPlaying(turn.id);
	}
	return turn;
}

export function speakMarkRendering() {
	beginSpeakRender();
	if (getLivestreamMode() === "playlist") {
		void stopInner().then(() => schedulePump());
	}
}

export function speakMarkReady(id, queueItemId) {
	endSpeakRender();
	return speak.markReady(id, queueItemId);
}

export function speakQueueStatus() {
	return speak.list();
}

export function speakCancel(id) {
	return speak.cancel(id);
}

export function getQueue() {
	return queue;
}

/** Test helper — do not call from production routes. */
export async function _resetStreamForTests() {
	await stopInner();
	await stopLiveEncode();
	await killChild(outboundChild);
	outboundChild = null;
	await killChild(mtxChild);
	mtxChild = null;
	setLivestreamMode("off");
	queue.setItems([], {});
	queue.clearPlaying();
	activePlaylistId = null;
	idlePath = null;
	liveTemplateId = null;
	try {
		await unlink(`${slatePath()}.part`);
	} catch {
		// none
	}
}
