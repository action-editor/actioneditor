/**
 * Captions on this computer: a page sends a media file to the app's local
 * server, FFmpeg takes the sound out of it, whisper.cpp writes the words with
 * their times (lib/desktop/node/whisper-run.ts), and the answer goes back as
 * the editor's transcript. The models are Whisper's multilingual ones: a
 * request may name the language (`?language=es`, when the editor knows the
 * voice), and otherwise whisper.cpp names the one it hears.
 *
 * The address carries no secret; the key does, and it is new on every launch
 * and handed only to the app's own two origins through the bridge. One file
 * at a time: a second request waits for the first.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { HardwarePlan } from "../../../lib/desktop/hardware-tier";
import { requestedLanguage, transcribeFile } from "../../../lib/desktop/node/whisper-run";
import { log } from "../log";
import { hardwareReport } from "./hardware";
import { programPath } from "./helpers";

/** The key the captions address asks for, new on every launch of the app. */
export const sttKey = randomBytes(24).toString("hex");

const WHISPER_REPO = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main";
/** Best first when the computer can take it; small and base ship with the app (scripts/desktop/fetch-core-models.mjs). */
const SIZES: HardwarePlan["whisperModel"][] = ["small", "base", "tiny"];

export interface SttSetup {
	whisperCli: string;
	ffmpeg: string;
	model: string;
	modelName: string;
}

/**
 * The programs and the model captions will use, or what is missing. The model
 * is the size the hardware plan names when its file is on this computer, and
 * otherwise the nearest smaller one that is.
 */
export async function sttSetup(modelFileFor: (url: string) => string | null): Promise<SttSetup | { error: string }> {
	const whisperCli = programPath("whisper", "whisper-cli");
	const ffmpeg = programPath("ffmpeg", "ffmpeg");
	if (!whisperCli) return { error: "the captions program is not in this build of the app" };
	if (!ffmpeg) return { error: "FFmpeg is not in this build of the app" };
	const wanted = (await hardwareReport()).plan.whisperModel;
	const order = [...SIZES.slice(SIZES.indexOf(wanted)), ...SIZES.slice(0, SIZES.indexOf(wanted)).reverse()];
	for (const size of order) {
		const model = modelFileFor(`${WHISPER_REPO}/ggml-${size}.bin`);
		if (model) return { whisperCli, ffmpeg, model, modelName: `whisper.cpp ${size}` };
	}
	return { error: "no captions model is on this computer" };
}

/** True when a request carries this launch's key (`Authorization: Bearer <key>`). */
export function hasLocalKey(req: IncomingMessage): boolean {
	return keyMatches(/^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "");
}

function keyMatches(given: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(sttKey);
	return a.length === b.length && timingSafeEqual(a, b);
}

let queue: Promise<unknown> = Promise.resolve();

function json(res: ServerResponse, status: number, cors: Record<string, string>, body: unknown): void {
	if (res.headersSent || res.destroyed) return;
	res.writeHead(status, { ...cors, "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(body));
}

/** POST /stt with the media file as the body and `Authorization: Bearer <key>`. */
export async function handleStt(
	req: IncomingMessage,
	res: ServerResponse,
	cors: Record<string, string>,
	modelFileFor: (url: string) => string | null,
): Promise<void> {
	if (req.method !== "POST") return json(res, 405, cors, { error: "POST only" });
	if (!hasLocalKey(req)) return json(res, 401, cors, { error: "wrong key" });
	const setup = await sttSetup(modelFileFor);
	if ("error" in setup) return json(res, 503, cors, { error: setup.error });

	const controller = new AbortController();
	res.on("close", () => {
		if (!res.writableEnded) controller.abort();
	});
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "action-editor-upload-"));
	const input = path.join(work, "media");
	try {
		await pipeline(req, fs.createWriteStream(input));
		if (fs.statSync(input).size === 0) return json(res, 400, cors, { error: "the request had no file" });
		const { plan } = await hardwareReport();
		const started = Date.now();
		const run = queue.then(() =>
			transcribeFile({
				input,
				model: setup.model,
				whisperCli: setup.whisperCli,
				ffmpeg: setup.ffmpeg,
				threads: plan.threads,
				useGpu: plan.useGpu,
				language: requestedLanguage(req.url),
				signal: controller.signal,
			}),
		);
		queue = run.catch(() => undefined);
		const out = await run;
		log("stt", `${out.words.length} words from ${out.durationSec ?? "?"} s of sound in ${((Date.now() - started) / 1000).toFixed(1)} s (${setup.modelName})`);
		json(res, 200, cors, {
			model: setup.modelName,
			language: out.language || null,
			text: out.text,
			words: out.words,
			duration_sec: out.durationSec,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (!controller.signal.aborted) log("stt", `failed: ${message}`);
		json(res, 500, cors, { error: message });
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}
