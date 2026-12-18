/**
 * Cisco's OpenH264 in the desktop app (lib/desktop/node/openh264.ts): which
 * file comes from where, when it is downloaded, and how FFmpeg is started so
 * it loads Cisco's library in place of the stand-in it is linked to.
 */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import {
	ffmpegProgramKey,
	ffmpegWithCodec,
	OPENH264_BINARIES,
	OPENH264_CREDIT,
	openH264BinaryFor,
	shouldFetchOpenH264,
} from "../lib/desktop/node/openh264";

/** A plain record, typed as the environment the app has. */
const env = (vars: Record<string, string>) => vars as NodeJS.ProcessEnv;

test("the credit line is Cisco's exact words", () => {
	assert.equal(OPENH264_CREDIT, "OpenH264 Video Codec provided by Cisco Systems, Inc.");
});

test("binaries come from Cisco, pinned, saved under the stand-in's name", () => {
	assert.deepEqual(Object.keys(OPENH264_BINARIES).sort(), ["linux-x64", "win32-x64"]);
	for (const binary of Object.values(OPENH264_BINARIES)) {
		assert.match(binary.url, /^https:\/\/ciscobinary\.openh264\.org\/[^/]+\.bz2$/);
		assert.match(binary.sha256, /^[0-9a-f]{64}$/);
		assert.match(binary.bz2Sha256, /^[0-9a-f]{64}$/);
		assert.notEqual(binary.sha256, binary.bz2Sha256);
	}
	assert.equal(openH264BinaryFor("linux", "x64")?.file, "libopenh264.so.8");
	assert.equal(openH264BinaryFor("win32", "x64")?.file, "openh264-8.dll");
	assert.equal(openH264BinaryFor("darwin", "arm64"), null);
	assert.equal(openH264BinaryFor("linux", "arm64"), null);
});

test("downloaded only where the system has no encoder of its own and the user has not turned it off", () => {
	const binary = openH264BinaryFor("linux", "x64");
	const base = { binary, enabled: true, installed: false };
	assert.equal(shouldFetchOpenH264({ ...base, encoderWithoutCodec: null }), true);
	assert.equal(shouldFetchOpenH264({ ...base, encoderWithoutCodec: "libopenh264" }), true);
	// Windows with Media Foundation, a Mac with VideoToolbox: nothing to download.
	assert.equal(shouldFetchOpenH264({ ...base, encoderWithoutCodec: "h264_mf" }), false);
	assert.equal(shouldFetchOpenH264({ ...base, encoderWithoutCodec: "h264_videotoolbox" }), false);
	assert.equal(shouldFetchOpenH264({ ...base, enabled: false, encoderWithoutCodec: null }), false);
	assert.equal(shouldFetchOpenH264({ ...base, installed: true, encoderWithoutCodec: null }), false);
	assert.equal(shouldFetchOpenH264({ ...base, binary: null, encoderWithoutCodec: null }), false);
});

test("Linux: the bundled program with Cisco's folder searched first", () => {
	const program = ffmpegWithCodec({ platform: "linux", bundled: "/app/bin/ffmpeg/ffmpeg", codecDir: "/home/u/.config/AE/codecs/openh264-2.6.0", env: env({ HOME: "/home/u" }) });
	assert.equal(program.file, "/app/bin/ffmpeg/ffmpeg");
	assert.equal(program.env?.LD_LIBRARY_PATH, "/home/u/.config/AE/codecs/openh264-2.6.0");
	assert.equal(program.env?.HOME, "/home/u");
	const kept = ffmpegWithCodec({ platform: "linux", bundled: "/f", codecDir: "/c", env: env({ LD_LIBRARY_PATH: "/opt/lib" }) });
	assert.equal(kept.env?.LD_LIBRARY_PATH, "/c:/opt/lib");
});

test("Windows: the copy of ffmpeg.exe beside Cisco's DLL, with the app's environment", () => {
	const dir = path.join("C:", "Users", "u", "AppData", "Roaming", "AE", "codecs", "openh264-2.6.0");
	const program = ffmpegWithCodec({ platform: "win32", bundled: "C:\\Program Files\\AE\\resources\\bin\\ffmpeg\\ffmpeg.exe", codecDir: dir, env: env({}) });
	assert.equal(program.file, path.join(dir, "ffmpeg.exe"));
	assert.equal(program.env, undefined);
});

test("a choice of encoder is remembered per way of starting FFmpeg", () => {
	const plain = ffmpegProgramKey({ file: "/f" });
	const withCodec = ffmpegProgramKey({ file: "/f", env: env({ LD_LIBRARY_PATH: "/c" }) });
	assert.notEqual(plain, withCodec);
	assert.equal(plain, ffmpegProgramKey({ file: "/f", env: env({ HOME: "/h" }) }));
});
