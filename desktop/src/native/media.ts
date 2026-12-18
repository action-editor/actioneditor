/**
 * Conversions FFmpeg does on this computer for the editor: a page sends a
 * file to `/media/<operation>` and gets the converted file back.
 *
 * The operations and their arguments are fixed (lib/desktop/node/media-operations.ts).
 * A page never supplies an FFmpeg argument or a path: the input is the
 * request's body, written to a folder made for that request, and the output
 * is read from the same folder.
 *
 * Joining pieces takes several requests, since each carries one file:
 *   POST /media/join/<id>/add      one piece, in order
 *   POST /media/join/<id>/finish   ?format=mp4|webm → the joined file
 * The pieces wait in a folder of their own, removed when the join finishes
 * or half an hour after the last piece arrived.
 *
 * Encoding an export's frames is a session too (`/media/encode/<id>/…`,
 * lib/desktop/node/media-operations.ts): one FFmpeg reads raw frames on its
 * input and writes H.264 on its output, which each answer carries back.
 */
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
	availableMediaOperations,
	ENCODE_MAX_BATCH_BYTES,
	ENCODE_MAX_BATCH_FRAMES,
	type EncodeSessionParams,
	encodeSessionArgs,
	isEncodeId,
	isJoinId,
	JOIN_MAX_SEGMENTS,
	parseEncodeParams,
	joinFormat,
	joinListText,
	joinSegmentName,
	planMediaOperation,
} from "../../../lib/desktop/node/media-operations";
import type { FfmpegProgram } from "../../../lib/desktop/node/openh264";
import { runProgram } from "../../../lib/desktop/node/whisper-run";
import { log } from "../log";
import { detectH264Encoder } from "./h264";
import { ffmpegProgram } from "./openh264";
import { hasLocalKey } from "./stt";

/** The operations this computer can do, for the bridge. "join" needs no encoder: it copies. */
export async function mediaOperations(): Promise<string[]> {
	const ffmpeg = ffmpegProgram();
	if (!ffmpeg) return [];
	const encoder = detectH264Encoder(ffmpeg);
	return [...availableMediaOperations(encoder), "join", ...(encoder ? ["encode"] : [])];
}

interface EncodeSession {
	proc: ChildProcess;
	params: EncodeSessionParams;
	/** H.264 written since the last answer. */
	out: Buffer[];
	error: string;
	exited: Promise<number | null>;
	timer: NodeJS.Timeout;
	busy: boolean;
	frames: number;
	started: number;
	encoder: string;
}
const encodes = new Map<string, EncodeSession>();
/** A session nobody sends to for this long is stopped (the page closed mid-export). */
const ENCODE_IDLE_MS = 2 * 60 * 1000;
/** At most this many at once: each holds an FFmpeg and its frames. */
const ENCODE_MAX_SESSIONS = 2;

function dropEncode(id: string): void {
	const session = encodes.get(id);
	if (!session) return;
	clearTimeout(session.timer);
	encodes.delete(id);
	if (session.proc.exitCode === null) session.proc.kill("SIGKILL");
}

function touchEncode(id: string, session: EncodeSession): void {
	clearTimeout(session.timer);
	session.timer = setTimeout(() => dropEncode(id), ENCODE_IDLE_MS);
}

function sendBytes(res: ServerResponse, cors: Record<string, string>, chunks: Buffer[], extra: Record<string, string> = {}): void {
	const body = Buffer.concat(chunks);
	res.writeHead(200, { ...cors, ...extra, "content-type": "application/octet-stream", "content-length": String(body.length), "cache-control": "no-store" });
	res.end(body);
}

/** Write to FFmpeg's input, waiting when its pipe is full. */
function writeInput(proc: ChildProcess, chunk: Buffer): Promise<void> {
	return new Promise((resolve, reject) => {
		const stdin = proc.stdin;
		if (!stdin || stdin.destroyed) return reject(new Error("FFmpeg stopped taking frames"));
		if (stdin.write(chunk)) return resolve();
		const done = () => {
			stdin.off("drain", done);
			stdin.off("error", fail);
			resolve();
		};
		const fail = (err: Error) => {
			stdin.off("drain", done);
			reject(err);
		};
		stdin.once("drain", done);
		stdin.once("error", fail);
	});
}

