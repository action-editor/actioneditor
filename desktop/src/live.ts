/**
 * Streaming playlists saved on this computer, by the app itself.
 *
 * A playlist plays in a window of its own, the player page
 * (/guest/live?id=…), which reads everything from the app's own storage. To
 * send it out, that window records its own picture and sound (the request is
 * answered here with the window itself, so no picker is shown) and hands the
 * recording over in pieces; they are written to FFmpeg, which sends H.264 and
 * AAC to the RTMP addresses the person typed. No server of ours is involved.
 *
 * One playlist can go to several addresses: it is encoded once and the same
 * stream is copied to each. Several playlists can be sent at the same time,
 * each with its own window and its own FFmpeg, up to a number that goes by
 * this computer's processor.
 *
 * The addresses and stream keys come from a page and are checked in
 * lib/desktop/node/live-stream.ts; a key is never logged.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type Session } from "electron";
import {
	failedStreamTargets,
	isLivePlaylistId,
	liveStreamArgs,
	MAX_STREAM_TARGETS,
	maxConcurrentStreams,
	parseStreamTargets,
	redactStreamOutput,
	streamFailureMessage,
	streamPictureSize,
	streamProtocols,
} from "../../lib/desktop/node/live-stream";
import type { H264Encoder } from "../../lib/desktop/node/media-operations";
import type { FfmpegProgram } from "../../lib/desktop/node/openh264";
import { log } from "./log";
import { detectH264Encoder } from "./native/h264";
import { ffmpegProgram } from "./native/openh264";
import { isAppOrigin, LOCAL_ORIGIN, originOf } from "./origins";

type Sender = IpcMainEvent | IpcMainInvokeEvent;

interface Abilities {
	ffmpeg: FfmpegProgram | null;
	encoder: H264Encoder | null;
	rtmp: boolean;
	rtmps: boolean;
}

interface Target {
	/** What FFmpeg is given. Holds the stream key. */
	output: string;
	/** The server alone. */
	display: string;
	/** Set when FFmpeg gave up on this address while the others carried on. */
	error: string | null;
}

interface Job {
	playlistId: string;
	targets: Target[];
	/** Every server, for the log and the status line. */
	display: string;
	size: { width: number; height: number };
	state: "starting" | "live" | "failed";
	startedAt: number | null;
	error: string | null;
	child: ChildProcessWithoutNullStreams | null;
	stderrTail: string;
	/** Set once the person (or the app) asked for the stream to end: an exit after that is not a failure. */
	ending: boolean;
	liveTimer: NodeJS.Timeout | null;
	/** Since when more recording has been waiting for FFmpeg than it should, or null. */
	behindSince: number | null;
	/** The player window said it is recording for this stream. */
	recording: boolean;
}

/** More recording than this waiting for FFmpeg means the stream cannot keep up at all. */
const MAX_WAITING_BYTES = 96 * 1024 * 1024;
/** This much waiting, for this long, is the computer or the connection falling behind. */
const BEHIND_BYTES = 6 * 1024 * 1024;
const BEHIND_MS = 5000;
/** How long the player page gets to load and offer its recorder. */
const CAPTURE_READY_MS = 30_000;
/** Player windows open at once, streaming or not. */
const MAX_PLAYER_WINDOWS = 6;

/** One player window and at most one stream per playlist. */
const players = new Map<string, BrowserWindow>();
const jobs = new Map<string, Job>();

const maxStreams = () => maxConcurrentStreams(os.cpus().length);
const current = (held: Job) => jobs.get(held.playlistId) === held;
const sending = () => [...jobs.values()].filter((j) => j.state !== "failed");

/** What the bundled FFmpeg can send to: read once, since it never changes while the app runs. */
let protocols: { rtmp: boolean; rtmps: boolean } | undefined;

/**
 * FFmpeg and its encoder are worked out on each call (both are remembered
 * elsewhere): Cisco's OpenH264 can arrive or be turned off while the app runs.
 */
