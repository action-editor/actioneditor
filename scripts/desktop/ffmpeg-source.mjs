/**
 * The source of the FFmpeg the desktop app ships, put beside the program in
 * every installer: desktop/resources/bin/<target>/ffmpeg/source/.
 *
 * FFmpeg is under the LGPL, which asks that whoever receives the program can
 * get its source and rebuild it. The repository is private, so the source
 * travels with the program instead: FFmpeg's own release tarball, the patch
 * applied to it, and the scripts that configure and build each system's copy.
 * The other libraries in the Linux build (zlib, OpenSSL) are under
 * permissive licences; build.sh fetches their pinned releases.
 *
 * Called by fetch-binaries.mjs (Windows, Linux) and build-native.mjs (Mac);
 * check-binaries.mjs fails a package without it.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CACHE = path.join(ROOT, "desktop/resources/bin/.downloads");
/** Where build-native.mjs keeps the tarball it compiled the Mac program from. */
const BUILD = path.join(ROOT, "desktop/resources/bin/.build");

/** Same release and checksum as build-native.mjs and ffmpeg-lgpl/build.sh. */
export const FFMPEG_SOURCE = {
	url: "https://ffmpeg.org/releases/ffmpeg-8.1.3.tar.xz",
	sha256: "7138d28c96d9d3e3af4ee3d8cad72741f8ffb40da90c1112235dea3ecd3178a3",
	file: "ffmpeg-8.1.3.tar.xz",
};

/** The build recipe, copied with its paths in this repository. */
export const FFMPEG_RECIPE = [
	"scripts/desktop/patches/ffmpeg-securetransport-nonblock.patch",
	"scripts/desktop/ffmpeg-lgpl/build.sh",
	"scripts/desktop/ffmpeg-lgpl/verify.sh",
	"scripts/desktop/ffmpeg-lgpl/openh264-stub.c",
	"scripts/desktop/ffmpeg-lgpl/README.md",
	"scripts/desktop/ffmpeg-lgpl/licenses/COPYING.MinGW-w64-runtime.txt",
	"scripts/desktop/build-native.mjs",
];

const README = `FFmpeg source for Action Editor
===============================

The ffmpeg program beside this folder is FFmpeg 8.1.3, built from the files
here, under the GNU Lesser General Public License (LICENSE.txt beside the
program; the Linux build is LGPL version 3 or later, the Mac and Windows
builds version 2.1 or later).

- ${FFMPEG_SOURCE.file}: FFmpeg's own release, unchanged
  (${FFMPEG_SOURCE.url}, sha256 ${FFMPEG_SOURCE.sha256}).
- scripts/desktop/patches/: the one patch applied to it before building.
- scripts/desktop/build-native.mjs: how the Mac program is configured and built.
- scripts/desktop/ffmpeg-lgpl/build.sh: how the Windows and Linux programs are
  configured and built. It downloads zlib, OpenSSL (Linux) and OpenH264's
  headers from their pinned releases; README.md beside it gives the steps.

You may change FFmpeg and build your own copy with these files, then put it
in place of the program beside this folder; the app runs whatever ffmpeg it
finds there.
`;

async function sha256Of(file) {
	const hash = createHash("sha256");
	await pipeline(fs.createReadStream(file), hash);
	return hash.digest("hex");
}

/**
 * A file from the network, tried four times: one dropped connection (ffmpeg.org
 * refused the second request of a run, 2026-12-01) must not fail a whole build.
 */
export async function download(url, file, tries = 4) {
	for (let attempt = 1; ; attempt++) {
		try {
			const res = await fetch(url, { redirect: "follow" });
			if (!res.ok || !res.body) throw new Error(`${res.status} ${res.statusText}`);
			await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(`${file}.partial`));
			fs.renameSync(`${file}.partial`, file);
			return;
		} catch (err) {
			fs.rmSync(`${file}.partial`, { force: true });
			const why = err instanceof Error ? (err.cause instanceof Error ? `${err.message}: ${err.cause.message}` : err.message) : String(err);
			if (attempt >= tries) throw new Error(`${url}: ${why}`);
			console.log(`[desktop] ${url}: ${why}; trying again (${attempt + 1} of ${tries})`);
			await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
		}
	}
}

/** FFmpeg's release tarball, downloaded once and checked. */
async function tarball() {
	const file = path.join(CACHE, FFMPEG_SOURCE.file);
	// On a Mac build-native.mjs has just downloaded this same release to compile it.
	const built = path.join(BUILD, FFMPEG_SOURCE.file);
	if (!fs.existsSync(file) && fs.existsSync(built) && (await sha256Of(built)) === FFMPEG_SOURCE.sha256) return built;
	if (!fs.existsSync(file)) {
		fs.mkdirSync(CACHE, { recursive: true });
		console.log(`[desktop:ffmpeg-source] ${FFMPEG_SOURCE.url}`);
		await download(FFMPEG_SOURCE.url, file);
	}
	const sum = await sha256Of(file);
	if (sum !== FFMPEG_SOURCE.sha256) {
		fs.rmSync(file, { force: true });
		throw new Error(`${FFMPEG_SOURCE.file}: checksum ${sum} is not the pinned ${FFMPEG_SOURCE.sha256}; the file was deleted`);
	}
	return file;
}

/** What is wrong with <ffmpegDir>/source, or nothing. */
export async function ffmpegSourceProblems(ffmpegDir) {
	const dir = path.join(ffmpegDir, "source");
	const problems = [];
	const archive = path.join(dir, FFMPEG_SOURCE.file);
	if (!fs.existsSync(archive)) problems.push(`no ${FFMPEG_SOURCE.file}`);
	else if ((await sha256Of(archive)) !== FFMPEG_SOURCE.sha256) problems.push(`${FFMPEG_SOURCE.file} is not the pinned release`);
	for (const rel of [...FFMPEG_RECIPE, "README.txt"]) {
		if (!fs.existsSync(path.join(dir, rel))) problems.push(`no ${rel}`);
	}
	for (const rel of FFMPEG_RECIPE) {
		const copy = path.join(dir, rel);
		if (fs.existsSync(copy) && !fs.readFileSync(copy).equals(fs.readFileSync(path.join(ROOT, rel)))) problems.push(`${rel} is not this repository's`);
	}
	return problems;
}

/** Write <ffmpegDir>/source/ unless it is already complete and current. */
export async function ensureFfmpegSource(ffmpegDir) {
	if ((await ffmpegSourceProblems(ffmpegDir)).length === 0) return;
	const dir = path.join(ffmpegDir, "source");
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	fs.copyFileSync(await tarball(), path.join(dir, FFMPEG_SOURCE.file));
	for (const rel of FFMPEG_RECIPE) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.copyFileSync(path.join(ROOT, rel), path.join(dir, rel));
	}
	fs.writeFileSync(path.join(dir, "README.txt"), README);
	console.log(`[desktop:ffmpeg-source] source written to ${path.relative(ROOT, dir)}`);
}
