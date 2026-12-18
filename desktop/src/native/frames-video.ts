/**
 * Frames to an MP4 with the app's own FFmpeg and the H.264 encoder this
 * computer has (detectH264Encoder: the graphics card's, else Cisco's
 * OpenH264). Local AI's built-in video graphs end in one PNG per frame
 * (lib/desktop/comfy/wan-builtin.ts), so the clip is made here, the same way
 * on every system and ComfyUI version.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { h264EncodeArgs } from "../../../lib/desktop/node/media-operations";
import { detectH264Encoder } from "./h264";
import { ffmpegProgram } from "./openh264";

/**
 * `pattern` is a printf pattern of numbered frames, e.g. dir/%08d.png. With
 * `audio` (Talking video), that sound is the clip's track, AAC, cut to the frames.
 */
export async function framesToMp4(pattern: string, fps: number, out: string, size: { width: number; height: number }, audio?: string): Promise<void> {
	const ffmpeg = ffmpegProgram();
	if (!ffmpeg) throw new Error("This app has no FFmpeg to make the video.");
	const encoder = detectH264Encoder(ffmpeg);
	if (!encoder) throw new Error("This computer has no H.264 encoder for the video.");
	// About 0.15 bit per pixel per frame (Wan's frames are small), at least 4 Mb/s.
	const bitrate = `${Math.max(4, Math.round((size.width * size.height * fps * 0.15) / 1e6))}M`;
	const args = ["-hide_banner", "-loglevel", "error", "-y", "-framerate", String(fps), "-i", pattern];
	if (audio) args.push("-i", audio, "-map", "0:v:0", "-map", "1:a:0");
	args.push("-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", ...h264EncodeArgs(encoder, bitrate));
	args.push(...(audio ? ["-c:a", "aac", "-b:a", "160k", "-shortest"] : ["-an"]), "-movflags", "+faststart", out);
	await runFfmpeg(ffmpeg, args, out);
}

/**
 * Any speech FFmpeg reads (WAV, MP3, WebM, M4A) as 16 kHz mono 16-bit WAV:
 * what wav2vec2 hears, a file ComfyUI's LoadAudio lists, and a header
 * wavSeconds reads.
 */
export async function speechToWav(input: string, out: string): Promise<void> {
	const ffmpeg = ffmpegProgram();
	if (!ffmpeg) throw new Error("This app has no FFmpeg to read the speech.");
	await runFfmpeg(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", out], out);
}

async function runFfmpeg(ffmpeg: NonNullable<ReturnType<typeof ffmpegProgram>>, args: string[], out: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const child = spawn(ffmpeg.file, args, { cwd: path.dirname(out), stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: ffmpeg.env });
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr = (stderr + String(d)).slice(-8000);
		});
		const timer = setTimeout(() => child.kill(), 10 * 60_000);
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error(`FFmpeg stopped (${code ?? "killed"}): ${stderr.trim().split("\n").slice(-3).join(" ")}`));
		});
	});
}
