/**
 * Cisco's OpenH264 on this computer (Windows and Linux): downloaded from
 * Cisco in the background when the system has no H.264 encoder of its own,
 * kept in the app's data folder, and turned off or on again from the Help
 * menu, which shows OPENH264_CREDIT as Cisco's licence asks.
 *
 * What is decided and why is in lib/desktop/node/openh264.ts. Everything
 * that starts FFmpeg to make H.264 asks ffmpegProgram() how to start it.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, net } from "electron";
import Bunzip from "seek-bzip";
import {
	type FfmpegProgram,
	ffmpegWithCodec,
	OPENH264_CREDIT,
	OPENH264_VERSION,
	openH264BinaryFor,
	shouldFetchOpenH264,
} from "../../../lib/desktop/node/openh264";
import { log } from "../log";
import { detectH264Encoder, forgetH264Encoders } from "./h264";
import { programPath } from "./helpers";

const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const binary = openH264BinaryFor(process.platform, process.arch);

const codecsDir = () => path.join(app.getPath("userData"), "codecs");
const codecDir = () => path.join(codecsDir(), `openh264-${OPENH264_VERSION}`);
const stateFile = () => path.join(codecsDir(), "openh264.json");

/** On unless the user turned it off. */
function readEnabled(): boolean {
	try {
		return JSON.parse(fs.readFileSync(stateFile(), "utf8")).enabled !== false;
	} catch {
		return true;
	}
}

function installed(): boolean {
	return !!binary && fs.existsSync(path.join(codecDir(), binary.file));
}

/** Windows: the copy of ffmpeg.exe beside Cisco's DLL, made again whenever the app's own changes. */
function windowsCopyReady(bundled: string): boolean {
	const copy = path.join(codecDir(), "ffmpeg.exe");
	const stamp = path.join(codecDir(), "ffmpeg.exe.source");
	const stat = fs.statSync(bundled);
	const want = `${stat.size} ${Math.round(stat.mtimeMs)}`;
	try {
		if (fs.existsSync(copy) && fs.readFileSync(stamp, "utf8").trim() === want) return true;
		fs.copyFileSync(bundled, `${copy}.partial`);
		fs.renameSync(`${copy}.partial`, copy);
		fs.writeFileSync(stamp, `${want}\n`);
		return true;
	} catch (err) {
		log("media", `could not copy FFmpeg beside OpenH264: ${err instanceof Error ? err.message : String(err)}`);
		return false;
	}
}

/**
 * Whether FFmpeg starts with Cisco's library in place of the stand-in. Cisco's
 * Linux build needs glibc 2.34; on an older system FFmpeg would not start at
 * all with it, so it is checked once per launch and left out when it fails.
 */
let codecStarts: boolean | null = null;

function codecProgram(bundled: string): FfmpegProgram | null {
	if (!binary || !readEnabled() || !installed()) return null;
	if (process.platform === "win32" && !windowsCopyReady(bundled)) return null;
	const program = ffmpegWithCodec({ platform: process.platform, bundled, codecDir: codecDir(), env: process.env });
	if (codecStarts === null) {
		const res = spawnSync(program.file, ["-hide_banner", "-version"], { encoding: "utf8", timeout: 30_000, windowsHide: true, env: program.env });
		codecStarts = res.status === 0;
		if (!codecStarts) {
			log("media", `FFmpeg does not start with OpenH264 ${OPENH264_VERSION} on this computer, so it is not used: ${`${res.stderr ?? res.error ?? ""}`.trim().slice(0, 300)}`);
		}
	}
	return codecStarts ? program : null;
}

/** How to start FFmpeg for anything that may make H.264; null when the app has no FFmpeg. */
export function ffmpegProgram(): FfmpegProgram | null {
	const bundled = programPath("ffmpeg", "ffmpeg");
	if (!bundled) return null;
	return codecProgram(bundled) ?? { file: bundled };
}

