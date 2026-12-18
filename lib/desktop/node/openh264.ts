/**
 * Cisco's OpenH264 binary for the desktop app on Windows and Linux.
 *
 * The app's FFmpeg there holds no H.264 encoder of its own: its libopenh264 is
 * linked to a stand-in (scripts/desktop/ffmpeg-lgpl), because OpenH264 built by
 * anyone but Cisco carries no patent licence. Cisco's licence covers its own
 * binary only when it is downloaded to the user's computer on its own, the
 * user can turn it off and on again, and the place where they do says
 * OPENH264_CREDIT. desktop/src/native/openh264.ts does the download; this file
 * is what it decides with, kept free of Electron so tests can run it.
 *
 * On a Mac nothing is downloaded: VideoToolbox, Apple's own encoder, is used.
 * On Windows the download happens only where Media Foundation (Microsoft's
 * encoder) does not work, such as Windows "N" editions.
 */
import path from "node:path";
import type { H264Encoder } from "./media-operations";

export const OPENH264_VERSION = "2.6.0";
/** Cisco's licence requires these words where the user turns the codec on and off. */
export const OPENH264_CREDIT = "OpenH264 Video Codec provided by Cisco Systems, Inc.";
export const OPENH264_LICENSE_URL = "https://www.openh264.org/BINARY_LICENSE.txt";

export interface OpenH264Binary {
	/** Cisco's own address for the file: the download must come from Cisco. */
	url: string;
	/** sha256 of the .bz2 as served, checked before it is unpacked. */
	bz2Sha256: string;
	/** sha256 of the unpacked library; its MD5 matched Cisco's signed list (2026-11-24). */
	sha256: string;
	/** The name FFmpeg looks for: the stand-in's name. */
	file: string;
}

export const OPENH264_BINARIES: Readonly<Record<string, OpenH264Binary>> = {
	"linux-x64": {
		url: "https://ciscobinary.openh264.org/libopenh264-2.6.0-linux64.8.so.bz2",
		bz2Sha256: "27ab53323c110b76214c1c72222f459d17febbcd1e252136cadc292b0308d75b",
		sha256: "2f0cde7c6a6abcf5cae76942894ea42897fa677bce4ed6c91a24dd1b041d5f04",
		file: "libopenh264.so.8",
	},
	"win32-x64": {
		url: "https://ciscobinary.openh264.org/openh264-2.6.0-win64.dll.bz2",
		bz2Sha256: "dab5f2a872777f9a58b69bfa9fbcf20d9f82f2d6ec91383fd70bff49bd34ac9f",
		sha256: "2076cb5675ec6c1a4c70e7a2a322552f547b6eeed649d6dfcd9e02a543b24691",
		file: "openh264-8.dll",
	},
};

export function openH264BinaryFor(platform: string, arch: string): OpenH264Binary | null {
	return OPENH264_BINARIES[`${platform}-${arch}`] ?? null;
}

/**
 * Whether to download Cisco's binary now: only where one is published for
 * this system, the user has not turned it off, it is not already here, and
 * the system's own encoder does not work (h264_mf on Windows; Linux has none).
 */
export function shouldFetchOpenH264(opts: {
	binary: OpenH264Binary | null;
	enabled: boolean;
	installed: boolean;
	/** What works with the stand-in only: null, or the system's own encoder. */
	encoderWithoutCodec: H264Encoder | null;
}): boolean {
	if (!opts.binary || !opts.enabled || opts.installed) return false;
	return opts.encoderWithoutCodec === null || opts.encoderWithoutCodec === "libopenh264";
}

/** How to start FFmpeg: the program, and the environment when it differs from the app's. */
export interface FfmpegProgram {
	file: string;
	env?: NodeJS.ProcessEnv;
}

/**
 * FFmpeg started so that it loads Cisco's library from `codecDir` instead of
 * the stand-in beside it.
 *
 * Linux: LD_LIBRARY_PATH is searched before the program's RUNPATH ($ORIGIN,
 * where the stand-in is). Windows: a program's own folder always comes first,
 * so the app runs a copy of ffmpeg.exe kept in `codecDir` beside Cisco's DLL.
 */
export function ffmpegWithCodec(opts: {
	platform: string;
	bundled: string;
	codecDir: string;
	env: NodeJS.ProcessEnv;
}): FfmpegProgram {
	if (opts.platform === "win32") return { file: path.join(opts.codecDir, "ffmpeg.exe") };
	const before = opts.env.LD_LIBRARY_PATH;
	return {
		file: opts.bundled,
		env: { ...opts.env, LD_LIBRARY_PATH: before ? `${opts.codecDir}:${before}` : opts.codecDir },
	};
}

/** A key for one way of starting FFmpeg, so a choice made for one is not used for another. */
export function ffmpegProgramKey(program: FfmpegProgram): string {
	return `${program.file}\n${program.env?.LD_LIBRARY_PATH ?? ""}`;
}