function readAbilities(): Abilities {
	const ffmpeg = ffmpegProgram();
	if (!ffmpeg) return { ffmpeg: null, encoder: null, rtmp: false, rtmps: false };
	if (!protocols) {
		const listed = spawnSync(ffmpeg.file, ["-hide_banner", "-protocols"], { encoding: "utf8", timeout: 30_000, windowsHide: true, env: ffmpeg.env });
		protocols = streamProtocols(`${listed.stdout ?? ""}`);
		log("live", `stream-out: rtmp ${protocols.rtmp}, rtmps ${protocols.rtmps}, up to ${maxStreams()} playlists at once`);
	}
	return { ffmpeg, encoder: detectH264Encoder(ffmpeg), ...protocols };
}

function capabilities() {
	const a = readAbilities();
	if (!a.ffmpeg) return { ok: false as const, error: "FFmpeg is not in this build of the app, so it cannot send a stream. Stream with OBS instead." };
	if (!a.encoder) return { ok: false as const, error: "This computer has no H.264 encoder the app can use, so it cannot send a stream. Stream with OBS instead." };
	if (!a.rtmp) return { ok: false as const, error: "This build of the app cannot send to RTMP addresses. Stream with OBS instead." };
	return { ok: true as const, encoder: a.encoder, rtmps: a.rtmps, maxStreams: maxStreams(), maxTargets: MAX_STREAM_TARGETS };
}

const IDLE = { state: "idle" as const, playlistId: null, startedAt: null, error: null, target: null, targets: [], behind: false };

/**
 * One playlist's stream when a playlist is named; without one, the first
 * stream there is (what a page from before several streams asks for).
 */
function status(playlistId?: string) {
	const held = playlistId ? jobs.get(playlistId) : (sending()[0] ?? [...jobs.values()][0]);
	const others = sending().filter((j) => j !== held).length;
	if (!held) return { ...IDLE, others };
	return {
		state: held.state,
		playlistId: held.playlistId,
		startedAt: held.startedAt,
		error: held.error,
		target: held.display,
		targets: held.targets.map((t) => ({
			target: t.display,
			state: t.error ? ("failed" as const) : held.state,
			error: t.error ?? (held.state === "failed" ? held.error : null),
		})),
		behind: held.state === "live" && held.behindSince !== null && Date.now() - held.behindSince > BEHIND_MS,
		others,
	};
}

function playerUrl(origin: string, playlistId: string): string {
	return `${origin}/guest/live?id=${encodeURIComponent(playlistId)}`;
}

function playerOf(playlistId: string): BrowserWindow | null {
	const win = players.get(playlistId);
	return win && !win.isDestroyed() ? win : null;
}

function openPlayer(
	opts: { preload: string; partition: string },
	origin: string,
	playlistId: string,
	size: { width: number; height: number },
): BrowserWindow | null {
	const url = playerUrl(origin, playlistId);
	const open = playerOf(playlistId);
	if (open) {
		if (originOf(open.webContents.getURL()) !== origin) void open.loadURL(url);
		open.setContentSize(size.width, size.height);
		open.show();
		return open;
	}
	if (players.size >= MAX_PLAYER_WINDOWS) return null;
	const win = new BrowserWindow({
		width: size.width,
		height: size.height,
		useContentSize: true,
		minWidth: 160,
		minHeight: 90,
		backgroundColor: "#000000",
		title: "Livestream player",
		webPreferences: {
			preload: opts.preload,
			partition: opts.partition,
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			webSecurity: true,
			// It keeps drawing behind other windows, and plays sound without a click.
			backgroundThrottling: false,
			autoplayPolicy: "no-user-gesture-required",
		},
	});
	// OBS finds the window by this name: keep it whatever the page calls itself.
	win.on("page-title-updated", (event) => event.preventDefault());
	win.webContents.on("will-navigate", (event, target) => {
		if (originOf(target) !== origin || !new URL(target).pathname.startsWith("/guest/live")) event.preventDefault();
	});
	win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	win.on("closed", () => {
		if (players.get(playlistId) !== win) return;
		players.delete(playlistId);
		const held = jobs.get(playlistId);
		if (held && held.state !== "failed") fail(held, "The player window was closed.");
	});
	players.set(playlistId, win);
	void win.loadURL(url);
	return win;
}

