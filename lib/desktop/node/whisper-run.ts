/**
 * Captions with the native programs: FFmpeg turns any media file into the
 * sound whisper.cpp reads (16 kHz, one channel, WAV), whisper-cli writes its
 * full JSON, and the words come back with their times.
 *
 * Node only (child processes, files): the desktop app's main process uses it,
 * and so does the check that runs the real programs on each system
 * (scripts/desktop/check-transcribe.ts). Nothing here depends on Electron.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseWhisperJson, type WhisperTranscript } from "../whisper-json";

export interface TranscribeFileOptions {
	/** The media file to caption: anything FFmpeg reads. */
	input: string;
	/** The whisper.cpp model file (ggml-*.bin). */
	model: string;
	whisperCli: string;
	/** Absent only when the input is already 16 kHz mono WAV. */
	ffmpeg: string | null;
	threads: number;
	useGpu: boolean;
	/** Two-letter language the speech is in, or "auto" (the default) for whisper.cpp to say which it hears. */
	language?: string;
	signal?: AbortSignal;
	/** 0 to 1, read from whisper's own progress lines. */
	onProgress?: (fraction: number) => void;
}

/** The language a captions request names (`/stt?language=pt-BR` is "pt"), or "auto". */
export function requestedLanguage(url: string | undefined): string {
	const given = new URL(url ?? "/", "http://local").searchParams.get("language") ?? "";
	const code = given.trim().toLowerCase().split(/[-_]/)[0];
	return /^[a-z]{2,3}$/.test(code) ? code : "auto";
}

/** Run one program to its end; rejects with its last lines when it fails, and with "Stopped" when cancelled. */
export function runProgram(
	program: string,
	args: string[],
	opts: { signal?: AbortSignal; onStderr?: (text: string) => void; env?: NodeJS.ProcessEnv },
): Promise<void> {
	return new Promise((resolve, reject) => {
		if (opts.signal?.aborted) {
			reject(new Error("Stopped"));
			return;
		}
		const child = spawn(program, args, { cwd: path.dirname(program), stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: opts.env });
		let tail = "";
		const onAbort = () => child.kill();
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		child.stderr?.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			tail = (tail + text).slice(-1500);
			opts.onStderr?.(text);
		});
		child.once("error", (err) => {
			opts.signal?.removeEventListener("abort", onAbort);
			reject(err);
		});
		child.once("exit", (code) => {
			opts.signal?.removeEventListener("abort", onAbort);
			if (opts.signal?.aborted) reject(new Error("Stopped"));
			else if (code === 0) resolve();
			else reject(new Error(`${path.basename(program)} stopped with code ${code}: ${tail.trim().split("\n").slice(-3).join(" | ")}`));
		});
	});
}

/** Caption one file. Temporary files are removed whatever happens. */
export async function transcribeFile(options: TranscribeFileOptions): Promise<WhisperTranscript & { durationSec: number | null }> {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "action-editor-stt-"));
	try {
		let wav = options.input;
		if (options.ffmpeg) {
			wav = path.join(work, "audio.wav");
			await runProgram(
				options.ffmpeg,
				["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", options.input, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav],
				{ signal: options.signal },
			);
		}
		// 44-byte header, then 2 bytes a sample at 16,000 samples a second.
		const bytes = fs.statSync(wav).size;
		const durationSec = options.ffmpeg && bytes > 44 ? Math.round(((bytes - 44) / 32000) * 1000) / 1000 : null;

		const outBase = path.join(work, "out");
		await runProgram(
			options.whisperCli,
			[
				"--model", options.model,
				"--file", wav,
				"--output-json-full",
				"--output-file", outBase,
				"--threads", String(Math.max(1, options.threads)),
				"--language", options.language || "auto",
				"--print-progress",
				...(options.useGpu ? [] : ["--no-gpu"]),
			],
			{
				signal: options.signal,
				onStderr: (text) => {
					const m = /progress\s*=\s*(\d+)%/.exec(text);
					if (m) options.onProgress?.(Math.min(1, Number(m[1]) / 100));
				},
			},
		);
		// The bytes, not text: a character whisper.cpp split across two tokens is joined back.
		const transcript = parseWhisperJson(new Uint8Array(fs.readFileSync(`${outBase}.json`)));
		return { ...transcript, durationSec };
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
}
