/**
 * The H.264 encoder this computer's FFmpeg can use, worked out once per way
 * of starting FFmpeg and shared by the conversions (media.ts) and stream-out
 * (live.ts).
 *
 * The system's own encoder comes first (VideoToolbox on a Mac, Media
 * Foundation on Windows), since Apple or Microsoft holds its patent licence;
 * Cisco's OpenH264, downloaded onto this computer (openh264.ts), is the last
 * resort. Being listed by `ffmpeg -encoders` is not enough: Windows "N"
 * editions have no Media Foundation, and libopenh264 is only a stand-in until
 * Cisco's file is here, so each listed encoder makes two frames before it is
 * chosen.
 */
import { spawnSync } from "node:child_process";
import { chooseH264Encoder, type H264Encoder, h264ProbeArgs } from "../../../lib/desktop/node/media-operations";
import { type FfmpegProgram, ffmpegProgramKey } from "../../../lib/desktop/node/openh264";
import { log } from "../log";

const chosen = new Map<string, H264Encoder | null>();

export function detectH264Encoder(ffmpeg: FfmpegProgram): H264Encoder | null {
	const key = ffmpegProgramKey(ffmpeg);
	const known = chosen.get(key);
	if (known !== undefined) return known;
	const run = (args: string[]) => spawnSync(ffmpeg.file, args, { encoding: "utf8", timeout: 30_000, windowsHide: true, env: ffmpeg.env });
	const listed = run(["-hide_banner", "-encoders"]);
	const encoder = chooseH264Encoder(`${listed.stdout ?? ""}`, (candidate) => {
		const probe = run(h264ProbeArgs(candidate));
		if (probe.status === 0) return true;
		log("media", `H.264 encoder ${candidate} is in this build but did not work here: ${`${probe.stderr ?? probe.error ?? ""}`.trim().slice(0, 200)}`);
		return false;
	});
	chosen.set(key, encoder);
	log("media", `H.264 encoder: ${encoder ?? "none that works on this computer"}`);
	return encoder;
}

/** Forget every choice: Cisco's codec was added or removed. */
export function forgetH264Encoders(): void {
	chosen.clear();
}