/** Ask a playlist's player page to stop recording. Safe when the window is gone. */
function stopCapture(playlistId: string): void {
	const win = playerOf(playlistId);
	if (!win) return;
	void win.webContents.executeJavaScript("window.__aeLiveCapture && window.__aeLiveCapture.stop()", true).catch(() => undefined);
}

function endChild(held: Job): void {
	if (held.liveTimer) clearTimeout(held.liveTimer);
	held.liveTimer = null;
	const child = held.child;
	held.child = null;
	if (!child) return;
	try {
		child.stdin.end();
	} catch {
		/* already closed */
	}
	// Time to send what it holds and close the connection properly, then no longer.
	setTimeout(() => {
		if (child.exitCode === null) child.kill();
	}, 3000).unref();
}

function fail(held: Job, message: string): void {
	if (!current(held)) return;
	log("live", `stream to ${held.display} stopped: ${message}`);
	held.ending = true;
	held.state = "failed";
	held.error = message;
	held.startedAt = null;
	held.behindSince = null;
	endChild(held);
	stopCapture(held.playlistId);
}

function stopOne(playlistId: string): void {
	const held = jobs.get(playlistId);
	if (!held) return;
	held.ending = true;
	if (held.state !== "failed") log("live", `stream to ${held.display} ended by request`);
	endChild(held);
	stopCapture(playlistId);
	jobs.delete(playlistId);
}

/** End one playlist's stream, or every stream. */
function stop(playlistId?: string): void {
	for (const id of playlistId ? [playlistId] : [...jobs.keys()]) stopOne(id);
}

/** With several addresses, FFmpeg carries on when one fails and says which: note it against that address. */
function noteFailedTargets(held: Job): void {
	if (held.targets.length < 2) return;
	for (const [index, reason] of failedStreamTargets(held.stderrTail)) {
		const target = held.targets[index];
		if (!target || target.error) continue;
		target.error = streamFailureMessage(reason);
		log("live", `stream to ${target.display} stopped (the others carry on): ${reason || "no reason given"}`);
	}
}

function startChild(held: Job): boolean {
	const a = readAbilities();
	if (!a.ffmpeg || !a.encoder) return false;
	const child = spawn(a.ffmpeg.file, liveStreamArgs({ output: held.targets.map((t) => t.output), size: held.size, encoder: a.encoder }), {
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
		env: a.ffmpeg.env,
	});
	held.child = child;
	child.stdout.resume();
	child.stderr.on("data", (chunk: Buffer) => {
		held.stderrTail = `${held.stderrTail}${chunk.toString()}`.slice(-4000);
		noteFailedTargets(held);
	});
	// A closed pipe is reported by the exit below.
	child.stdin.on("error", () => undefined);
	child.on("error", (err) => {
		if (current(held) && !held.ending) fail(held, `FFmpeg could not start: ${err.message}`);
	});
	child.on("exit", (code) => {
		const tail = redactStreamOutput(held.stderrTail, held.targets).trim();
		if (tail) log("live", `ffmpeg (exit ${code}): ${tail.slice(-1500)}`);
		if (!current(held) || held.ending) return;
		held.child = null;
		fail(held, streamFailureMessage(held.stderrTail));
	});
	// Live once FFmpeg has stayed up long enough to have reached the server: a refused address ends it sooner.
	held.liveTimer = setTimeout(() => {
		if (!current(held) || held.state !== "starting" || !held.child) return;
		held.state = "live";
		held.startedAt = Date.now();
		log("live", `streaming to ${held.display}, ${held.size.width}x${held.size.height}`);
	}, 5000);
	return true;
}

