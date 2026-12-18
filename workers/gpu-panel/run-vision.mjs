/**
 * Run one media_understand job on the local Qwen3-VL server.
 * Prompt strings stay in sync with lib/vision/understand.ts and
 * workers/ai-image-video/src/vision-job.mjs.
 */

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VISION_MAX_IMAGES = 4;
const VISION_MAX_TOKENS = 768;
const VISION_LONG_SIDE = 768;
const VISION_TEMPERATURE = 0;
const VISION_NON_JSON_ERROR = "vision model returned non-JSON";
const VISION_LOOK_SYSTEM = `You are a visual understanding model. Look only at the still frames labeled Picture 1…N. Reply with a single JSON object, no markdown, containing only the fields the question asks for.`;

const VISION_SYSTEM_BY_MODE = {
	describe: `You are a visual understanding model. Look only at the still frames labeled Picture 1…N. Reply with a single JSON object, no markdown:
{"caption":string,"setting":string,"action":string,"mood":string,"camera":string,"people":string[],"logos":string[],"products":string[],"onScreenText":string}
Rules:
- caption: one or two sentences of what is in the pictures.
- setting: place / background.
- action: who is doing what.
- mood: tone.
- camera: angle / framing (wide, close-up, etc.).
- people: names of recognisable public figures or named characters, else empty. Never describe people here.
- logos: brand names or logos visible, else empty.
- products: named products visible (brand and model), else empty.
- onScreenText: visible text (titles, captions, signs, UI) exactly, in reading order. Empty string if none.`,
	objects: `You are a visual understanding model. Look only at the still frames labeled Picture 1…N. Reply with a single JSON object, no markdown:
{"people":string[],"products":string[],"logos":string[],"furniture":string[],"other":string[]}
Rules:
- Name what you can see. Language labels only — no bounding boxes.
- people / products / logos / furniture / other: short noun phrases, empty arrays if none.`,
	ocr: `You are a visual understanding model. Look only at the still frames labeled Picture 1…N. Reply with a single JSON object, no markdown:
{"text":string}
Rules:
- text: transcribe visible text (signs, captions, UI) exactly, in reading order. Empty string if none.`,
	ask: `You are a visual understanding model. Look only at the still frames labeled Picture 1…N. Reply with a single JSON object, no markdown:
{"answer":string,"evidence":string}
Rules:
- answer: a direct answer to the user's question.
- evidence: one short sentence of what in the pictures supports that answer.`,
	compare: `You are a visual understanding model. Look only at the still frames labeled Picture 1…N. Reply with a single JSON object, no markdown:
{"samePerson":boolean,"sameProduct":boolean,"differences":string[]}
Rules:
- samePerson: true if the same person appears across the pictures.
- sameProduct: true if the same product or logo appears across the pictures.
- differences: short bullets of what changed. Empty if nothing meaningful changed.`,
};

