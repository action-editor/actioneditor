/**
 * Qwen visual understand: stills or sampled video frames → one completeLlm
 * call. Keep system-prompt strings in sync with lib/vision-understand.ts.
 */

import {
	extractJpegFrame,
	probeVideoDuration,
	scaleJpegLongSide,
} from "./ffmpeg-media.mjs";
import { completeLlm, llmVisionReady } from "./llm-runtime.mjs";
import { uploadJobArtifact } from "./artifact-upload.mjs";
import { throwIfJobCancelled } from "./job-cancel.mjs";

const VISION_MAX_IMAGES = 4;
const VISION_MAX_TOKENS = 768;
/** 1280px stills burned the full 8-minute completion budget on vision prefill. */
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

function parseVisionMode(raw) {
	const s = String(raw ?? "")
		.trim()
		.toLowerCase();
	if (s === "objects" || s === "ocr" || s === "ask" || s === "compare") return s;
	return "describe";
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
	if (!obj || typeof obj !== "object") {
		return { ok: false, error: VISION_NON_JSON_ERROR };
	}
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
		structured = {
			answer: asString(obj.answer),
			evidence: asString(obj.evidence),
		};
	} else {
		structured = {
			samePerson: obj.samePerson === true,
			sameProduct: obj.sameProduct === true,
			differences: asStringList(obj.differences),
		};
	}
	return { ok: true, structured };
}

function visionUserPrompt(opts) {
	const labeled = opts.labels.length
		? opts.labels.join("; ")
		: "the attached stills";
	const extra =
		typeof opts.question === "string" && opts.question.trim()
			? ` Additional instruction: ${opts.question.trim()}`
			: "";
	if (opts.mode === "ask") {
		return `Pictures: ${labeled}. Question: ${String(opts.question ?? "").trim() || "What is in these pictures?"}. JSON only.`;
	}
	return `Pictures: ${labeled}.${extra} JSON only.`;
}