/** Start the page's recorder once the page offers it. The call counts as the person's own click. */
async function beginCapture(win: BrowserWindow, held: Job): Promise<void> {
	const gone = () => !current(held) || held.ending || win.isDestroyed();
	const deadline = Date.now() + CAPTURE_READY_MS;
	while (Date.now() < deadline) {
		if (gone()) return;
		const ready = await win.webContents
			.executeJavaScript("typeof window.__aeLiveCapture === 'object' && window.__aeLiveCapture !== null", true)
			.catch(() => false);
		if (ready) break;
		await new Promise((r) => setTimeout(r, 500));
	}
	if (gone()) return;
	const started = await win.webContents
		.executeJavaScript(`window.__aeLiveCapture ? window.__aeLiveCapture.start(${JSON.stringify(held.size)}) : false`, true)
		.catch(() => false);
	// The page reports its own reason through captureState; this covers a page that never loaded.
	if (!started && current(held) && held.state === "starting" && !held.error) {
		fail(held, "The player window could not be recorded.");
	}
}

export function registerLiveIpc(opts: {
	trustedSender: (event: Sender) => boolean;
	session: Session;
	partition: string;
	preloadDir: string;
}): void {
	const windowOpts = { preload: path.join(opts.preloadDir, "preload.cjs"), partition: opts.partition };
	/** The stream whose player window sent this, when it is one of ours on the app's own origin. */
	const jobOfPlayer = (event: Sender): Job | null => {
		if (!isAppOrigin(event.senderFrame?.url)) return null;
		for (const [playlistId, win] of players) {
			if (!win.isDestroyed() && win.webContents === event.sender) return jobs.get(playlistId) ?? null;
		}
		return null;
	};
	/** The editor's own origin: the playlist is in that origin's storage and nowhere else. */
	const originOfSender = (event: Sender) => originOf(event.senderFrame?.url) ?? LOCAL_ORIGIN;
	const named = (id: unknown) => (isLivePlaylistId(id) ? id : undefined);

	// A player window asking to record the screen is given itself, picture and
	// sound, and only while its own stream wants it. Every other request is refused.
	opts.session.setDisplayMediaRequestHandler((request, callback) => {
		const frame = request.frame;
		for (const [playlistId, win] of players) {
			const held = jobs.get(playlistId);
			if (frame && held && !held.ending && !win.isDestroyed() && frame === win.webContents.mainFrame) {
				callback({ video: frame, audio: frame });
				return;
			}
		}
		// No streams: the page's request is rejected.
		callback({});
	});

	ipcMain.handle("desktop:live-capabilities", (event) => {
		if (!opts.trustedSender(event)) return { ok: false, error: "not allowed" };
		return capabilities();
	});
	ipcMain.handle("desktop:live-status", (event, playlistId: unknown) => {
		if (!opts.trustedSender(event)) return { ...IDLE, others: 0 };
		return status(named(playlistId));
	});
	ipcMain.handle("desktop:live-open-player", (event, playlistId: unknown, size: unknown) => {
		if (!opts.trustedSender(event) || !isLivePlaylistId(playlistId)) return false;
		const wanted = (size && typeof size === "object" ? size : {}) as { width?: unknown; height?: unknown };
		const width = typeof wanted.width === "number" ? Math.min(3840, Math.max(160, Math.round(wanted.width))) : 1280;
		const height = typeof wanted.height === "number" ? Math.min(3840, Math.max(90, Math.round(wanted.height))) : 720;
		return Boolean(openPlayer(windowOpts, originOfSender(event), playlistId, { width, height }));
	});
	ipcMain.handle("desktop:live-start", async (event, raw: unknown) => {
		if (!opts.trustedSender(event)) return { ok: false, error: "not allowed" };
		const can = capabilities();
		if (!can.ok) return can;
		const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
		if (!isLivePlaylistId(o.playlistId)) return { ok: false, error: "That playlist is not on this computer." };
		// `targets` from a page that knows several addresses; `url` and `key` from one that does not.
		const wanted = Array.isArray(o.targets) && o.targets.length ? o.targets : [{ url: o.url, key: o.key }];
		const parsed = parseStreamTargets(wanted, { rtmps: can.rtmps });
		if (!parsed.ok) return parsed;
		const playlistId = o.playlistId;
		// Starting a playlist again replaces its own stream; the others are left alone.
		stopOne(playlistId);
		if (sending().length >= can.maxStreams) {
			return {
				ok: false,
				error: `This computer sends ${can.maxStreams} playlists at once at most, and ${can.maxStreams} are streaming. Stop one first.`,
			};
		}
		const size = streamPictureSize(o.width, o.height);
		const held: Job = {
			playlistId,
			targets: parsed.targets.map((t) => ({ ...t, error: null })),
			display: parsed.targets.map((t) => t.display).join(", "),
			size,
			state: "starting",
			startedAt: null,
			error: null,
			child: null,
			stderrTail: "",
			ending: false,
			liveTimer: null,
			behindSince: null,
			recording: false,
		};
		jobs.set(playlistId, held);
		log("live", `starting a stream to ${held.display}${sending().length > 1 ? ` (${sending().length} playlists streaming)` : ""}`);
		// The window is recorded at its own size: make it the picture's, or as near as the screen allows.
		const scale = Math.min(1, 1280 / size.width, 720 / size.height);
		const win = openPlayer(windowOpts, originOfSender(event), playlistId, {
			width: Math.round(size.width * scale),
			height: Math.round(size.height * scale),
		});
		if (!win) {
			jobs.delete(playlistId);
			return { ok: false, error: "Too many player windows are open. Close one, then try again." };
		}
		void beginCapture(win, held);
		return { ok: true };
	});
	ipcMain.handle("desktop:live-stop", (event, playlistId: unknown) => {
		if (!opts.trustedSender(event)) return false;
		stop(named(playlistId));
		return true;
	});

	ipcMain.on("desktop:live-chunk", (event, data: unknown) => {
		const held = jobOfPlayer(event);
		if (!held || held.ending) return;
		if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return;
		if (!held.child && !startChild(held)) {
			fail(held, "FFmpeg is not in this build of the app.");
			return;
		}
		const child = held.child;
		if (!child) return;
		const waiting = child.stdin.writableLength;
		if (waiting > MAX_WAITING_BYTES) {
			fail(held, "This stream could not keep up: the picture was piling up faster than it could be encoded and sent.");
			return;
		}
		if (waiting > BEHIND_BYTES) held.behindSince ??= Date.now();
		else held.behindSince = null;
		const bytes = data instanceof ArrayBuffer ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
		child.stdin.write(bytes);
	});
	ipcMain.on("desktop:live-capture-state", (event, state: unknown, detail: unknown) => {
		const held = jobOfPlayer(event);
		if (!held) return;
		if (state === "recording") {
			held.recording = true;
			log("live", `player window recording as ${typeof detail === "string" ? detail.slice(0, 80) : "unknown"}`);
			return;
		}
		if (held.ending) return;
		if (state === "failed") fail(held, typeof detail === "string" && detail ? detail.slice(0, 300) : "The player window could not be recorded.");
		// A recording stopped before this stream's own began is the last stream's, ending as asked.
		else if (state === "stopped" && held.recording) fail(held, "The player window stopped recording.");
	});
}

/** The editor's window closed: the players have nothing to follow, and a stream no one can stop should not run on. */
export function closePlayer(): void {
	stop();
	for (const win of [...players.values()]) if (!win.isDestroyed()) win.close();
}

/** The app is quitting: end every stream and FFmpeg with it. */
export function stopLive(): void {
	const children = [...jobs.values()].map((j) => j.child);
	stop();
	for (const child of children) if (child && child.exitCode === null) child.kill();
}
