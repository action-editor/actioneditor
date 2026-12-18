/**
 * The few ffprobe questions the box code asks (workers/ai-image-video/src/
 * ffprobe-run.mjs), answered from `ffmpeg -i`. The desktop app's FFmpeg is
 * built without ffprobe (scripts/desktop/build-native.mjs, ffmpeg-lgpl), and
 * the job host runs the boxes' interview and still code, which probes sizes
 * and durations. Run by Electron as Node (ELECTRON_RUN_AS_NODE), with the
 * same arguments ffprobe would get:
 *
 *   -show_entries format=duration                      -of csv=p=0
 *   -select_streams v:0 -show_entries stream=width,height -of csv=p=0[:s=x]
 *   -select_streams a -show_entries stream=codec_type|index -of csv=p=0
 *   -print_format json -show_streams -show_format
 *
 * Anything else is refused (exit 1), so a new question fails loudly.
 * Self-contained: the host copies this one file beside the scripts it runs.
 */
"use strict";
const { spawn } = require("node:child_process");

/** Commas outside brackets: "yuv420p(tv, progressive)" stays whole. */
function topLevelParts(text) {
	const parts = [];
	let depth = 0;
	let cur = "";
	for (const ch of text) {
		if (ch === "(" || ch === "[") depth++;
		else if ((ch === ")" || ch === "]") && depth > 0) depth--;
		if (ch === "," && depth === 0) {
			parts.push(cur.trim());
			cur = "";
		} else cur += ch;
	}
	if (cur.trim()) parts.push(cur.trim());
	return parts;
}

function rate(fps) {
	if (!(fps > 0)) return "0/0";
	return Number.isInteger(fps) ? `${fps}/1` : `${Math.round(fps * 1000)}/1000`;
}

/** ffmpeg -i's report → { format: { duration }, streams: [...] } in ffprobe's names. */
function parseFfmpegInfo(stderr) {
	const text = String(stderr || "");
	if (!/^Input #0/m.test(text)) return null;
	const d = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
	const duration = d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null;
	const streams = [];
	const re = /^\s*Stream #0:(\d+)[^:]*:\s*(Video|Audio|Subtitle|Data|Attachment):\s*(.*)$/gm;
	for (let m = re.exec(text); m; m = re.exec(text)) {
		const parts = topLevelParts(m[3]);
		const stream = { index: Number(m[1]), codec_type: m[2].toLowerCase(), codec_name: (parts[0] || "").split(/\s/)[0] };
		if (stream.codec_type === "video") {
			stream.pix_fmt = ((parts[1] || "").match(/^[a-z0-9_]+/i) || [""])[0];
			const size = parts.map((p) => p.match(/^(\d{1,5})x(\d{1,5})(?:\s|$)/)).find(Boolean);
			if (size) {
				stream.width = Number(size[1]);
				stream.height = Number(size[2]);
			}
			const fps = parts.map((p) => p.match(/^([\d.]+)\s+fps$/) || p.match(/^([\d.]+)\s+tbr$/)).find(Boolean);
			stream.r_frame_rate = rate(fps ? Number(fps[1]) : 0);
			stream.avg_frame_rate = stream.r_frame_rate;
		}
		if (stream.codec_type === "audio") {
			const hz = m[3].match(/(\d+)\s+Hz/);
			if (hz) stream.sample_rate = hz[1];
		}
		streams.push(stream);
	}
	return { format: { duration: duration === null ? "N/A" : duration.toFixed(6) }, streams };
}

/** ffprobe's arguments → what to print, or an Error for a question this stand-in cannot answer. */
function parseArgs(argv) {
	const q = { select: null, entries: null, of: "default", json: false, showStreams: false, showFormat: false, file: null };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "-v" || a === "-loglevel") i++;
		else if (a === "-select_streams") q.select = argv[++i];
		else if (a === "-show_entries") q.entries = argv[++i];
		else if (a === "-of" || a === "-print_format" || a === "-output_format") q.of = argv[++i];
		else if (a === "-show_streams") q.showStreams = true;
		else if (a === "-show_format") q.showFormat = true;
		else if (a === "-hide_banner") continue;
		else if (a.startsWith("-")) return new Error(`ffprobe-lite: no ${a}`);
		else q.file = a;
	}
	if (!q.file) return new Error("ffprobe-lite: no input");
	q.json = /^json/.test(q.of);
	return q;
}

function selected(streams, select) {
	if (!select) return streams;
	const [kind, n] = select.split(":");
	const type = { v: "video", a: "audio", s: "subtitle", d: "data" }[kind];
	if (!type) return [];
	const of = streams.filter((s) => s.codec_type === type);
	return n === undefined ? of : of.slice(Number(n), Number(n) + 1);
}

/** The text ffprobe would print for `q` about `info`. */
function answer(q, info) {
	const streams = selected(info.streams, q.select);
	if (q.json) {
		const out = {};
		if (q.showStreams) out.streams = streams;
		if (q.showFormat) out.format = info.format;
		return `${JSON.stringify(out, null, 2)}\n`;
	}
	const m = String(q.entries || "").match(/^(format|stream)=([\w,]+)$/);
	if (!m) throw new Error(`ffprobe-lite: no -show_entries ${q.entries}`);
	const keys = m[2].split(",");
	const csv = /^csv/.test(q.of);
	const sep = csv ? ((q.of.match(/(?:^|[:=])s=([^:]+)/) || [])[1] ?? ",") : "\n";
	const rows = m[1] === "format" ? [info.format] : streams;
	return rows.map((row) => `${keys.map((k) => (row[k] === undefined ? "N/A" : String(row[k]))).join(sep)}\n`).join("");
}

function main(argv) {
	const q = parseArgs(argv);
	if (q instanceof Error) {
		process.stderr.write(`${q.message}\n`);
		process.exit(1);
	}
	const child = spawn(process.env.EC_FFPROBE_FFMPEG || "ffmpeg", ["-hide_banner", "-i", q.file], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
	let err = "";
	child.stderr.on("data", (d) => {
		err += d;
	});
	child.on("error", (e) => {
		process.stderr.write(`ffprobe-lite: ${e.message}\n`);
		process.exit(1);
	});
	child.on("close", () => {
		const info = parseFfmpegInfo(err);
		if (!info) {
			process.stderr.write(`${q.file}: ${err.trim().split("\n").pop() || "not media"}\n`);
			process.exit(1);
		}
		try {
			process.stdout.write(answer(q, info));
		} catch (e) {
			process.stderr.write(`${e.message}\n`);
			process.exit(1);
		}
	});
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { answer, parseArgs, parseFfmpegInfo };
