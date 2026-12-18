/**
 * Visual QC on a produced MP4: FFmpeg stills, the nudity check (Marqo NSFW) on a 1fps grid,
 * Qwen layout on opening / mid / CTA when mmproj is ready.
 *
 * Before any of it, the file itself (the render gate, mirrored from
 * lib/render-gate.ts; test/render-gate.test.ts holds the two in lockstep):
 * black for most of the video, silent when sound was due, or shorter than its
 * clip is an issue that fails QC, and the layout model is not asked about it.
 */

import {
	extractJpegFrame,
	probeVideoDuration,
	qcSampleTimes,
} from "./ffmpeg-media.mjs";
import { completeLlm, llmVisionReady } from "./llm-runtime.mjs";
import { detectNudenetJpeg, nudenetReady } from "./nudenet.mjs";
import { uploadJobArtifact } from "./artifact-upload.mjs";
import { readFrameText, textOcrReady } from "./text-ocr.mjs";
import { spawn } from "node:child_process";
import { throwIfJobCancelled, trackChild } from "./job-cancel.mjs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Campaign beats on the rendered clip. Mirrors `beatWindows` /
 * `beatSampleTimes` in lib/campaign-clip-spec.ts (the worker cannot import
 * TypeScript): each beat is a window, closed at the clip's end when open.
 */
export function beatWindows(beats, durationSec) {
	if (!Array.isArray(beats)) return [];
	const dur = Math.max(0.1, Number(durationSec) || 0.1);
	const out = [];
	for (const raw of beats) {
		if (!raw || typeof raw !== "object") continue;
		const startSec = Math.max(0, Number(raw.startSec) || 0);
		const endRaw = raw.endSec == null ? dur : Number(raw.endSec);
		const endSec = Math.min(dur, Number.isFinite(endRaw) ? endRaw : dur);
		if (endSec <= startSec) continue;
		out.push({
			id: typeof raw.id === "string" ? raw.id : String(raw.label ?? out.length + 1),
			label: typeof raw.label === "string" ? raw.label : `beat ${out.length + 1}`,
			startSec,
			endSec,
			onScreenAny: Array.isArray(raw.onScreenAny) ? raw.onScreenAny.map(String) : [],
			visualAny: Array.isArray(raw.visualAny) ? raw.visualAny.map(String) : [],
			avoid: Array.isArray(raw.avoid) ? raw.avoid.map(String) : [],
		});
	}
	return out.sort((a, b) => a.startSec - b.startSec);
}

/** First, middle, and last moment of every beat window. */
export function beatSampleTimes(windows, durationSec) {
	const dur = Math.max(0.1, Number(durationSec) || 0.1);
	const seen = new Set();
	const out = [];
	const push = (t) => {
		const x = Math.max(0, Math.min(Math.max(0, dur - 0.05), t));
		const key = x.toFixed(2);
		if (seen.has(key)) return;
		seen.add(key);
		out.push(x);
	};
	for (const w of windows) {
		push(w.startSec + 0.1);
		push((w.startSec + w.endSec) / 2);
		push(w.endSec - 0.1);
	}
	return out.sort((a, b) => a - b);
}

/** The frame question for one beat: what must be seen, what must not. */
export function beatQuestion(beat) {
	const parts = [];
	if (beat.visualAny.length) parts.push(`Is ${beat.visualAny.join(" or ")} visible?`);
	if (beat.onScreenAny.length) parts.push(`Is the text ${beat.onScreenAny.map((t) => `"${t}"`).join(" or ")} on screen?`);
	if (beat.avoid.length) parts.push(`Reply onScreen false if ${beat.avoid.join(" or ")} appears.`);
	if (parts.length === 0) return "";
	return `${parts.join(" ")} Include onScreen:boolean, true only when every required thing is present.`;
}