async function handleEncode(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>, ffmpeg: FfmpegProgram, parts: string[], query: URLSearchParams): Promise<void> {
	const [id, step] = parts;
	if (!isEncodeId(id) || parts.length !== 2) return refuse(res, 404, cors, "no such encode");
	if (step === "open") {
		if (encodes.has(id)) return refuse(res, 409, cors, "that encode is already open");
		if (encodes.size >= ENCODE_MAX_SESSIONS) return refuse(res, 429, cors, "two exports are already encoding on this computer");
		const params = parseEncodeParams(query);
		if (!params) return refuse(res, 400, cors, "the size, frame rate or bitrate is not usable");
		const encoder = detectH264Encoder(ffmpeg);
		if (!encoder) return refuse(res, 503, cors, "this computer has no H.264 encoder");
		const proc = spawn(ffmpeg.file, encodeSessionArgs(encoder, params), { env: ffmpeg.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
		const session: EncodeSession = {
			proc,
			params,
			out: [],
			error: "",
			exited: new Promise((resolve) => proc.on("close", (code) => resolve(code))),
			timer: setTimeout(() => dropEncode(id), ENCODE_IDLE_MS),
			busy: false,
			frames: 0,
			started: Date.now(),
			encoder,
		};
		proc.stdout?.on("data", (chunk: Buffer) => session.out.push(chunk));
		proc.stderr?.on("data", (chunk: Buffer) => {
			session.error = `${session.error}${chunk}`.slice(-2000);
		});
		proc.on("error", (err) => {
			session.error = err.message;
		});
		proc.stdin?.on("error", () => {});
		encodes.set(id, session);
		res.writeHead(200, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
		res.end(JSON.stringify({ ok: true, encoder }));
		return;
	}
	const session = encodes.get(id);
	if (!session) return refuse(res, 404, cors, "no such encode");
	if (step === "cancel") {
		dropEncode(id);
		res.writeHead(204, cors);
		res.end();
		return;
	}
	if (session.busy) return refuse(res, 409, cors, "the frames of an encode are sent one request at a time");
	session.busy = true;
	touchEncode(id, session);
	try {
		if (step === "frames") {
			const count = Number(query.get("count"));
			const frameBytes = session.params.width * session.params.height * 4;
			if (!Number.isInteger(count) || count < 1 || count > ENCODE_MAX_BATCH_FRAMES || count * frameBytes > ENCODE_MAX_BATCH_BYTES) {
				return refuse(res, 400, cors, "too many frames in one request");
			}
			let received = 0;
			for await (const chunk of req as AsyncIterable<Buffer>) {
				received += chunk.length;
				if (received > count * frameBytes) {
					dropEncode(id);
					return refuse(res, 400, cors, "more bytes than the frames named");
				}
				await writeInput(session.proc, chunk);
			}
			if (received !== count * frameBytes) {
				dropEncode(id);
				return refuse(res, 400, cors, "a frame was cut short");
			}
			session.frames += count;
			if (session.proc.exitCode !== null) {
				const why = session.error.trim() || `FFmpeg stopped (${session.proc.exitCode})`;
				dropEncode(id);
				return refuse(res, 500, cors, why);
			}
			const out = session.out.splice(0);
			return sendBytes(res, cors, out);
		}
		if (step === "finish") {
			session.proc.stdin?.end();
			const code = await session.exited;
			const out = session.out.splice(0);
			const seconds = (Date.now() - session.started) / 1000;
			const { width, height } = session.params;
			dropEncode(id);
			if (code !== 0) return refuse(res, 500, cors, session.error.trim() || `FFmpeg stopped (${code})`);
			log("media", `encode: ${session.frames} frames ${width}x${height} with ${session.encoder}, ${seconds.toFixed(1)} s`);
			return sendBytes(res, cors, out);
		}
		return refuse(res, 404, cors, "no such encode step");
	} catch (err) {
		dropEncode(id);
		return refuse(res, 500, cors, err instanceof Error ? err.message : String(err));
	} finally {
		session.busy = false;
	}
}

function refuse(res: ServerResponse, status: number, cors: Record<string, string>, error: string): void {
	if (res.headersSent || res.destroyed) return;
	res.writeHead(status, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify({ error }));
}

async function sendOutput(res: ServerResponse, cors: Record<string, string>, file: string, type: string): Promise<void> {
	const size = fs.statSync(file).size;
	res.writeHead(200, { ...cors, "content-type": type, "content-length": String(size), "cache-control": "no-store" });
	await pipeline(fs.createReadStream(file), res);
}

interface Join {
	dir: string;
	count: number;
	timer: NodeJS.Timeout;
	busy: boolean;
}
const joins = new Map<string, Join>();
const JOIN_IDLE_MS = 30 * 60 * 1000;

function dropJoin(id: string): void {
	const join = joins.get(id);
	if (!join) return;
	clearTimeout(join.timer);
	joins.delete(id);
	fs.rmSync(join.dir, { recursive: true, force: true });
}

async function handleJoin(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>, ffmpeg: FfmpegProgram, parts: string[], query: URLSearchParams): Promise<void> {
	const [id, step] = parts;
	if (!isJoinId(id) || parts.length !== 2) return refuse(res, 404, cors, "no such join");
	const format = joinFormat(query.get("format"));
	if (step === "add") {
		let join = joins.get(id);
		if (!join) {
			join = { dir: fs.mkdtempSync(path.join(os.tmpdir(), "action-editor-join-")), count: 0, timer: setTimeout(() => dropJoin(id), JOIN_IDLE_MS), busy: false };
			joins.set(id, join);
		}
		if (join.busy) return refuse(res, 409, cors, "the pieces of a join are sent one at a time");
		if (join.count >= JOIN_MAX_SEGMENTS) return refuse(res, 413, cors, "too many pieces");
		clearTimeout(join.timer);
		join.timer = setTimeout(() => dropJoin(id), JOIN_IDLE_MS);
		join.busy = true;
		const file = path.join(join.dir, joinSegmentName(join.count, format));
		try {
			await pipeline(req, fs.createWriteStream(file));
			if (fs.statSync(file).size === 0) {
				fs.rmSync(file, { force: true });
				return refuse(res, 400, cors, "the request had no file");
			}
			join.count++;
			res.writeHead(200, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
			res.end(JSON.stringify({ pieces: join.count }));
		} catch (err) {
			dropJoin(id);
			refuse(res, 500, cors, err instanceof Error ? err.message : String(err));
		} finally {
			join.busy = false;
		}
		return;
	}
	if (step === "finish") {
		const join = joins.get(id);
		if (!join || join.busy || join.count === 0) return refuse(res, 404, cors, "no pieces were sent for this join");
		join.busy = true;
		const controller = new AbortController();
		res.on("close", () => {
			if (!res.writableEnded) controller.abort();
		});
		try {
			// Every name in the list is one this app wrote; the pieces are copied, not encoded again.
			fs.writeFileSync(path.join(join.dir, "list.txt"), joinListText(join.count, format));
			const output = path.join(join.dir, `out.${format}`);
			const started = Date.now();
			await runProgram(ffmpeg.file, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", path.join(join.dir, "list.txt"), "-c", "copy", output], {
				signal: controller.signal,
			});
			log("media", `join: ${join.count} pieces, ${fs.statSync(output).size} bytes, ${((Date.now() - started) / 1000).toFixed(1)} s`);
			await sendOutput(res, cors, output, format === "webm" ? "video/webm" : "video/mp4");
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (!controller.signal.aborted) log("media", `join failed: ${message}`);
			refuse(res, 500, cors, message);
		} finally {
			dropJoin(id);
		}
		return;
	}
	refuse(res, 404, cors, "no such join step");
}

/** POST /media/<operation> with the file as the body and `Authorization: Bearer <key>`. */
export async function handleMedia(req: IncomingMessage, res: ServerResponse, cors: Record<string, string>, name: string, query: URLSearchParams): Promise<void> {
	if (req.method !== "POST") return refuse(res, 405, cors, "POST only");
	if (!hasLocalKey(req)) return refuse(res, 401, cors, "wrong key");
	const ffmpeg = ffmpegProgram();
	if (!ffmpeg) return refuse(res, 503, cors, "FFmpeg is not in this build of the app");
	if (name.startsWith("join/")) return handleJoin(req, res, cors, ffmpeg, name.split("/").slice(1), query);
	if (name.startsWith("encode/")) return handleEncode(req, res, cors, ffmpeg, name.split("/").slice(1), query);

	const plan = planMediaOperation(name, detectH264Encoder(ffmpeg), query);
	// One answer for an unknown name, a value that is not usable, and an encoder this build lacks.
	if (!plan) return refuse(res, 404, cors, "this computer cannot do that conversion");

	const controller = new AbortController();
	res.on("close", () => {
		if (!res.writableEnded) controller.abort();
	});
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "action-editor-media-"));
	const input = path.join(work, "in");
	const output = path.join(work, plan.output);
	try {
		await pipeline(req, fs.createWriteStream(input));
		if (fs.statSync(input).size === 0) return refuse(res, 400, cors, "the request had no file");
		const started = Date.now();
		await runProgram(ffmpeg.file, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...plan.before, "-i", input, ...plan.after, output], {
			signal: controller.signal,
			env: ffmpeg.env,
		});
		const size = fs.statSync(output).size;
		if (size === 0) return refuse(res, 500, cors, "FFmpeg wrote an empty file");
		log("media", `${name}: ${fs.statSync(input).size} bytes in, ${size} out, ${((Date.now() - started) / 1000).toFixed(1)} s`);
		await sendOutput(res, cors, output, plan.type);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (!controller.signal.aborted) log("media", `${name} failed: ${message}`);
		refuse(res, 500, cors, message);
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}