export async function runMediaUnderstand(opts) {
	const { app, token, instanceId, job } = opts;
	const jobId = job.jobId || job.id;
	if (!app || !token || !jobId) return;
	await patch(app, token, instanceId, { jobId, status: "running" });
	try {
		await waitForHealth(8081, 180_000);
		if (job.args?.clipTimeline === true) {
			const out = await runLocalClipTimeline(job, async (message) => {
				await patch(app, token, instanceId, {
					jobId,
					status: "running",
					progress: { message },
				});
			});
			await patch(app, token, instanceId, {
				jobId,
				status: "done",
				result: { ok: true, ...out, visionReady: true },
			});
			return;
		}
		const built = await collectFrames(job.args ?? {}, job.uploadUrl ?? null);
		const mode = parseVisionMode(job.args?.mode);
		const question =
			typeof job.args?.question === "string" && job.args.question.trim()
				? job.args.question.trim()
				: undefined;
		const labels = built.map((frame) => frame.label);
		const omitMinor = job.args?.__omitMinor === true;
		const prompt = visionUserPrompt({ mode, question, labels });
		const content = built.map((frame) => ({
			type: "image_url",
			image_url: { url: `data:image/jpeg;base64,${Buffer.from(frame.jpeg).toString("base64")}` },
		}));
		content.push({ type: "text", text: prompt });
		const json = await completeVision({
			messages: [
				{ role: "system", content: omitMinor && mode === "ask" ? VISION_LOOK_SYSTEM : VISION_SYSTEM_BY_MODE[mode] },
				{ role: "user", content },
			],
		});
		const text = String(json?.choices?.[0]?.message?.content ?? "");
		const parsed = parseVisionStructured(mode, text);
		if (omitMinor && parsed.ok && parsed.structured && "answer" in parsed.structured) {
			const answer = String(parsed.structured.answer ?? "").trim();
			const raw = text.trim();
			parsed.structured = {
				...parsed.structured,
				answer: answer || raw,
			};
		}
		const frames = built.map((frame) => ({
			label: frame.label,
			time: frame.time ?? null,
			imageUrl: frame.imageUrl ?? null,
		}));
		await patch(app, token, instanceId, {
			jobId,
			status: "done",
			result: parsed.ok
				? { ok: true, mode, text, structured: parsed.structured, frames, visionReady: true }
				: {
						ok: false,
						mode,
						error: parsed.error,
						text,
						structured: null,
						frames,
						visionReady: true,
					},
		});
	} catch (err) {
		await patch(app, token, instanceId, {
			jobId,
			status: "error",
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

async function collectFrames(args, uploadUrl) {
	const imageUrls = Array.isArray(args.images)
		? args.images.filter((url) => typeof url === "string" && url.trim())
		: [];
	const videoUrl =
		typeof args.videoUrl === "string" && args.videoUrl.trim()
			? args.videoUrl.trim()
			: typeof args.trimmed_video_url === "string" && args.trimmed_video_url.trim()
				? args.trimmed_video_url.trim()
				: "";
	const frames = [];
	if (imageUrls.length > 0) {
		const limited = imageUrls.slice(0, VISION_MAX_IMAGES);
		for (let i = 0; i < limited.length; i++) {
			const bytes = await fetchBytes(limited[i]);
			const jpeg = await scaleJpegLongSide(bytes, VISION_LONG_SIDE);
			const imageUrl = await uploadFrame(uploadUrl, jpeg, `p${i + 1}`);
			frames.push({
				label: `Picture ${i + 1}`,
				imageUrl,
				jpeg,
			});
		}
	} else if (videoUrl) {
		const videoBytes = await fetchBytes(videoUrl);
		const durationSec = await probeVideoDuration(videoBytes);
		const requested = Array.isArray(args.times)
			? args.times.filter((t) => typeof t === "number" && Number.isFinite(t) && t >= 0)
			: [];
		const times = (requested.length ? requested : defaultVideoTimes(durationSec)).slice(
			0,
			VISION_MAX_IMAGES,
		);
		for (let i = 0; i < times.length; i++) {
			const t = times[i];
			const raw = await extractJpegFrame(videoBytes, { ss: t });
			const jpeg = await scaleJpegLongSide(raw, VISION_LONG_SIDE);
			const imageUrl = await uploadFrame(uploadUrl, jpeg, `t${t.toFixed(2).replace(".", "p")}`);
			frames.push({
				label: `Picture ${i + 1} (t=${t.toFixed(2)}s)`,
				time: t,
				imageUrl,
				jpeg,
			});
		}
	} else {
		throw new Error("images or videoUrl is required");
	}
	if (frames.length === 0) throw new Error("no frames to understand");
	return frames;
}

function parseVisionMode(raw) {
	const s = String(raw ?? "")
		.trim()
		.toLowerCase();
	if (s === "objects" || s === "ocr" || s === "ask" || s === "compare") return s;
	return "describe";
}

function visionUserPrompt(opts) {
	const labeled = opts.labels.length ? opts.labels.join("; ") : "the attached stills";
	const extra =
		typeof opts.question === "string" && opts.question.trim()
			? ` Additional instruction: ${opts.question.trim()}`
			: "";
	if (opts.mode === "ask") {
		return `Pictures: ${labeled}. Question: ${String(opts.question ?? "").trim() || "What is in these pictures?"}. JSON only.`;
	}
	return `Pictures: ${labeled}.${extra} JSON only.`;
}

function sliceJson(text) {
	const raw = String(text ?? "").trim();
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	return start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
}

function asString(v, max = 2000) {
	if (typeof v !== "string") return "";
	return v.trim().slice(0, max);
}

function asStringList(v, maxItems = 40) {
	if (!Array.isArray(v)) return [];
	return v
		.filter((x) => typeof x === "string" && x.trim() !== "")
		.map((x) => x.trim().slice(0, 200))
		.slice(0, maxItems);
}

function parseVisionStructured(mode, text) {
	let obj = {};
	try {
		obj = JSON.parse(sliceJson(text));
	} catch {
		return { ok: false, error: VISION_NON_JSON_ERROR };
	}
	if (!obj || typeof obj !== "object") return { ok: false, error: VISION_NON_JSON_ERROR };
	let structured;
	if (mode === "describe") {
		structured = {
			caption: asString(obj.caption),
			setting: asString(obj.setting),
			action: asString(obj.action),
			mood: asString(obj.mood),
			camera: asString(obj.camera),
			people: asStringList(obj.people, 12),
			logos: asStringList(obj.logos, 12),
			products: asStringList(obj.products, 12),
			onScreenText: asString(obj.onScreenText, 2000),
		};
	} else if (mode === "objects") {
		structured = {
			people: asStringList(obj.people),
			products: asStringList(obj.products),
			logos: asStringList(obj.logos),
			furniture: asStringList(obj.furniture),
			other: asStringList(obj.other),
		};
	} else if (mode === "ocr") {
		structured = { text: asString(obj.text, 8000) };
	} else if (mode === "ask") {
		structured = { answer: asString(obj.answer), evidence: asString(obj.evidence) };
	} else {
		structured = {
			samePerson: obj.samePerson === true,
			sameProduct: obj.sameProduct === true,
			differences: asStringList(obj.differences),
		};
	}
	return { ok: true, structured };
}

function defaultVideoTimes(durationSec) {
	const dur = Math.max(0.1, Number(durationSec) || 0.1);
	const raw = [0, Math.min(dur * 0.5, dur), Math.max(0, dur - 0.05)];
	const seen = new Set();
	const out = [];
	for (const t of raw) {
		const x = Math.max(0, Math.min(dur, t));
		const key = x.toFixed(2);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(x);
	}
	return out;
}

async function fetchBytes(url) {
	let res;
	try {
		res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
	} catch (e) {
		const cause = e?.cause?.code || e?.cause?.message || e?.message || e;
		throw new Error(`fetch failed ${url}: ${cause}`);
	}
	if (!res.ok) throw new Error(`fetch ${res.status} ${url}`);
	return new Uint8Array(await res.arrayBuffer());
}

function runFfmpeg(args, timeoutMs = 120_000) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-y", ...args], { stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// gone
			}
			reject(new Error(`ffmpeg timeout: ${stderr.slice(-400)}`));
		}, timeoutMs);
		child.on("exit", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error(`ffmpeg ${code}: ${stderr.slice(-400)}`));
		});
		child.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
	});
}