async function download(): Promise<Buffer> {
	if (!binary) throw new Error("no OpenH264 binary for this system");
	const res = await net.fetch(binary.url, { cache: "no-store" });
	if (!res.ok) throw new Error(`${binary.url}: ${res.status} ${res.statusText}`);
	const packed = Buffer.from(await res.arrayBuffer());
	if (packed.length > MAX_DOWNLOAD_BYTES) throw new Error(`${binary.url}: ${packed.length} bytes is more than expected`);
	const packedSum = createHash("sha256").update(packed).digest("hex");
	if (packedSum !== binary.bz2Sha256) throw new Error(`${binary.url}: checksum ${packedSum} is not the pinned ${binary.bz2Sha256}`);
	const unpacked: Buffer = Bunzip.decode(packed);
	const sum = createHash("sha256").update(unpacked).digest("hex");
	if (sum !== binary.sha256) throw new Error(`unpacked OpenH264: checksum ${sum} is not the pinned ${binary.sha256}`);
	return unpacked;
}

let fetching: Promise<void> | null = null;

/** Remove Cisco's file. On Windows a running export holds the copied ffmpeg.exe open: then it goes at the next launch. */
function removeCodec(): void {
	try {
		fs.rmSync(codecDir(), { recursive: true, force: true });
	} catch (err) {
		log("media", `OpenH264 will be removed at the next launch (${err instanceof Error ? err.message : String(err)})`);
	}
}

/**
 * Download Cisco's binary when this computer needs it (see shouldFetchOpenH264).
 * Runs in the background after start-up; a failure is logged and tried again
 * at the next launch.
 */
export function ensureOpenH264(): Promise<void> {
	if (fetching) return fetching;
	fetching = (async () => {
		const bundled = programPath("ffmpeg", "ffmpeg");
		if (!binary || !bundled) return;
		const enabled = readEnabled();
		if (!enabled) {
			if (fs.existsSync(codecDir())) removeCodec();
			return;
		}
		const have = installed();
		if (have) return;
		const encoderWithoutCodec = detectH264Encoder({ file: bundled });
		if (!shouldFetchOpenH264({ binary, enabled, installed: have, encoderWithoutCodec })) return;
		log("media", `downloading OpenH264 ${OPENH264_VERSION} from Cisco (${binary.url})`);
		try {
			const library = await download();
			// Turned off while it downloaded: keep nothing.
			if (!readEnabled()) return;
			fs.mkdirSync(codecDir(), { recursive: true });
			const dest = path.join(codecDir(), binary.file);
			fs.writeFileSync(`${dest}.partial`, library, { mode: 0o755 });
			fs.renameSync(`${dest}.partial`, dest);
			codecStarts = null;
			forgetH264Encoders();
			log("media", `${OPENH264_CREDIT} Installed in ${codecDir()}`);
		} catch (err) {
			log("media", `OpenH264 download failed, will try at the next launch: ${err instanceof Error ? err.message : String(err)}`);
		}
	})().finally(() => {
		fetching = null;
	});
	return fetching;
}

/** For the Help menu: shown only where Cisco publishes a binary for this system. */
export function openH264Status(): { applies: boolean; enabled: boolean; installed: boolean } {
	return { applies: !!binary, enabled: readEnabled(), installed: installed() };
}

/** The user's switch. Off removes Cisco's file; on downloads it again when this computer needs it. */
export async function setOpenH264Enabled(enabled: boolean): Promise<void> {
	fs.mkdirSync(codecsDir(), { recursive: true });
	fs.writeFileSync(stateFile(), `${JSON.stringify({ enabled })}\n`);
	codecStarts = null;
	forgetH264Encoders();
	if (enabled) {
		log("media", "OpenH264 turned on");
		await ensureOpenH264();
		return;
	}
	await fetching?.catch(() => undefined);
	removeCodec();
	log("media", "OpenH264 turned off");
}