async function fetchBytes(url) {
	let res;
	try {
		res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
	} catch (e) {
		const cause = e?.cause?.code || e?.cause?.message || e?.message || e;
		throw new Error(`fetch failed ${url}: ${cause}`);
	}
	if (!res.ok) throw new Error(`fetch ${res.status} ${url}`);
	return new Uint8Array(await res.arrayBuffer());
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

async function uploadFrame(uploadUrl, jpeg, part) {
	if (!uploadUrl) return null;
	const u = new URL(uploadUrl);
	u.searchParams.set("part", part);
	u.searchParams.set("ext", "jpg");
	return uploadJobArtifact(u.toString(), jpeg, "image/jpeg");
}

export async function runVisionUnderstand(opts) {
	if (!llmVisionReady()) {
		throw new Error(
			"qwen3vl-8b is not on disk — prefetch qwen3vl-8b first",
		);
	}
	const mode = parseVisionMode(opts.mode);
	const omitMinor = opts.omitMinor === true;
	const question =
		typeof opts.question === "string" && opts.question.trim()
			? opts.question.trim()
			: undefined;
	const uploadUrl = opts.uploadUrl ?? null;
	const frames = [];
	const imageUrls = Array.isArray(opts.images)
		? opts.images.filter((u) => typeof u === "string" && u.trim())
		: [];
	const videoUrl =
		typeof opts.videoUrl === "string" && opts.videoUrl.trim()
			? opts.videoUrl.trim()
			: "";

	if (imageUrls.length > 0) {
		const limited = imageUrls.slice(0, VISION_MAX_IMAGES);
		for (let i = 0; i < limited.length; i++) {
			throwIfJobCancelled();
			const bytes = await fetchBytes(limited[i]);
			const jpeg = await scaleJpegLongSide(bytes, VISION_LONG_SIDE);
			const imageUrl = await uploadFrame(uploadUrl, jpeg, `p${i + 1}`);
			frames.push({
				label: `Picture ${i + 1}`,
				imageUrl,
				sourceUrl: limited[i],
				jpeg,
			});
		}
	} else if (videoUrl) {
		const videoBytes = await fetchBytes(videoUrl);
		const durationSec = await probeVideoDuration(videoBytes);
		const requested = Array.isArray(opts.times)
			? opts.times.filter((t) => typeof t === "number" && Number.isFinite(t) && t >= 0)
			: [];
		const times = (requested.length ? requested : defaultVideoTimes(durationSec)).slice(
			0,
			VISION_MAX_IMAGES,
		);
		for (let i = 0; i < times.length; i++) {
			throwIfJobCancelled();
			const t = times[i];
			const raw = await extractJpegFrame(videoBytes, { ss: t });
			const jpeg = await scaleJpegLongSide(raw, VISION_LONG_SIDE);
			const imageUrl = await uploadFrame(
				uploadUrl,
				jpeg,
				`t${t.toFixed(2).replace(".", "p")}`,
			);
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

	if (frames.length === 0) {
		throw new Error("no frames to understand");
	}

	const labels = frames.map((f) => f.label);
	const out = await completeLlm({
		systemPrompt: omitMinor && mode === "ask" ? VISION_LOOK_SYSTEM : VISION_SYSTEM_BY_MODE[mode],
		prompt: visionUserPrompt({ mode, question, labels }),
		images: frames.map((f) => ({
			mime: "image/jpeg",
			b64: Buffer.from(f.jpeg).toString("base64"),
		})),
		temperature: VISION_TEMPERATURE,
		maxTokens: mode === "describe" ? Math.max(VISION_MAX_TOKENS, DESCRIBE_MAX_TOKENS) : VISION_MAX_TOKENS,
		...(mode === "describe" ? { schema: DESCRIBE_SCHEMA } : {}),
	});
	const parsed = parseVisionStructured(mode, out.text);
	if (omitMinor && parsed.ok && parsed.structured && "answer" in parsed.structured) {
		const answer = String(parsed.structured.answer ?? "").trim();
		const raw = String(out.text ?? "").trim();
		parsed.structured = {
			...parsed.structured,
			answer: answer || raw,
		};
	}
	const publicFrames = frames.map((f) => ({
		label: f.label,
		time: f.time ?? null,
		imageUrl: f.imageUrl,
	}));
	if (!parsed.ok) {
		return {
			ok: false,
			mode,
			error: parsed.error,
			text: String(out.text ?? ""),
			structured: null,
			frames: publicFrames,
			visionReady: true,
		};
	}
	return {
		ok: true,
		mode,
		text: String(out.text ?? ""),
		structured: parsed.structured,
		frames: publicFrames,
		visionReady: true,
	};
}

/**
 * @typedef {{ caption: string, setting: string, action: string, mood: string, camera: string, people?: string[], logos?: string[], products?: string[], onScreenText?: string }} StillDescription
 */

/** Names deduplicated case-insensitively, one line of 120 chars each, 12 at most. */
export function describeNames(list) {
	const seen = new Set();
	const out = [];
	for (const raw of Array.isArray(list) ? list : []) {
		const name = describeLine(raw).slice(0, 120);
		const key = name.toLowerCase();
		if (!name || seen.has(key)) continue;
		seen.add(key);
		out.push(name);
		if (out.length >= 12) break;
	}
	return out;
}

/** @param {number} maxLength */
const describeText = (maxLength) => ({ type: "string", maxLength });
const DESCRIBE_LINE = describeText(200);
const DESCRIBE_LONG = describeText(400);
const DESCRIBE_NAMES = { type: "array", items: describeText(60), maxItems: 6 };

/**
 * Held to valid JSON while it is written. Without it, a frame with two pieces
 * of on-screen text came back as `"onScreenText": "FOLDHOME welcome home", "3D"}`,
 * every time, and the frame's whole caption was lost (2026-11-04).
 *
 * Every field has a length limit, so the grammar closes the object even when
 * the model would run on (a blurred screenshot's text, a list that repeats):
 * an unbounded answer hit the token cap mid-string, and at temperature 0 the
 * same frames failed on every run (31 of ~5,000 frames after the schema,
 * 2026-11-06). The limits add up to fewer than DESCRIBE_MAX_TOKENS tokens.
 */
export const DESCRIBE_SCHEMA = Object.freeze({
	type: "object",
	properties: {
		caption: DESCRIBE_LONG,
		setting: DESCRIBE_LINE,
		action: DESCRIBE_LINE,
		mood: DESCRIBE_LINE,
		camera: DESCRIBE_LINE,
		people: DESCRIBE_NAMES,
		logos: DESCRIBE_NAMES,
		products: DESCRIBE_NAMES,
		onScreenText: DESCRIBE_LONG,
	},
	required: ["caption", "setting", "action", "mood", "camera", "people", "logos", "products", "onScreenText"],
});

/**
 * Room for the longest answer DESCRIBE_SCHEMA allows: ~2,700 chars of fields
 * plus the JSON, at two chars a token (a run of escapes or symbols tokenizes
 * worse than prose). A normal answer is ~150 tokens; only a runaway uses this.
 */
export const DESCRIBE_MAX_TOKENS = 1600;
/** The retry differs from the first ask: the same request at temperature 0 gives the same answer. */
export const DESCRIBE_RETRY_TEMPERATURE = 0.4;

/**
 * One still → the whole describe answer ("" for a field the model left
 * out), or null when it gave nothing usable. Used by the speechless clip
 * timeline, which keeps every field.
 * @returns {Promise<StillDescription | null>}
 */
export async function describeOneStillStructured(jpeg) {
	if (!llmVisionReady()) {
		throw new Error("qwen3vl-8b is not on disk — prefetch qwen3vl-8b first");
	}
	/** @param {number} temperature */
	const ask = (temperature) =>
		completeLlm({
			systemPrompt: VISION_SYSTEM_BY_MODE.describe,
			prompt: "Pictures: Picture 1. JSON only.",
			images: [
				{
					mime: "image/jpeg",
					b64: Buffer.from(jpeg).toString("base64"),
				},
			],
			temperature,
			maxTokens: DESCRIBE_MAX_TOKENS,
			schema: DESCRIBE_SCHEMA,
		});
	const first = await ask(VISION_TEMPERATURE);
	const parsed = parseDescribeStructured(first.text);
	if (parsed) return parsed;
	const retry = await ask(DESCRIBE_RETRY_TEMPERATURE);
	const second = parseDescribeStructured(retry.text);
	if (!second) {
		// What the model said is the only clue to why a frame stays empty.
		console.warn(
			"[vision] describe gave nothing usable twice:",
			JSON.stringify({ finish: [first.finishReason, retry.finishReason], text: String(retry.text ?? "").slice(0, 400) }),
		);
	}
	return second;
}

/** One still → one short scene line: the caption of describeOneStillStructured, "" for none. */
export async function describeOneStill(jpeg) {
	return (await describeOneStillStructured(jpeg))?.caption ?? "";
}

/** A describe field as one line of 500 chars at most. */
function describeLine(value) {
	return String(value ?? "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 500);
}

/**
 * The describe JSON → { caption, setting, action, mood, camera }, each one
 * line ("" when missing); null for an answer that is not JSON or has every
 * field empty. The tab's copy is structuredFromDescribe
 * (packages/openreel-ui/services/browser-clip-timeline.ts).
 * @returns {StillDescription | null}
 */
export function parseDescribeStructured(text) {
	const parsed = parseVisionStructured("describe", text);
	if (!parsed.ok) return null;
	const s = parsed.structured;
	const out = {
		caption: describeLine(s.caption),
		setting: describeLine(s.setting),
		action: describeLine(s.action),
		mood: describeLine(s.mood),
		camera: describeLine(s.camera),
	};
	// The names and on-screen text ride along only when the model gave some,
	// so a plain describe row looks as it always did.
	for (const key of ["people", "logos", "products"]) {
		const names = describeNames(s[key]);
		if (names.length) out[key] = names;
	}
	const onScreenText = describeLine(s.onScreenText);
	if (onScreenText) out.onScreenText = onScreenText;
	return out.caption || out.setting || out.action || out.mood || out.camera || out.onScreenText || out.people || out.logos || out.products
		? out
		: null;
}

export function captionFromDescribeText(text) {
	return parseDescribeStructured(text)?.caption ?? "";
}