async function scaleJpegLongSide(imageBytes, longSide) {
	const cap = Math.max(64, Math.round(Number(longSide) || 768));
	const dir = await mkdtemp(join(tmpdir(), "ec-jpeg-"));
	const src = join(dir, "in.bin");
	const dest = join(dir, "out.jpg");
	try {
		await writeFile(src, imageBytes);
		await runFfmpeg([
			"-i",
			src,
			"-vf",
			`scale=${cap}:${cap}:force_original_aspect_ratio=decrease`,
			"-q:v",
			"3",
			dest,
		]);
		return new Uint8Array(await readFile(dest));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function extractJpegFrame(videoBytes, opts) {
	const dir = await mkdtemp(join(tmpdir(), "ec-frame-"));
	const vid = join(dir, "in.mp4");
	const out = join(dir, "frame.jpg");
	try {
		await writeFile(vid, videoBytes);
		const ss = typeof opts.ss === "number" && opts.ss > 0 ? opts.ss : 0;
		const args =
			ss > 0
				? ["-ss", String(ss), "-i", vid, "-vframes", "1", "-q:v", "3", out]
				: ["-i", vid, "-vframes", "1", "-q:v", "3", out];
		await runFfmpeg(args);
		return new Uint8Array(await readFile(out));
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function probeVideoDuration(videoBytes) {
	const dir = await mkdtemp(join(tmpdir(), "ec-probe-"));
	const vid = join(dir, "in.mp4");
	try {
		await writeFile(vid, videoBytes);
		return await new Promise((resolve, reject) => {
			const child = spawn(
				"ffprobe",
				["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", vid],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			let out = "";
			let err = "";
			child.stdout?.on("data", (d) => {
				out += String(d);
			});
			child.stderr?.on("data", (d) => {
				err += String(d);
			});
			child.on("exit", (code) => {
				const n = Number(out.trim());
				if (code === 0 && Number.isFinite(n) && n > 0) resolve(n);
				else reject(new Error(`ffprobe duration ${code}: ${err || out}`));
			});
			child.on("error", reject);
		});
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}

async function uploadFrame(uploadUrl, jpeg, part) {
	if (!uploadUrl) return null;
	const u = new URL(uploadUrl);
	u.searchParams.set("part", part);
	u.searchParams.set("ext", "jpg");
	try {
		const sign = await fetch(u.toString(), { method: "GET" });
		if (!sign.ok) return null;
		const signed = await sign.json().catch(() => ({}));
		if (!signed.putUrl) return null;
		const put = await fetch(signed.putUrl, {
			method: "PUT",
			headers: { "Content-Type": "image/jpeg", "x-upsert": "true" },
			body: jpeg,
		});
		return put.ok ? (signed.publicUrl ?? null) : null;
	} catch {
		return null;
	}
}

function postCompletion(body, timeoutMs) {
	const payload = JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const req = httpRequest(
			{
				hostname: "127.0.0.1",
				port: 8081,
				path: "/v1/chat/completions",
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(payload),
				},
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					clearTimeout(timer);
					const text = Buffer.concat(chunks).toString("utf8");
					let json = null;
					try {
						json = JSON.parse(text);
					} catch {
						json = null;
					}
					resolve({ ok: (res.statusCode ?? 502) >= 200 && (res.statusCode ?? 502) < 300, status: res.statusCode ?? 502, json });
				});
				res.on("error", (e) => {
					clearTimeout(timer);
					reject(e);
				});
			},
		);
		const timer = setTimeout(() => {
			req.destroy();
			reject(new Error("vision completion timed out"));
		}, timeoutMs);
		req.on("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		req.write(payload);
		req.end();
	});
}

function loading(status, json) {
	if (status === 503) return true;
	const raw = json && typeof json === "object" ? json.error?.message || json.error || json.status : json;
	return /loading model/i.test(String(raw ?? ""));
}

async function completeVision(opts) {
	const body = {
		messages: opts.messages,
		max_tokens: opts.maxTokens > 0 ? opts.maxTokens : VISION_MAX_TOKENS,
		temperature: VISION_TEMPERATURE,
		chat_template_kwargs: { enable_thinking: false },
	};
	const deadline = Date.now() + 180_000;
	for (;;) {
		const res = await postCompletion(body, 180_000);
		if (res.ok && res.json) return res.json;
		if (loading(res.status, res.json) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 800));
			continue;
		}
		const message = res.json?.error?.message || res.json?.error || `vision server ${res.status}`;
		throw new Error(String(message));
	}
}

