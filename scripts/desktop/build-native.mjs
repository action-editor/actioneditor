#!/usr/bin/env node
/**
 * Compiles the native programs nobody publishes a build of that the desktop
 * app can ship, from source archives pinned to a checksum, into
 * desktop/resources/bin/<platform>-<arch>/:
 *
 *   whisper/  whisper-cli from whisper.cpp (MIT): captions. Every system.
 *   ffmpeg/   FFmpeg, LGPL parts only: Mac. (Windows and Linux use our own
 *             build from scripts/desktop/ffmpeg-lgpl, kept in the repository
 *             and unpacked by scripts/desktop/fetch-binaries.mjs.)
 *
 *   node scripts/desktop/build-native.mjs            everything this system needs
 *   node scripts/desktop/build-native.mjs whisper    one of them
 *   node scripts/desktop/build-native.mjs ffmpeg
 *
 * Needs a C/C++ compiler and make; whisper needs cmake; FFmpeg on an Intel
 * processor needs nasm. The builds are for any computer of the same kind,
 * not for the one doing the building: no instructions newer than AVX2 on
 * Intel, and macOS 11 or later.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { download, ensureFfmpegSource } from "./ffmpeg-source.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TARGET = `${process.platform}-${process.arch}`;
const OUT = path.join(ROOT, "desktop/resources/bin", TARGET);
const WORK = path.join(ROOT, "desktop/resources/bin/.build");
const exe = process.platform === "win32" ? ".exe" : "";

const SOURCES = {
	whisper: {
		version: "1.9.5",
		url: "https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.9.5.tar.gz",
		sha256: "ff1a9053feb509ff9d7729703355541ae9690073a6b1c40eb692c962e0dc1720",
		folder: "whisper.cpp-1.9.5",
	},
	ffmpeg: {
		version: "8.1.3",
		url: "https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz",
		sha256: "7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3",
		folder: "ffmpeg-8.1.3",
		// Raised when the configure flags below change, so a build made with the old ones is made again.
		recipe: "3",
		// Applied to the unpacked source, in order (scripts/desktop/patches/).
		patches: ["ffmpeg-securetransport-nonblock.patch"],
	},
};

function run(cmd, args, opts = {}) {
	console.log(`[desktop:native] ${cmd} ${args.join(" ")}`);
	const res = spawnSync(cmd, args, { stdio: "inherit", ...opts });
	if (res.status !== 0) {
		throw new Error(`${cmd} failed${res.error ? `: ${res.error.message}` : ` with code ${res.status}`}`);
	}
}

async function source(name) {
	const src = SOURCES[name];
	fs.mkdirSync(WORK, { recursive: true });
	const archive = path.join(WORK, path.basename(new URL(src.url).pathname).replace(/^v/, `${name}-v`));
	if (!fs.existsSync(archive)) {
		console.log(`[desktop:native] ${src.url}`);
		await download(src.url, archive);
	}
	const hash = createHash("sha256");
	await pipeline(fs.createReadStream(archive), hash);
	const sum = hash.digest("hex");
	if (sum !== src.sha256) {
		fs.rmSync(archive, { force: true });
		throw new Error(`${path.basename(archive)}: checksum ${sum} is not the pinned ${src.sha256}; the file was deleted`);
	}
	const dir = path.join(WORK, src.folder);
	fs.rmSync(dir, { recursive: true, force: true });
	run("tar", ["-xf", archive, "-C", WORK]);
	for (const patch of src.patches ?? []) {
		run("patch", ["-p1", "-i", path.join(ROOT, "scripts", "desktop", "patches", patch)], { cwd: dir });
	}
	return dir;
}

/** What a finished build is marked with: its source, and the recipe it was built by when that has changed since the first. */
function stampOf(name) {
	const { sha256, recipe } = SOURCES[name];
	return recipe ? `${sha256} recipe ${recipe}` : sha256;
}

/** True when the program is already built from this exact source and these exact steps. */
function upToDate(name, program) {
	const stamp = path.join(OUT, name, ".source");
	return fs.existsSync(path.join(OUT, name, program)) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === stampOf(name);
}

function finish(name, files) {
	const dest = path.join(OUT, name);
	fs.rmSync(dest, { recursive: true, force: true });
	fs.mkdirSync(dest, { recursive: true });
	for (const [from, as] of files) fs.copyFileSync(from, path.join(dest, as));
	fs.writeFileSync(path.join(dest, ".source"), `${stampOf(name)}\n`);
	console.log(`[desktop:native] ${TARGET}/${name}: ${files.map(([, as]) => as).join(", ")}`);
}

const jobs = String(Math.max(2, os.cpus().length));
const macEnv = process.platform === "darwin" ? { ...process.env, MACOSX_DEPLOYMENT_TARGET: "11.0" } : process.env;