function normText(s) {
	return String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * OCR verdict for a beat window: `found` when a required term is read exactly,
 * `misspelled` when a line is one or two characters off a brand term, else
 * `missing`. `lines` is what was read, for the issue text.
 */
export function brandTextVerdict(lines, wanted, brandTerms = []) {
	const terms = [...new Set([...(wanted ?? []), ...(brandTerms ?? [])].map(String).filter(Boolean))];
	if (terms.length === 0) return { status: "skipped", lines };
	const read = lines.map((l) => normText(l.text ?? l));
	for (const term of terms) {
		const t = normText(term);
		if (t && read.some((r) => r.includes(t))) return { status: "found", term, lines };
	}
	for (const term of terms) {
		const t = normText(term);
		if (t.length < 4) continue;
		for (const r of read) {
			for (let i = 0; i + t.length - 1 <= r.length && i < 200; i++) {
				const window = r.slice(i, i + t.length);
				if (window && editDistance(window, t) <= Math.max(1, Math.floor(t.length / 5))) {
					return { status: "misspelled", term, read: window, lines };
				}
			}
		}
	}
	return { status: "missing", lines };
}

function editDistance(a, b) {
	const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
	for (let j = 1; j <= b.length; j++) dp[0][j] = j;
	for (let i = 1; i <= a.length; i++) {
		for (let j = 1; j <= b.length; j++) {
			dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
		}
	}
	return dp[a.length][b.length];
}

function runFfmpeg(args) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: ["ignore", "ignore", "pipe"] });
		trackChild(child);
		let err = "";
		child.stderr.on("data", (d) => {
			err += d.toString();
		});
		child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err.slice(-200)}`))));
		child.on("error", reject);
	});
}

const OCR_LONG_SIDE = 960;

/** A JPEG still as RGB for PP-OCR, long side 960 so small lower-third text still reads. */
async function jpegToRgbForOcr(jpegBytes) {
	const dir = await mkdtemp(join(tmpdir(), "qc-ocr-"));
	const inp = join(dir, "in.jpg");
	const raw = join(dir, "in.rgb");
	try {
		await writeFile(inp, jpegBytes);
		// Keep the aspect; ffmpeg writes the scaled size into the raw stream, so probe it from the scale expression.
		await runFfmpeg(["-i", inp, "-vf", `scale='if(gt(iw,ih),${OCR_LONG_SIDE},-2)':'if(gt(iw,ih),-2,${OCR_LONG_SIDE})'`, "-pix_fmt", "rgb24", "-f", "rawvideo", raw]);
		const bytes = new Uint8Array(await readFile(raw));
		// Width and height from the byte count and the source aspect.
		const probe = await probeJpegSize(inp);
		const landscape = probe.width >= probe.height;
		const longSide = OCR_LONG_SIDE;
		let w = landscape ? longSide : Math.round((probe.width / probe.height) * longSide);
		let h = landscape ? Math.round((probe.height / probe.width) * longSide) : longSide;
		w = w - (w % 2);
		h = h - (h % 2);
		if (w * h * 3 !== bytes.length) {
			// Fall back to solving from the byte count with the probed aspect.
			const pixels = bytes.length / 3;
			w = Math.round(Math.sqrt(pixels * (probe.width / probe.height)));
			h = Math.round(pixels / w);
		}
		return { rgb: bytes, width: w, height: h };
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

function probeJpegSize(path) {
	return new Promise((resolve) => {
		const child = spawn("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", path]);
		trackChild(child);
		let out = "";
		child.stdout.on("data", (d) => {
			out += d.toString();
		});
		child.on("exit", () => {
			const [w, h] = out.trim().split(",").map(Number);
			resolve({ width: w > 0 ? w : 1920, height: h > 0 ? h : 1080 });
		});
		child.on("error", () => resolve({ width: 1920, height: 1080 }));
	});
}

const LAYOUT_SYSTEM = `You are a visual QC reviewer for short social videos.
Look only at the still frames. Reply with a single JSON object, no markdown:
{"text":string,"cutoff":boolean,"subjectCropped":boolean,"safeArea":boolean,"unreadable":boolean,"notes":string}
Rules:
- text: the written words on screen (titles, captions, CTAs, lower thirds) exactly as they read; "" when the frame shows no written words. Faces, people, hands and objects are not text.
- cutoff: true only if a word from text is clipped by the frame edge or cut mid-word. A face, head, hand, body or object cut by the edge is not a cutoff.
- subjectCropped: true if a person's face or head, or the main subject, is cut by the frame edge.
- safeArea: true when the text sits in the vertical center ~80% (leave ~10–15% at the top and ~15–20% at the bottom clear for platform UI), and true when there is no text. false only if text is in those bands or off-screen.
- unreadable: true if text is too small, low-contrast, or motion-blurred to read; false when there is no text.
- notes: one short sentence.`;

export function parseLayout(text) {
	const raw = String(text ?? "").trim();
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	const slice = start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
	try {
		const obj = JSON.parse(slice);
		return {
			text: typeof obj.text === "string" ? obj.text.trim().slice(0, 200) : null,
			cutoff: obj.cutoff === true,
			subjectCropped: obj.subjectCropped === true,
			safeArea: obj.safeArea !== false,
			unreadable: obj.unreadable === true,
			onScreen: obj.onScreen === false ? false : obj.onScreen === true ? true : null,
			notes: typeof obj.notes === "string" ? obj.notes.slice(0, 280) : "",
		};
	} catch {
		return { text: null, cutoff: true, subjectCropped: false, safeArea: false, unreadable: true, invalid: true, notes: "layout model returned non-JSON" };
	}
}

/* Mirrors layoutText / ocrTextAtEdge / ocrTextOutsideSafeArea / layoutNeedsOcr / layoutIssues in lib/qc-render.ts. */
const NO_TEXT = /^(?:none|no text|n\/a|na|null|nothing|-+|\.+|"+|'+)$/i;

export function layoutText(layout) {
	if (typeof layout.text === "string") {
		const own = layout.text.trim();
		return own && !NO_TEXT.test(own) ? own : "";
	}
	const quoted = /(?:^|[\s(])["'\u2018\u201c]([^"'\u2019\u201d]{2,80})["'\u2019\u201d](?=$|[\s.,;:!?)])/.exec(layout.notes ?? "");
	return quoted ? quoted[1].trim() : "";
}

export const TEXT_EDGE_FRACTION = 0.02;
export const SAFE_TOP_FRACTION = 0.1;
export const SAFE_BOTTOM_FRACTION = 0.15;

export function ocrTextAtEdge(ocr) {
	const ex = ocr.width * TEXT_EDGE_FRACTION;
	const ey = ocr.height * TEXT_EDGE_FRACTION;
	return ocr.lines.some((l) => l.x <= ex || l.y <= ey || l.x + l.width >= ocr.width - ex || l.y + l.height >= ocr.height - ey);
}

export function ocrTextOutsideSafeArea(ocr) {
	const top = ocr.height * SAFE_TOP_FRACTION;
	const bottom = ocr.height * (1 - SAFE_BOTTOM_FRACTION);
	return ocr.lines.some((l) => l.y < top || l.y + l.height > bottom);
}

export function layoutNeedsOcr(layout) {
	return !layout.invalid && layoutText(layout) !== "" && (layout.cutoff || !layout.safeArea);
}

/** What one layout verdict adds to the QC result: text issues need named words (and OCR agreement when it ran). */
export function layoutIssues(layout, t, question, ocr) {
	const at = `t=${t.toFixed(2)}`;
	const issues = [];
	const notes = [];
	if (layout.invalid) {
		issues.push(`${at}: layout review failed (the model did not answer in JSON)`);
	} else {
		const words = layoutText(layout);
		if (words) {
			const label = `"${words.length > 40 ? `${words.slice(0, 40)}…` : words}"`;
			if (layout.cutoff) {
				if (!ocr || ocrTextAtEdge(ocr)) issues.push(`${at}: text cutoff (${label})`);
				else notes.push(`${at}: text cutoff flagged for ${label}, but no text line reaches the frame edge`);
			}
			if (!layout.safeArea) {
				if (!ocr || ocrTextOutsideSafeArea(ocr)) issues.push(`${at}: text outside 9:16 safe area (${label})`);
				else notes.push(`${at}: safe area flagged for ${label}, but no text line is in the top or bottom band`);
			}
			if (layout.unreadable) issues.push(`${at}: unreadable text (${label})`);
		} else if (layout.cutoff || !layout.safeArea || layout.unreadable) {
			notes.push(`${at}: text flags ignored, the model named no text on screen${layout.notes ? ` (${layout.notes})` : ""}`);
		}
		if (layout.subjectCropped || (layout.cutoff && !words)) notes.push(`${at}: subject cut by the frame edge`);
	}
	const onScreenMissing = Boolean(question) && layout.onScreen === false;
	if (onScreenMissing) issues.push(`${at}: on-screen CTA missing`);
	return { onScreenMissing, issues, notes };
}


/* ------------------------------------------------------------------ */
/*  Render gate (mirror of lib/render-gate.ts)                         */
/* ------------------------------------------------------------------ */

export const BLACK_FRAME_MEAN_LUMA = 12;
export const BLANK_FRAME_MAX_LUMA = 24;
export const BLACK_RENDER_FRACTION = 0.75;
export const SILENT_PEAK = 0.001;

export function renderGateSampleTimes(durationSec, count = 8) {
	const dur = Number(durationSec);
	if (!Number.isFinite(dur) || dur <= 0) return [0];
	const n = Math.max(1, Math.floor(count));
	const out = [];
	for (let i = 0; i < n; i++) {
		const t = ((i + 0.5) / n) * dur;
		out.push(Math.round(Math.min(Math.max(0, dur - 0.05), t) * 100) / 100);
	}
	return [...new Set(out)];
}

export function durationTolerance(expectedSec) {
	return Math.max(1, Math.abs(expectedSec) * 0.05);
}

function fmtSec(sec) {
	return `${(Math.round(sec * 10) / 10).toFixed(1)} s`;
}

function positiveOrNull(n) {
	const v = Number(n);
	return Number.isFinite(v) && v > 0 ? v : null;
}

export function frameIsBlack(frame, expectsFootage) {
	if (expectsFootage) return frame.mean < BLACK_FRAME_MEAN_LUMA;
	return frame.max < BLANK_FRAME_MAX_LUMA;
}

export function blackIssue(frames, expectsFootage) {
	const known = frames.filter((f) => Number.isFinite(f.mean) && Number.isFinite(f.max));
	if (known.length === 0) return { issue: null, fraction: null };
	const black = known.filter((f) => frameIsBlack(f, expectsFootage)).length;
	const fraction = black / known.length;
	if (fraction < BLACK_RENDER_FRACTION) return { issue: null, fraction };
	const message =
		black === known.length
			? `render came out black for the whole video (${black} of ${known.length} sampled frames)`
			: `render is black for most of the video (${black} of ${known.length} sampled frames)`;
	return { issue: { code: "black", message }, fraction };
}

export function audioIssue(audio, expectsAudio) {
	if (!expectsAudio || !audio) return null;
	if (!audio.hasTrack) return { code: "no_audio", message: "render has no sound (the file has no audio track)" };
	if (audio.peak != null && audio.peak < SILENT_PEAK) {
		return { code: "silent", message: "render has no sound (the audio track is silent)" };
	}
	return null;
}

export function durationIssues(durationSec, expected) {
	const file = positiveOrNull(durationSec);
	if (file == null) return [];
	const issues = [];
	const timeline = positiveOrNull(expected.timelineSec);
	if (timeline != null && Math.abs(file - timeline) > durationTolerance(timeline)) {
		issues.push({ code: "length_mismatch", message: `render is ${fmtSec(file)}, the timeline is ${fmtSec(timeline)}` });
	}
	const span = positiveOrNull(expected.clipSpanSec);
	if (span != null) {
		const slot = positiveOrNull(expected.footageSec);
		const want = slot != null ? Math.min(span, slot) : span;
		if (file < want - durationTolerance(want)) {
			issues.push({
				code: "too_short",
				message: `render is ${fmtSec(file)}, expected ${fmtSec(want)}${want === span ? " (the clip's span)" : ""}`,
			});
		}
	}
	return issues;
}

export function renderGateVerdict(probe, expected = {}) {
	const issues = [];
	const black = blackIssue(probe.frames ?? [], expected.expectsFootage === true);
	if (black.issue) issues.push(black.issue);
	const sound = audioIssue(probe.audio, expected.expectsAudio === true);
	if (sound) issues.push(sound);
	issues.push(...durationIssues(probe.durationSec, expected));
	return { pass: issues.length === 0, issues, durationSec: positiveOrNull(probe.durationSec), blackFraction: black.fraction };
}

export function qcExpectationsFromArgs(args) {
	const raw = args?.expect && typeof args.expect === "object" ? args.expect : {};
	return {
		timelineSec: positiveOrNull(raw.timelineSec),
		clipSpanSec: positiveOrNull(raw.clipSpanSec),
		footageSec: positiveOrNull(raw.footageSec),
		expectsFootage: raw.expectsFootage === true,
		expectsAudio: raw.expectsAudio === true,
	};
}

/** Mean and brightest Rec. 601 luma of packed RGB (stride 3) or RGBA (stride 4) pixels. */
export function lumaOfPixels(bytes, stride = 3) {
	let sum = 0;
	let max = 0;
	let n = 0;
	for (let i = 0; i + 2 < bytes.length; i += stride) {
		const y = 0.299 * bytes[i] + 0.587 * bytes[i + 1] + 0.114 * bytes[i + 2];
		sum += y;
		if (y > max) max = y;
		n++;
	}
	return n === 0 ? { mean: 0, max: 0 } : { mean: sum / n, max };
}

/** `max_volume: -91.0 dB` / `mean_volume: -70.2 dB` from volumedetect → linear peak and RMS. */
export function parseVolumeDetect(stderr) {
	const text = String(stderr ?? "");
	const max = /max_volume:\s*(-?inf|-?[\d.]+)\s*dB/i.exec(text);
	const mean = /mean_volume:\s*(-?inf|-?[\d.]+)\s*dB/i.exec(text);
	const lin = (m) => {
		if (!m) return null;
		if (/inf/i.test(m[1])) return 0;
		const db = Number(m[1]);
		return Number.isFinite(db) ? 10 ** (db / 20) : null;
	};
	return { peak: lin(max), rms: lin(mean) };
}

function runCapture(cmd, args, timeoutMs = 120_000) {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
		trackChild(child);
		const out = [];
		let err = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
		child.stdout.on("data", (d) => out.push(d));
		child.stderr.on("data", (d) => {
			err += d.toString();
			if (err.length > 64_000) err = err.slice(-32_000);
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout: Buffer.concat(out), stderr: err });
		});
		child.on("error", () => {
			clearTimeout(timer);
			resolve({ code: -1, stdout: Buffer.alloc(0), stderr: err });
		});
	});
}

/** Frames, audio level and duration of the file, for the gate. Unmeasurable parts come back null. */
export async function probeRenderFile(videoBytes, durationSec) {
	const dir = await mkdtemp(join(tmpdir(), "qc-gate-"));
	const vid = join(dir, "in.mp4");
	try {
		await writeFile(vid, videoBytes);
		const frames = [];
		for (const t of renderGateSampleTimes(durationSec)) {
			throwIfJobCancelled();
			const r = await runCapture("ffmpeg", ["-v", "error", "-ss", String(t), "-i", vid, "-frames:v", "1", "-vf", "scale=64:64,format=rgb24", "-f", "rawvideo", "pipe:1"], 30_000);
			if (r.code !== 0 || r.stdout.length < 64 * 64 * 3) continue;
			frames.push({ time: t, ...lumaOfPixels(r.stdout, 3) });
		}
		let audio = null;
		const streams = await runCapture("ffprobe", ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", vid], 30_000);
		if (streams.code === 0) {
			const hasTrack = streams.stdout.toString().trim().length > 0;
			audio = { hasTrack, peak: null, rms: null };
			if (hasTrack) {
				const vol = await runCapture("ffmpeg", ["-v", "info", "-t", "600", "-i", vid, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"], 120_000);
				const levels = parseVolumeDetect(vol.stderr);
				audio = { hasTrack, peak: levels.peak, rms: levels.rms };
			}
		}
		return { durationSec: positiveOrNull(durationSec), frames, audio };
	} catch (e) {
		console.warn("[qc] render gate probe failed (treated as unknown):", e?.message ?? e);
		return { durationSec: positiveOrNull(durationSec), frames: [], audio: null };
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

export async function runQcOnVideo(opts) {
	const videoBytes = opts.videoBytes;
	const uploadUrl = opts.uploadUrl ?? null;
	const durationSec = await probeVideoDuration(videoBytes);
	// The cheap checks on the file come first: a black, silent or short render
	// fails here, and the layout model is not asked about it.
	const probe = await probeRenderFile(videoBytes, durationSec);
	const render = renderGateVerdict(probe, qcExpectationsFromArgs({ expect: opts.expect }));
	const renderBlack = render.issues.some((i) => i.code === "black");
	const beats = beatWindows(opts.beats, durationSec);
	const beatTimes = beatSampleTimes(beats, durationSec);
	const times = Array.isArray(opts.times) && opts.times.length
		? opts.times
		: [...new Set([...qcSampleTimes(durationSec), ...beatTimes].map((t) => Number(t.toFixed(2))))].sort((a, b) => a - b);
	const layoutTimes = [
		times[0] ?? 0,
		times[Math.floor(times.length / 2)] ?? durationSec / 2,
		times[times.length - 1] ?? durationSec,
	];
	const brandTerms = Array.isArray(opts.brandTerms) ? opts.brandTerms.map(String).filter(Boolean) : [];
	const frames = [];
	const issues = render.issues.map((i) => i.message);
	let nsfw = false;
	let nudity = false;

	// A black file has nothing for the nudity check to look at.
	for (const t of renderBlack ? [] : times) {
		throwIfJobCancelled();
		const jpeg = await extractJpegFrame(videoBytes, { ss: t });
		let imageUrl = null;
		if (uploadUrl) {
			const part = `t${t.toFixed(2).replace(".", "p")}`;
			const u = new URL(uploadUrl);
			u.searchParams.set("part", part);
			u.searchParams.set("ext", "jpg");
			imageUrl = await uploadJobArtifact(u.toString(), jpeg, "image/jpeg");
		}
		let nude = {
			pass: true,
			nsfw: false,
			kind: null,
			issues: [],
			skipped: nudenetReady() ? null : "nudenet-missing",
		};
		if (nudenetReady()) {
			nude = await detectNudenetJpeg(jpeg);
		}
		if (nude.nsfw) nsfw = true;
		if (nude.kind === "nudity") {
			nudity = true;
			issues.push(`t=${t.toFixed(2)}: ${nude.issues.join(", ")}`);
		}
		frames.push({
			time: t,
			imageUrl,
			nudity: nude,
			layout: null,
		});
	}

	const vision = llmVisionReady() && render.pass;
	const question = typeof opts.question === "string" ? opts.question.trim() : "";
	let onScreenOk = true;
	const notes = [];
	if (vision && !nudity) {
		for (const t of layoutTimes) {
			throwIfJobCancelled();
			const jpeg = await extractJpegFrame(videoBytes, { ss: t });
			const b64 = Buffer.from(jpeg).toString("base64");
			const extra = question
				? ` Also: ${question} Include onScreen:boolean.`
				: "";
			const out = await completeLlm({
				systemPrompt: LAYOUT_SYSTEM,
				prompt: `Frame at ${t.toFixed(2)}s of a rendered social clip. JSON only.${extra}`,
				images: [{ mime: "image/jpeg", b64 }],
				temperature: 0,
				maxTokens: 320,
			});
			const layout = parseLayout(out.text);
			const row = frames.find((f) => Math.abs(f.time - t) < 0.05) ?? frames[0];
			if (row) row.layout = layout;
			// A text flag is checked against PP-OCR: a cutoff needs a line at
			// the frame edge, a safe-area flag a line in the UI bands.
			let ocr = null;
			if (layoutNeedsOcr(layout) && textOcrReady()) {
				try {
					const { rgb, width, height } = await jpegToRgbForOcr(jpeg);
					ocr = { lines: await readFrameText(rgb, width, height), width, height };
					if (row) row.ocrText = ocr.lines.map((l) => l.text);
				} catch (e) {
					console.warn("[qc] layout OCR check failed (the model's named text stands):", e?.message ?? e);
					ocr = null;
				}
			}
			const found = layoutIssues(layout, t, question, ocr);
			if (found.onScreenMissing) onScreenOk = false;
			issues.push(...found.issues);
			notes.push(...found.notes);
		}
	}

	// Beats: the layout model answers each beat's own question on a frame inside
	// its window, and PP-OCR reads the frames so "FOLDHOME on screen by 8 s,
	// spelled right" is a text match with a timestamp.
	const beatResults = [];
	if (beats.length > 0 && !nudity && render.pass) {
		const ocr = textOcrReady();
		for (const beat of beats) {
			const mid = (beat.startSec + beat.endSec) / 2;
			const sampleAt = [beat.startSec + 0.1, mid, beat.endSec - 0.1].filter((t) => t >= 0 && t <= durationSec);
			const result = { id: beat.id, label: beat.label, startSec: beat.startSec, endSec: beat.endSec, onScreen: null, text: null, issues: [] };
			const at = `t=${beat.startSec.toFixed(1)}–${beat.endSec.toFixed(1)} (${beat.label})`;
			const question = beatQuestion(beat);
			if (vision && question) {
				const jpeg = await extractJpegFrame(videoBytes, { ss: mid });
				const out = await completeLlm({
					systemPrompt: LAYOUT_SYSTEM,
					prompt: `Frame at ${mid.toFixed(2)}s, inside the "${beat.label}" beat of a campaign clip. JSON only. Also: ${question}`,
					images: [{ mime: "image/jpeg", b64: Buffer.from(jpeg).toString("base64") }],
					temperature: 0,
					maxTokens: 320,
				});
				const layout = parseLayout(out.text);
				result.onScreen = layout.onScreen;
				if (layout.onScreen === false) {
					result.issues.push(`${at}: ${beat.visualAny.length ? `${beat.visualAny.join(" or ")} not seen` : "required text not on screen"}`);
				}
			}
			const wanted = beat.onScreenAny;
			if (ocr && (wanted.length || (brandTerms.length && /\bbrand\b|say|shown|name|logo/i.test(beat.label)))) {
				let verdict = { status: "missing", lines: [] };
				for (const t of sampleAt) {
					throwIfJobCancelled();
					const jpeg = await extractJpegFrame(videoBytes, { ss: t });
					const { rgb, width, height } = await jpegToRgbForOcr(jpeg);
					const lines = await readFrameText(rgb, width, height);
					verdict = brandTextVerdict(lines, wanted, wanted.length ? [] : brandTerms);
					if (verdict.status === "found") break;
				}
				result.text = verdict.status;
				if (verdict.status === "missing") {
					result.issues.push(`${at}: "${(wanted[0] ?? brandTerms[0]) ?? ""}" not on screen before ${beat.endSec.toFixed(1)}s`);
					onScreenOk = false;
				} else if (verdict.status === "misspelled") {
					result.issues.push(`${at}: "${verdict.term}" read as "${verdict.read}" — misspelled`);
					onScreenOk = false;
				}
			} else if (!ocr && wanted.length) {
				result.text = "ocr-missing";
			}
			issues.push(...result.issues);
			beatResults.push(result);
		}
	}

	const pass = !nudity && issues.length === 0;
	return {
		ok: true,
		durationSec,
		frames,
		...(beats.length ? { beats: beatResults } : {}),
		verdict: {
			pass,
			nsfw,
			kind: nudity ? "nudity" : null,
			issues,
			...(notes.length ? { notes } : {}),
			visionReady: vision,
			nudenetReady: nudenetReady(),
			onScreenOk,
			...(beats.length ? { beatsChecked: beatResults.length, ocrReady: textOcrReady() } : {}),
			render: {
				pass: render.pass,
				issues: render.issues,
				durationSec: render.durationSec,
				blackFraction: render.blackFraction,
				hasAudioTrack: probe.audio ? probe.audio.hasTrack : null,
				audioPeak: probe.audio?.peak ?? null,
				...(render.pass ? {} : { skipped: renderBlack ? "nudenet, layout" : "layout" }),
			},
		},
	};
}