export async function askVision(opts) {
	await waitForHealth(8081, 180_000);
	const jpeg = Buffer.from(opts.jpeg).toString("base64");
	const json = await completeVision({
		maxTokens: opts.maxTokens,
		messages: [
			{ role: "system", content: opts.system },
			{
				role: "user",
				content: [
					{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg}` } },
					{ type: "text", text: opts.prompt },
				],
			},
		],
	});
	return String(json?.choices?.[0]?.message?.content ?? "");
}

async function waitForHealth(port, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/health`);
			if (res.ok) return;
		} catch {
			// model still loading
		}
		await new Promise((r) => setTimeout(r, 1000));
	}
	throw new Error("Qwen3-VL did not become ready");
}

async function patch(app, token, instanceId, body) {
	await fetch(`${app}/api/worker/jobs?instanceId=${encodeURIComponent(instanceId)}`, {
		method: "PATCH",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ ...body, instance_id: instanceId }),
	});
}

function sceneChangesFromLog(log) {
	const changes = [];
	let pendingTime = null;
	for (const line of String(log ?? "").split("\n")) {
		const timeMatch = /pts_time:([0-9.]+)/.exec(line);
		const scoreMatch = /scene_score[=:]([0-9.]+)/.exec(line);
		if (timeMatch) pendingTime = Number(timeMatch[1]);
		if (!scoreMatch || pendingTime == null) continue;
		const score = Number(scoreMatch[1]);
		if (score >= 0.3) changes.push({ t: Math.round(pendingTime * 1000) / 1000, score });
		pendingTime = null;
	}
	return changes;
}