async function buildWhisper() {
	const program = `whisper-cli${exe}`;
	if (upToDate("whisper", program)) return console.log(`[desktop:native] ${TARGET}/whisper is up to date`);
	const dir = await source("whisper");
	const build = path.join(dir, "build");
	run(
		"cmake",
		[
			"-S", dir,
			"-B", build,
			"-DCMAKE_BUILD_TYPE=Release",
			// One file to ship: no libraries beside it.
			"-DBUILD_SHARED_LIBS=OFF",
			"-DWHISPER_BUILD_TESTS=OFF",
			"-DWHISPER_BUILD_SERVER=OFF",
			"-DWHISPER_BUILD_EXAMPLES=ON",
			// For any computer of this kind, not the one that builds it.
			"-DGGML_NATIVE=OFF",
			// No OpenMP: its library is not on every Linux, and whisper has its own threads.
			"-DGGML_OPENMP=OFF",
			...(process.platform === "darwin" ? ["-DCMAKE_OSX_DEPLOYMENT_TARGET=11.0"] : []),
			// Windows: Microsoft's C runtime inside the program, so it needs no redistributable installed.
			...(process.platform === "win32" ? ["-DCMAKE_POLICY_DEFAULT_CMP0091=NEW", "-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded"] : []),
			// Linux: the C++ library inside the program; only the system's own C library is left to find.
			...(process.platform === "linux" ? ["-DCMAKE_EXE_LINKER_FLAGS=-static-libstdc++ -static-libgcc"] : []),
		],
		{ env: macEnv },
	);
	run("cmake", ["--build", build, "--config", "Release", "--target", "whisper-cli", "--parallel", jobs], { env: macEnv });
	const built = [path.join(build, "bin", program), path.join(build, "bin", "Release", program)].find((file) => fs.existsSync(file));
	if (!built) throw new Error(`the build made no ${program}`);
	finish("whisper", [
		[built, program],
		[path.join(dir, "LICENSE"), "LICENSE.txt"],
		// whisper.cpp's own eleven-second recording, for the check that captions a real file.
		[path.join(dir, "samples", "jfk.wav"), "selftest.wav"],
	]);
}

async function buildFfmpeg() {
	if (process.platform !== "darwin") {
		return console.log(`[desktop:native] FFmpeg for ${TARGET} comes from desktop/vendor/ffmpeg (fetch-binaries.mjs; recipe in scripts/desktop/ffmpeg-lgpl)`);
	}
	if (upToDate("ffmpeg", "ffmpeg")) {
		await ensureFfmpegSource(path.join(OUT, "ffmpeg"));
		return console.log(`[desktop:native] ${TARGET}/ffmpeg is up to date`);
	}
	const dir = await source("ffmpeg");
	run(
		"./configure",
		[
			// LGPL: neither --enable-gpl nor --enable-nonfree, so no GPL part can be compiled in.
			"--enable-static",
			"--disable-shared",
			"--disable-doc",
			"--disable-debug",
			"--disable-ffplay",
			"--disable-ffprobe",
			// Nothing found on the build machine by accident: only what is named here.
			"--disable-autodetect",
			"--enable-zlib",
			// The Mac's own encoders and decoders (H.264, HEVC, AAC) on its hardware.
			"--enable-videotoolbox",
			"--enable-audiotoolbox",
			// TLS by the Mac's own Security framework, for rtmps:// when the app
			// sends a livestream out (Facebook Live takes nothing else). A system
			// library: nothing is added to the program and the licence is unchanged.
			"--enable-securetransport",
			"--extra-cflags=-mmacosx-version-min=11.0",
			"--extra-ldflags=-mmacosx-version-min=11.0",
		],
		{ cwd: dir, env: macEnv },
	);
	run("make", ["-j", jobs], { cwd: dir, env: macEnv });
	run("strip", ["-x", path.join(dir, "ffmpeg")]);
	finish("ffmpeg", [
		[path.join(dir, "ffmpeg"), "ffmpeg"],
		[path.join(dir, "COPYING.LGPLv2.1"), "LICENSE.txt"],
	]);
	fs.chmodSync(path.join(OUT, "ffmpeg", "ffmpeg"), 0o755);
	// The LGPL asks that the source travels with the program (ffmpeg-source.mjs).
	await ensureFfmpegSource(path.join(OUT, "ffmpeg"));
}

const wanted = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
try {
	if (!wanted.length || wanted.includes("whisper")) await buildWhisper();
	if (!wanted.length || wanted.includes("ffmpeg")) await buildFfmpeg();
} catch (err) {
	console.error(`[desktop:native] ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
}
