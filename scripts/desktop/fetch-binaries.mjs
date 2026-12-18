#!/usr/bin/env node
/**
 * Downloads the native programs the desktop app ships with into
 * desktop/resources/bin/<platform>-<arch>/, each pinned to one release and
 * one checksum. A file whose checksum does not match is deleted and the
 * script fails: nothing unverified is ever unpacked.
 *
 *   llama/    llama-server from llama.cpp's own release builds (MIT).
 *             Mac builds use the graphics chip; the Windows and Linux ones
 *             here are the processor builds, which run on every machine.
 *   ffmpeg/   FFmpeg, LGPL parts only, for Windows and Linux: our own build
 *             (scripts/desktop/ffmpeg-lgpl), kept in this repository under
 *             desktop/vendor/ffmpeg/ rather than downloaded. It has no H.264
 *             encoder of its own: libopenh264 in it is a stand-in until the
 *             app downloads Cisco's binary on the user's computer
 *             (desktop/src/native/openh264.ts). The Mac's is compiled by
 *             scripts/desktop/build-native.mjs.
 *             FFmpeg's source and build recipe go beside the program in
 *             ffmpeg/source/ (ffmpeg-source.mjs), as the LGPL asks.
 *
 * whisper.cpp publishes no programs, so it is compiled from source by
 * scripts/desktop/build-native.mjs too.
 *
 *   node scripts/desktop/fetch-binaries.mjs                    this computer's system
 *   node scripts/desktop/fetch-binaries.mjs --target win32-x64 another system
 *   node scripts/desktop/fetch-binaries.mjs --verify           fail unless everything is in place
 *
 * To move to a newer release: change the tag and file name, run with
 * --print-checksum to see the new file's checksum, compare it with the one
 * the release page shows, and write it here.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { ensureFfmpegSource, ffmpegSourceProblems } from "./ffmpeg-source.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const BIN = path.join(ROOT, "desktop/resources/bin");
const CACHE = path.join(ROOT, "desktop/resources/bin/.downloads");

/** llama.cpp v1.0.0, whose builds are published under this tag (2026-11-13). */
const LLAMA_TAG = "b12359";
const LLAMA = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_TAG}`;
/** FFmpeg 8.1.3, LGPL, built by scripts/desktop/ffmpeg-lgpl/build.sh (2026-11-24). */
const FFMPEG = "desktop/vendor/ffmpeg";

export const BINARIES = {
	"darwin-arm64": [
		{
			name: "llama",
			url: `${LLAMA}/llama-${LLAMA_TAG}-bin-macos-arm64.tar.gz`,
			sha256: "82b00abc740160e1b9980e6cc79c117345fa34af058c80e6c0a69aa8ddccde75",
			program: "llama-server",
		},
	],
	"darwin-x64": [
		{
			name: "llama",
			url: `${LLAMA}/llama-${LLAMA_TAG}-bin-macos-x64.tar.gz`,
			sha256: "25320d529077ef5a3d16e7b5da26438f221d88c8c0930a32b0c79457f5eede56",
			program: "llama-server",
		},
	],
	"win32-x64": [
		{
			name: "llama",
			url: `${LLAMA}/llama-${LLAMA_TAG}-bin-win-cpu-x64.zip`,
			sha256: "837c1655e87df3b66989f4be33a792a1399c785bf259038dc75c900096683e69",
			program: "llama-server.exe",
		},
		{
			name: "ffmpeg",
			// The program, the stand-in openh264-8.dll beside it, and the licences.
			file: `${FFMPEG}/ffmpeg-8.1.3-win32-x64.tar.xz`,
			sha256: "2622b771c8cb93786efa99da7535d6102bee39214fa0dc7cc17e96ec4eb1c9ff",
			program: "ffmpeg.exe",
		},
	],
	"linux-x64": [
		{
			name: "llama",
			url: `${LLAMA}/llama-${LLAMA_TAG}-bin-ubuntu-x64.tar.gz`,
			sha256: "0bc1f091e8916102b6d8f2cf944233a620e90a0f856c72d0ce41150c65c2e72e",
			program: "llama-server",
		},
		{
			name: "ffmpeg",
			// The program, the stand-in libopenh264.so.8 beside it, and the licences.
			file: `${FFMPEG}/ffmpeg-8.1.3-linux-x64.tar.xz`,
			sha256: "bb45406cd5e92632883f056ec5130859472de977bb51f67c94d97eb904efa84d",
			program: "ffmpeg",
		},
	],
};

async function sha256Of(file) {
	const hash = createHash("sha256");
	await pipeline(fs.createReadStream(file), hash);
	return hash.digest("hex");
}

async function download(url, dest) {
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	const res = await fetch(url, { redirect: "follow" });
	if (!res.ok || !res.body) throw new Error(`${url}: ${res.status} ${res.statusText}`);
	await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(`${dest}.partial`));
	fs.renameSync(`${dest}.partial`, dest);
}

/** Every file under a folder, as paths relative to it. */
function filesUnder(dir, prefix = "") {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const rel = path.join(prefix, entry.name);
		if (entry.isDirectory()) out.push(...filesUnder(path.join(dir, entry.name), rel));
		else out.push(rel);
	}
	return out;
}

/**
 * Unpack an archive and lay its files flat in `dest`: the folder that holds
 * the program, with the libraries beside it (and its licence), whatever
 * folders the archive wrapped them in.
 */
function unpack(archive, dest, item) {
	const tmp = `${dest}.unpacking`;
	fs.rmSync(tmp, { recursive: true, force: true });
	fs.mkdirSync(tmp, { recursive: true });
	// bsdtar (Mac, Windows 10 and later) and GNU tar both read these; bsdtar reads .zip too.
	const zip = archive.endsWith(".zip");
	const res =
		zip && process.platform !== "win32" && process.platform !== "darwin"
			? spawnSync("unzip", ["-q", archive, "-d", tmp], { stdio: "inherit" })
			: spawnSync("tar", ["-xf", archive, "-C", tmp], { stdio: "inherit" });
	if (res.status !== 0) throw new Error(`could not unpack ${path.basename(archive)}`);

	const all = filesUnder(tmp);
	const programAt = all.find((rel) => path.basename(rel) === item.program);
	if (!programAt) throw new Error(`${path.basename(archive)} holds no ${item.program}`);
	const programDir = path.dirname(programAt);
	fs.rmSync(dest, { recursive: true, force: true });
	fs.mkdirSync(dest, { recursive: true });
	for (const rel of all) {
		const name = path.basename(rel);
		const beside = path.dirname(rel) === programDir;
		const licence = /^(LICENSE|LICENCE|COPYING)/i.test(name);
		if (item.keep ? !item.keep.includes(name) : !beside && !licence) continue;
		const from = path.join(tmp, rel);
		const to = path.join(dest, name);
		// A link beside the program (a library's short name) is kept as a link.
		const stat = fs.lstatSync(from);
		if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(from), to);
		else fs.copyFileSync(from, to);
	}
	fs.rmSync(tmp, { recursive: true, force: true });
	if (process.platform !== "win32") fs.chmodSync(path.join(dest, item.program), 0o755);
}

async function main() {
	const args = process.argv.slice(2);
	const at = args.indexOf("--target");
	const target = at >= 0 ? args[at + 1] : `${process.platform}-${process.arch}`;
	const verifyOnly = args.includes("--verify");
	const printChecksum = args.includes("--print-checksum");
	const items = BINARIES[target];
	if (!items) {
		console.error(`[desktop:binaries] no programs listed for ${target} (have ${Object.keys(BINARIES).join(", ")})`);
		process.exit(1);
	}
	const missing = [];
	for (const item of items) {
		const dest = path.join(BIN, target, item.name);
		const stamp = path.join(dest, ".source");
		const have = fs.existsSync(path.join(dest, item.program)) && fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8").trim() === item.sha256;
		if (have) {
			if (item.name !== "ffmpeg") continue;
			if (!verifyOnly) await ensureFfmpegSource(dest);
			else if ((await ffmpegSourceProblems(dest)).length) missing.push(`${target}/ffmpeg/source`);
			continue;
		}
		if (verifyOnly) {
			missing.push(`${target}/${item.name}`);
			continue;
		}
		// An archive kept in this repository is read where it is; anything else is downloaded once.
		const archive = item.file ? path.join(ROOT, item.file) : path.join(CACHE, path.basename(new URL(item.url).pathname));
		if (!item.file && !fs.existsSync(archive)) {
			console.log(`[desktop:binaries] ${item.url}`);
			await download(item.url, archive);
		}
		const sum = await sha256Of(archive);
		if (printChecksum) console.log(`[desktop:binaries] ${path.basename(archive)} sha256 ${sum}`);
		if (sum !== item.sha256) {
			if (!item.file) fs.rmSync(archive, { force: true });
			throw new Error(`${path.basename(archive)}: checksum ${sum} is not the pinned ${item.sha256}${item.file ? "" : "; the file was deleted"}`);
		}
		unpack(archive, dest, item);
		fs.writeFileSync(stamp, `${item.sha256}\n`);
		if (item.name === "ffmpeg") await ensureFfmpegSource(dest);
		console.log(`[desktop:binaries] ${target}/${item.name}: ${fs.readdirSync(dest).filter((n) => n !== ".source").length} files`);
	}
	if (missing.length) {
		console.error(`[desktop:binaries] not in place: ${missing.join(", ")}`);
		process.exit(1);
	}
	console.log(`[desktop:binaries] ${target}: ${items.map((i) => i.name).join(", ")} in place`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
	main().catch((err) => {
		console.error(`[desktop:binaries] ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	});
}