function ffmpegStderr(args) {
	return new Promise((resolve, reject) => {
		const child = spawn("ffmpeg", ["-y", ...args], { stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", reject);
		child.on("exit", (code) => {
			if (code === 0) resolve(stderr);
			else reject(new Error(`ffmpeg ${code}: ${stderr.slice(-300)}`));
		});
	});
}

async function describeStill(jpeg) {
	const json = await completeVision({
		maxTokens: 256,
		messages: [
			{ role: "system", content: VISION_SYSTEM_BY_MODE.describe },
			{
				role: "user",
				content: [
					{
						type: "image_url",
						image_url: { url: `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}` },
					},
					{ type: "text", text: "Pictures: Picture 1. JSON only." },
				],
			},
		],
	});
	const text = String(json?.choices?.[0]?.message?.content ?? "");
	const parsed = parseVisionStructured("describe", text);
	if (!parsed.ok) return "";
	return String(parsed.structured.caption ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
}

function coarseTimesFor(durationSec) {
	let step = 1;
	if (durationSec > 15 * 60) step = 60;
	else if (durationSec > 5 * 60) step = 30;
	else if (durationSec > 2 * 60) step = 15;
	else if (durationSec > 60) step = 10;
	else if (durationSec >= 30) step = 5;
	else if (durationSec >= 10) step = 3;
	const times = [];
	for (let t = 0; t < durationSec && times.length < 120; t += step) {
		times.push(Math.round(t * 1000) / 1000);
	}
	return times;
}

async function runLocalClipTimeline(job, onProgress) {
	const args = job.args ?? {};
	const videoUrl = String(args.videoUrl ?? args.trimmed_video_url ?? "").trim();
	if (!videoUrl) throw new Error("videoUrl is required");
	const videoBytes = await fetchBytes(videoUrl);
	const durationSec = await probeVideoDuration(videoBytes);
	const dir = await mkdtemp(join(tmpdir(), "ec-scene-"));
	const videoPath = join(dir, "in.mp4");
	try {
		await writeFile(videoPath, videoBytes);
		const requested = Array.isArray(args.times)
			? args.times.filter((t) => typeof t === "number" && t >= 0).slice(0, 120)
			: [];
		const hasWindows = Array.isArray(args.windows) && args.windows.length > 0;
		const times = requested.length
			? requested
			: hasWindows
				? []
				: coarseTimesFor(durationSec);
		const frames = [];
		for (const t of times) {
			if (onProgress) await onProgress(`Describing ${t}s`);
			const raw = await extractJpegFrame(videoBytes, { ss: t, durationSec });
			const jpeg = await scaleJpegLongSide(raw, VISION_LONG_SIDE);
			const description = await describeStill(jpeg);
			if (!description) continue;
			const frame = { t, description };
			if (args.keepImages !== false) {
				const imageUrl = await uploadFrame(
					job.uploadUrl ?? null,
					jpeg,
					`t${Number(t).toFixed(2).replace(".", "p")}`,
				);
				if (imageUrl) frame.imageUrl = imageUrl;
			}
			frames.push(frame);
		}
		const sceneChanges = [];
		for (const window of Array.isArray(args.windows) ? args.windows : []) {
			const fromSec = Number(window?.fromSec);
			const toSec = Number(window?.toSec);
			if (!(toSec > fromSec)) continue;
			let log = "";
			try {
				log = await ffmpegStderr([
					"-hide_banner",
					"-copyts",
					"-ss",
					String(fromSec),
					"-to",
					String(toSec),
					"-i",
					videoPath,
					"-vf",
					"select='gt(scene,0.3)',showinfo",
					"-an",
					"-f",
					"null",
					"-",
				]);
			} catch {
				log = "";
			}
			sceneChanges.push(...sceneChangesFromLog(log));
		}
		return { durationSec, frames, sceneChanges };
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => {});
	}
}
