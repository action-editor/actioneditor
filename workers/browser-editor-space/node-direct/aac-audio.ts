/**
 * A video the Space's Chromium exports carries its sound as Opus: Chromium has
 * no AAC encoder. Opus in an MP4 plays in browsers and VLC, but QuickTime,
 * iPhones and some upload pages refuse it. Before a video leaves the Space, its
 * audio is re-encoded to AAC with the image's own FFmpeg (the LGPL server build,
 * native `aac` encoder); the picture is copied untouched.
 *
 * Nothing is lost when FFmpeg is missing or fails: the file goes back as it was
 * and the reason is logged.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Containers whose audio is converted. WebM keeps Opus: that is its own codec. */
const CONVERTED = new Set([".mp4", ".mov", ".m4v"]);
/** Audio every player of an MP4 takes, left as it is. */
const KEPT = new Set(["aac", "mp3", "alac", "ac3", "eac3"]);

function run(cmd: string, args: string[], timeoutMs: number): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) reject(new Error(`${path.basename(cmd)}: ${(stderr || err.message).toString().trim().split("\n").slice(-3).join(" ")}`));
			else resolve(stdout.toString());
		});
	});
}

export interface AacOptions {
	ffmpeg?: string;
	ffprobe?: string;
	/** Audio bitrate for the AAC track. */
	bitrate?: string;
	timeoutMs?: number;
	log?: (line: string) => void;
}

export type AacResult = { converted: true; from: string } | { converted: false; reason: string };

/** The codecs of a file's audio streams, in order (empty when it has none). */
export async function audioCodecs(file: string, opts: AacOptions = {}): Promise<string[]> {
	const out = await run(opts.ffprobe ?? process.env.FFPROBE ?? "ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_name", "-of", "csv=p=0", file], 60_000);
	return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

/**
 * Re-encodes the audio of `file` to AAC in place when it is an MP4/MOV whose
 * sound is not already something every player takes. Video and every other
 * stream are copied.
 */
export async function ensureAacAudio(file: string, opts: AacOptions = {}): Promise<AacResult> {
	if (!CONVERTED.has(path.extname(file).toLowerCase())) return { converted: false, reason: "not an MP4 or MOV" };
	let codecs: string[];
	try {
		codecs = await audioCodecs(file, opts);
	} catch (e) {
		const reason = `could not read the audio (${(e as Error).message})`;
		opts.log?.(`aac: ${reason}; sent as it is`);
		return { converted: false, reason };
	}
	if (codecs.length === 0) return { converted: false, reason: "no audio" };
	if (codecs.every((c) => KEPT.has(c))) return { converted: false, reason: `already ${codecs.join(", ")}` };
	const tmp = `${file}.aac${path.extname(file)}`;
	try {
		await run(
			opts.ffmpeg ?? process.env.FFMPEG ?? "ffmpeg",
			["-hide_banner", "-nostdin", "-y", "-i", file, "-map", "0", "-c", "copy", "-c:a", "aac", "-b:a", opts.bitrate ?? "192k", "-movflags", "+faststart", tmp],
			opts.timeoutMs ?? 10 * 60_000,
		);
		fs.renameSync(tmp, file);
		opts.log?.(`aac: audio ${codecs.join(", ")} → aac`);
		return { converted: true, from: codecs.join(", ") };
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		const reason = `conversion failed (${(e as Error).message})`;
		opts.log?.(`aac: ${reason}; sent as it is`);
		return { converted: false, reason };
	}
}
