#!/usr/bin/env node
/**
 * Runs each native program the desktop app ships with once, on the system it
 * was fetched or built for, and fails if one is missing, does not start, or
 * is not what it should be. A download that matches its checksum can still be
 * a program that will not run on this system (a library it needs is absent);
 * this is the check that finds that before a user does.
 *
 *   node scripts/desktop/check-binaries.mjs
 *
 * FFmpeg is also checked for its licence: the app ships an LGPL build, so a
 * build configured with GPL or non-free parts fails here. On Windows and Linux
 * its libopenh264 must be the stand-in (scripts/desktop/ffmpeg-lgpl): if it
 * encodes before Cisco's binary is downloaded, OpenH264 was compiled in.
 * Its source must be beside it in ffmpeg/source/ (ffmpeg-source.mjs).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ffmpegSourceProblems } from "./ffmpeg-source.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TARGET = `${process.platform}-${process.arch}`;
const BIN = path.join(ROOT, "desktop/resources/bin", TARGET);
const exe = process.platform === "win32" ? ".exe" : "";

const problems = [];

function output(name, program, args) {
	const file = path.join(BIN, name, `${program}${exe}`);
	if (!fs.existsSync(file)) {
		problems.push(`${name}: ${path.relative(ROOT, file)} is not there`);
		return null;
	}
	const res = spawnSync(file, args, { cwd: path.dirname(file), encoding: "utf8", timeout: 60_000 });
	if (res.error || res.status === null) {
		problems.push(`${name}: did not run (${res.error?.message ?? `signal ${res.signal}`})`);
		return null;
	}
	return { status: res.status, text: `${res.stdout ?? ""}\n${res.stderr ?? ""}` };
}

const llama = output("llama", "llama-server", ["--version"]);
if (llama) {
	const version = /version:\s*(.+)/.exec(llama.text)?.[1]?.trim();
	if (llama.status !== 0 || !version) problems.push(`llama: --version answered code ${llama.status}: ${llama.text.trim().slice(0, 300)}`);
	else console.log(`[desktop:check] llama-server ${version}`);
}

const whisper = output("whisper", "whisper-cli", ["--help"]);
if (whisper) {
	if (!/usage:/i.test(whisper.text)) problems.push(`whisper: --help answered code ${whisper.status}: ${whisper.text.trim().slice(0, 300)}`);
	else console.log(`[desktop:check] whisper-cli runs${/--output-json-full|-ojf/.test(whisper.text) ? ", has full JSON output (word timings)" : ""}`);
}

const ffmpeg = output("ffmpeg", "ffmpeg", ["-hide_banner", "-version"]);
if (ffmpeg) {
	const version = /ffmpeg version (\S+)/.exec(ffmpeg.text)?.[1];
	const configuration = /configuration:(.*)/.exec(ffmpeg.text)?.[1] ?? "";
	if (ffmpeg.status !== 0 || !version) {
		problems.push(`ffmpeg: -version answered code ${ffmpeg.status}: ${ffmpeg.text.trim().slice(0, 300)}`);
	} else {
		if (/--enable-gpl|--enable-nonfree/.test(configuration)) problems.push("ffmpeg: this build has GPL or non-free parts; the app ships an LGPL build");
		const licence = output("ffmpeg", "ffmpeg", ["-hide_banner", "-L"]);
		if (licence && !/GNU Lesser General Public\s+License/.test(licence.text)) {
			problems.push(`ffmpeg: does not state the LGPL as its licence: ${licence.text.trim().slice(0, 200)}`);
		}
		const encoders = output("ffmpeg", "ffmpeg", ["-hide_banner", "-encoders"])?.text ?? "";
		const h264 = [...encoders.matchAll(/^\s*V\S*\s+(\S*h264\S*)/gm)].map((m) => m[1]);
		const aac = /^\s*A\S*\s+aac\s/m.test(encoders);
		if (!h264.length) problems.push("ffmpeg: no H.264 encoder");
		if (!aac) problems.push("ffmpeg: no AAC encoder");
		if (process.platform !== "darwin") {
			if (!h264.includes("libopenh264")) problems.push("ffmpeg: libopenh264 is not listed, so Cisco's OpenH264 could not be used");
			// The app's own two-frame probe (lib/desktop/node/media-operations.ts h264ProbeArgs).
			const probe = output("ffmpeg", "ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi", "-i", "color=c=black:s=320x240:r=30:d=0.1", "-frames:v", "2", "-c:v", "libopenh264", "-b:v", "1M", "-f", "null", "-"]);
			if (probe?.status === 0) problems.push("ffmpeg: libopenh264 encodes with nothing downloaded, so OpenH264 is compiled in; only Cisco's own binary may encode");
		}
		// Sending a livestream out (desktop/src/live.ts): rtmp and rtmps (TLS) everywhere; every build is ours.
		const protocols = output("ffmpeg", "ffmpeg", ["-hide_banner", "-protocols"])?.text ?? "";
		const sends = new Set((protocols.split(/^Output:/m)[1] ?? "").split(/\s+/));
		if (!sends.has("rtmp")) problems.push("ffmpeg: cannot send to rtmp:// addresses");
		if (!sends.has("rtmps")) problems.push("ffmpeg: cannot send to rtmps:// addresses (built without TLS)");
		const h264Note = process.platform === "darwin" ? h264.join(", ") || "none" : `${h264.join(", ")} (libopenh264 a stand-in until Cisco's binary is downloaded)`;
		console.log(`[desktop:check] ffmpeg ${version}, LGPL, H.264 encoders: ${h264Note}, AAC: ${aac ? "yes" : "no"}, rtmps: ${sends.has("rtmps") ? "yes" : "no"}`);
	}
	for (const problem of await ffmpegSourceProblems(path.join(BIN, "ffmpeg"))) problems.push(`ffmpeg/source: ${problem}`);
}

if (problems.length) {
	console.error(`[desktop:check] ${TARGET}:\n  ${problems.join("\n  ")}`);
	process.exit(1);
}
console.log(`[desktop:check] ${TARGET}: every native program is in place and runs`);
