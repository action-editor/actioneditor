/**
 * The pure half of generating at HeyGen: which model is which, the check made before anything is
 * sent, the request each model becomes, and what each of HeyGen's status answers means in core's
 * words. No network here; generate.ts sends what this builds.
 *
 * Four kinds of job, each with its own status path:
 *   video        POST /v3/videos, POST /v3/templates/{id}   → GET /v3/videos/{id}
 *   model_video  POST /v3/models/videos (heygen-video-1)    → GET /v3/models/videos/{id}
 *   model_image  POST /v3/models/images (heygen-image-1)    → GET /v3/models/images/{id}
 *   translation  POST /v3/video-translations                → GET /v3/video-translations/{id}
 */
import {
	type ExternalOutput,
	type ExternalStatus,
	ProviderError,
	type ProviderGenRequest,
	type ProviderModel,
	type ProviderModelField,
	type ProviderSubmitContext,
} from "@/lib/generators/types";
import { GROUP_PREFIX, PUBLIC_FOLDER } from "./browse";
import { type HeygenCall, type Json, list, mimeFrom, num, obj, seg, str } from "./client";

export const MODEL = {
	avatarVideo: "avatar-video",
	avatarAudio: "avatar-audio",
	photoVideo: "photo-video",
	translation: "video-translation",
	textToVideo: "heygen-video-1:text",
	imageToVideo: "heygen-video-1:image",
	image: "heygen-image-1",
} as const;

/** A template is its own model: this plus HeyGen's template id. */
export const TEMPLATE_PREFIX = "template:";
/** A template variable's field key: this plus the variable's name. */
export const VAR_PREFIX = "var:";

/** Documented limits (developers.heygen.com/docs/usage-limits and the OpenAPI spec). */
export const LIMITS = {
	script: 5000,
	prompt: 16000,
	templateText: 10000,
	title: 200,
	videoSecondsMin: 5,
	videoSecondsMax: 30,
	imagesMax: 5,
} as const;

export type StatusFamily = "video" | "model_video" | "model_image" | "translation";

export function templateIdOf(model: string): string | null {
	return model.startsWith(TEMPLATE_PREFIX) && model.length > TEMPLATE_PREFIX.length ? model.slice(TEMPLATE_PREFIX.length) : null;
}

export function familyOf(model: string): StatusFamily | null {
	if (model === MODEL.avatarVideo || model === MODEL.avatarAudio || model === MODEL.photoVideo || templateIdOf(model)) return "video";
	if (model === MODEL.textToVideo || model === MODEL.imageToVideo) return "model_video";
	if (model === MODEL.image) return "model_image";
	if (model === MODEL.translation) return "translation";
	return null;
}

const STATUS_PATH: Record<StatusFamily, string> = {
	video: "/v3/videos/",
	model_video: "/v3/models/videos/",
	model_image: "/v3/models/images/",
	translation: "/v3/video-translations/",
};

export function statusPath(family: StatusFamily, requestId: string): string {
	return `${STATUS_PATH[family]}${seg(requestId)}`;
}

// ── Reading the input ────────────────────────────────────────────────────────

type Input = Record<string, unknown>;

function text(input: Input, key: string): string | undefined {
	const v = input[key];
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function flag(input: Input, key: string): boolean {
	return input[key] === true || input[key] === "true";
}

function number(input: Input, key: string): number | undefined {
	const v = input[key];
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN;
	return Number.isFinite(n) ? n : undefined;
}

function isHttps(value: string): boolean {
	try {
		return new URL(value).protocol === "https:";
	} catch {
		return false;
	}
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function count(n: number): string {
	return n.toLocaleString("en-US");
}

// ── The check before sending ─────────────────────────────────────────────────

function fieldProblem(field: ProviderModelField, value: unknown): string | null {
	if (field.type === "boolean") return null;
	const empty = value === undefined || value === null || (typeof value === "string" && value.trim() === "");
	if (empty) return field.required ? `${field.label} is needed.` : null;
	if (field.type === "number") {
		const n = typeof value === "number" ? value : Number(value);
		if (!Number.isFinite(n)) return `${field.label} must be a number.`;
		if (field.min !== undefined && n < field.min) return `${field.label} must be at least ${count(field.min)}.`;
		if (field.max !== undefined && n > field.max) return `${field.label} can be at most ${count(field.max)}.`;
		return null;
	}
	if (typeof value !== "string") return `${field.label} must be text.`;
	const v = value.trim();
	if (field.type === "select") {
		return (field.options ?? []).some((o) => o.value === v) ? null : `${field.label}: choose one of the listed values.`;
	}
	if (field.type === "image" || field.type === "audio" || field.type === "video") {
		// HeyGen fetches the file itself: https, no redirect, no extra headers.
		return isHttps(v) ? null : `${field.label} must be a file HeyGen can download over https.`;
	}
	if (field.type === "browse") {
		if (v.length > 200) return `${field.label}: that is not a HeyGen id.`;
		if (v === PUBLIC_FOLDER || v.startsWith(GROUP_PREFIX)) return `${field.label}: open the folder and pick one entry in it.`;
		return null;
	}
	if (field.min !== undefined && v.length < field.min) return `${field.label} must be at least ${count(field.min)} characters.`;
	if (field.max !== undefined && v.length > field.max) return `${field.label} can be at most ${count(field.max)} characters. It has ${count(v.length)}.`;
	return null;
}

/** Why a request cannot be sent, as one sentence, or null when it can. No network call. */
export function validateRequest(req: ProviderGenRequest, model: ProviderModel): string | null {
	const input: Input = req.input && typeof req.input === "object" ? req.input : {};
	for (const field of model.fields) {
		const problem = fieldProblem(field, input[field.key]);
		if (problem) return problem;
	}
	const color = text(input, "background_color");
	if (color && !HEX_COLOR.test(color)) return "Background color must look like #1a2b3c.";

	if (req.model === MODEL.photoVideo) {
		const script = text(input, "script");
		const audio = text(input, "audio");
		if (!script && !audio) return "Give a script to speak or an audio file.";
		if (script && audio) return "Give a script or an audio file, not both.";
		if (script && !text(input, "voice")) return "Choose a voice for the script.";
	}
	if (req.model === MODEL.textToVideo || req.model === MODEL.imageToVideo) {
		const seconds = number(input, "duration");
		if (seconds !== undefined && !Number.isInteger(seconds)) return "Length must be a whole number of seconds.";
	}
	if (req.model === MODEL.textToVideo) {
		const resolution = text(input, "resolution");
		const aspect = text(input, "aspect_ratio") ?? "16:9";
		if ((resolution === "1080p" || resolution === "2k") && aspect !== "16:9" && aspect !== "9:16") {
			return "At 1080p and 2k, HeyGen makes only 16:9 or 9:16 video from text.";
		}
	}
	return null;
}

// ── The request each model becomes ───────────────────────────────────────────

export interface BuiltRequest {
	call: HeygenCall;
	/** Where the new job's id is in the answer's `data`. */
	idFrom: (data: Json) => string | undefined;
}

const invalid = (message: string) => new ProviderError("invalid_request", message);

function need(input: Input, key: string, label: string): string {
	const v = text(input, key);
	if (!v) throw invalid(`${label} is needed.`);
	return v;
}

function fileUrl(input: Input, key: string, label: string, required: true): string;
function fileUrl(input: Input, key: string, label: string, required?: false): string | undefined;
function fileUrl(input: Input, key: string, label: string, required = false): string | undefined {
	const v = text(input, key);
	if (!v) {
		if (required) throw invalid(`${label} is needed.`);
		return undefined;
	}
	if (!isHttps(v)) throw invalid(`${label} must be a file HeyGen can download over https.`);
	return v;
}

const asset = (url: string): Json => ({ type: "url", url });

/** HeyGen takes 1 to 255 characters of `[A-Za-z0-9_:.-]` as an idempotency key. */
export function idempotencyKeyFor(ctx: ProviderSubmitContext): string | undefined {
	const raw = (ctx.idempotencyKey ?? "").trim();
	return raw ? `ae-${raw.replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 200)}` : undefined;
}

/**
 * The per-request callback. HeyGen does not sign it and tries it once: core treats it only as a
 * hint and asks HeyGen again with the key. Sent only when the address is https.
 */
function callback(ctx: ProviderSubmitContext): Json {
	if (!ctx.webhookUrl || !isHttps(ctx.webhookUrl)) return {};
	const id = idempotencyKeyFor(ctx);
	return id ? { callback_url: ctx.webhookUrl, callback_id: id } : { callback_url: ctx.webhookUrl };
}

/** What `avatar-video`, `avatar-audio` and `photo-video` share on POST /v3/videos. */
function videoOptions(input: Input, ctx: ProviderSubmitContext): Json {
	const body: Json = {};
	const title = text(input, "title");
	if (title) body.title = title.slice(0, LIMITS.title);
	const aspect = text(input, "aspect_ratio");
	if (aspect) body.aspect_ratio = aspect;
	const resolution = text(input, "resolution");
	if (resolution) body.resolution = resolution;
	const engine = text(input, "engine");
	if (engine) body.engine = { type: engine };
	const image = fileUrl(input, "background_image", "Background picture");
	const color = text(input, "background_color");
	if (image) body.background = { type: "image", url: image };
	else if (color) {
		if (!HEX_COLOR.test(color)) throw invalid("Background color must look like #1a2b3c.");
		body.background = { type: "color", value: color };
	}
	if (flag(input, "remove_background")) body.remove_background = true;
	// An object, never `true`: a sidecar SRT, and `style` to also burn the captions in.
	if (flag(input, "captions")) body.caption = { file_format: "srt", style: "default" };
	const motion = text(input, "motion_prompt");
	if (motion) body.motion_prompt = motion;
	return { ...body, ...callback(ctx) };
}

function speech(input: Input): Json {
	const script = need(input, "script", "Script");
	if (script.length > LIMITS.script) throw invalid(`Script can be at most ${count(LIMITS.script)} characters. It has ${count(script.length)}.`);
	const body: Json = { script };
	const voice = text(input, "voice");
	if (voice) body.voice_id = voice;
	const speed = number(input, "speed");
	if (speed !== undefined && speed !== 1) body.voice_settings = { speed };
	return body;
}

const videoId = (data: Json) => str(data.video_id) ?? str(data.id);

function templateVariables(input: Input, template: Json): Json {
	const declared = obj(template.variables);
	const variables: Json = {};
	for (const [name, raw] of Object.entries(declared)) {
		const variable = obj(raw);
		const type = str(variable.type);
		const key = `${VAR_PREFIX}${name}`;
		const label = name;
		if (type === "text") {
			// An omitted text variable is left as its literal {{placeholder}}: send the template's own.
			const content = text(input, key) ?? str(variable.content);
			if (!content) throw invalid(`${label} is needed.`);
			if (content.length > LIMITS.templateText) throw invalid(`${label} can be at most ${count(LIMITS.templateText)} characters.`);
			variables[name] = { type: "text", content };
		} else if (type === "image" || type === "video" || type === "audio") {
			const url = fileUrl(input, key, label);
			if (url) variables[name] = { type, asset: asset(url) };
		} else if (type === "voice") {
			const voice = text(input, key);
			if (voice) variables[name] = { type: "voice", voice_id: voice };
		} else if (type === "character") {
			const look = text(input, key);
			if (look) variables[name] = { type: "character", avatar_id: look };
		}
	}
	return variables;
}

/**
 * The HeyGen call for one request. `template` is the template's own record
 * (GET /v3/templates/{id}), needed for a `template:<id>` model to know each variable's type.
 */
export function buildRequest(req: ProviderGenRequest, ctx: ProviderSubmitContext, extra: { template?: Json } = {}): BuiltRequest {
	const input: Input = req.input && typeof req.input === "object" ? req.input : {};
	const idempotencyKey = idempotencyKeyFor(ctx);
	const post = (path: string, body: Json): HeygenCall => ({ method: "POST", path, body, idempotencyKey });

	if (req.model === MODEL.avatarVideo) {
		const body = { type: "avatar", avatar_id: need(input, "avatar", "Avatar"), ...speech(input), ...videoOptions(input, ctx) };
		return { call: post("/v3/videos", body), idFrom: videoId };
	}
	if (req.model === MODEL.avatarAudio) {
		const body = { type: "avatar", avatar_id: need(input, "avatar", "Avatar"), audio_url: fileUrl(input, "audio", "Audio", true), ...videoOptions(input, ctx) };
		return { call: post("/v3/videos", body), idFrom: videoId };
	}
	if (req.model === MODEL.photoVideo) {
		const audio = fileUrl(input, "audio", "Audio");
		const hasScript = Boolean(text(input, "script"));
		if (audio && hasScript) throw invalid("Give a script or an audio file, not both.");
		if (!audio && !hasScript) throw invalid("Give a script to speak or an audio file.");
		if (hasScript && !text(input, "voice")) throw invalid("Choose a voice for the script.");
		const body = {
			type: "image",
			image: asset(fileUrl(input, "image", "Picture", true)),
			...(audio ? { audio_url: audio } : speech(input)),
			...videoOptions(input, ctx),
		};
		return { call: post("/v3/videos", body), idFrom: videoId };
	}
	const templateId = templateIdOf(req.model);
	if (templateId) {
		if (!extra.template) throw new ProviderError("not_found", "HeyGen could not find that template.");
		const body: Json = { variables: templateVariables(input, extra.template) };
		const title = text(input, "title");
		if (title) body.title = title.slice(0, LIMITS.title);
		// A boolean here, unlike POST /v3/videos.
		if (flag(input, "captions")) body.caption = true;
		return { call: post(`/v3/templates/${seg(templateId)}`, { ...body, ...callback(ctx) }), idFrom: videoId };
	}
	if (req.model === MODEL.translation) {
		const body: Json = {
			video: asset(fileUrl(input, "video", "Video", true)),
			output_languages: [need(input, "output_language", "Language")],
			mode: text(input, "mode") ?? "speed",
		};
		if (flag(input, "translate_audio_only")) body.translate_audio_only = true;
		const title = text(input, "title");
		if (title) body.title = title.slice(0, LIMITS.title);
		return {
			call: post("/v3/video-translations", { ...body, ...callback(ctx) }),
			idFrom: (data) => list(data.video_translation_ids).map((v) => str(v)).find(Boolean),
		};
	}
	if (req.model === MODEL.textToVideo || req.model === MODEL.imageToVideo) {
		const prompt = need(input, "prompt", "Prompt");
		if (prompt.length > LIMITS.prompt) throw invalid(`Prompt can be at most ${count(LIMITS.prompt)} characters.`);
		const body: Json = { model: "heygen-video-1", mode: req.model === MODEL.textToVideo ? "text_to_video" : "image_to_video", prompt };
		if (req.model === MODEL.imageToVideo) body.image = asset(fileUrl(input, "image", "Picture", true));
		const seconds = number(input, "duration");
		if (seconds !== undefined) {
			if (!Number.isInteger(seconds) || seconds < LIMITS.videoSecondsMin || seconds > LIMITS.videoSecondsMax) {
				throw invalid(`Length must be a whole number of seconds from ${LIMITS.videoSecondsMin} to ${LIMITS.videoSecondsMax}.`);
			}
			body.duration = seconds;
		}
		const resolution = text(input, "resolution");
		if (resolution) body.resolution = resolution;
		const aspect = text(input, "aspect_ratio");
		if (aspect) body.aspect_ratio = aspect;
		return { call: post("/v3/models/videos", { ...body, ...callback(ctx) }), idFrom: (data) => str(data.video_id) };
	}
	if (req.model === MODEL.image) {
		const identity = ["identity_image", "identity_image_2", "identity_image_3"]
			.map((key, i) => fileUrl(input, key, `Person picture ${i + 1}`))
			.filter((u): u is string => Boolean(u));
		if (identity.length === 0) throw invalid("Person picture is needed.");
		const body: Json = {
			model: "heygen-image-1",
			mode: "identity_remix",
			identity_images: identity.map(asset),
			reference_images: [asset(fileUrl(input, "reference_image", "Scene picture", true))],
		};
		const aspect = text(input, "aspect_ratio");
		if (aspect) body.aspect_ratio = aspect;
		const images = number(input, "num_images");
		if (images !== undefined) {
			if (!Number.isInteger(images) || images < 1 || images > LIMITS.imagesMax) throw invalid(`Pictures must be from 1 to ${LIMITS.imagesMax}.`);
			body.num_images = images;
		}
		// This endpoint takes no callback: the job is found by asking.
		return { call: post("/v3/models/images", body), idFrom: (data) => str(data.generation_id) };
	}
	throw new ProviderError("unsupported", "HeyGen has no model called that here.");
}

// ── What a status answer means ───────────────────────────────────────────────

const MODERATION_CODES = new Set(["content_policy_violation", "content_policy_blocked", "moderation_rejected"]);
const CANCEL_CODES = new Set(["generation_cancelled"]);

const FAILURE_SENTENCE: Record<string, string> = {
	insufficient_credit: "The HeyGen account ran out of API credit.",
	usage_limit_reached: "The HeyGen account or key reached its usage limit.",
	download_failed: "HeyGen could not download one of the files it was given.",
	avatar_consent_required: "This avatar still needs its consent step at HeyGen.",
	avatar_expired: "This avatar has expired at HeyGen.",
	voice_not_usable: "HeyGen cannot use that voice.",
	no_face_detected: "HeyGen found no face in the picture.",
	multiple_faces_detected: "HeyGen found more than one face in the picture.",
};

function failure(data: Json, canceled = false): ExternalStatus {
	const code = str(data.failure_code) ?? str(obj(data.error).code) ?? "";
	const said = (str(data.failure_message) ?? str(obj(data.error).message) ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
	if (MODERATION_CODES.has(code)) return { state: "nsfw", message: said || "HeyGen's content check refused this." };
	if (canceled || CANCEL_CODES.has(code)) return { state: "canceled", message: said || "HeyGen cancelled this." };
	return { state: "failed", message: said || FAILURE_SENTENCE[code] || (code ? `HeyGen could not make this (${code}).` : "HeyGen could not make this.") };
}

function completed(outputs: ExternalOutput[]): ExternalStatus {
	// "Completed" with no file yet is treated as still running: the next read has the address.
	return outputs.length > 0 ? { state: "completed", outputs } : { state: "running" };
}

function output(url: string, fallbackMime: string, more: { durationSec?: number; width?: number; height?: number; thumbnailUrl?: string }): ExternalOutput {
	const out: ExternalOutput = { url, mime: mimeFrom(url, fallbackMime) };
	if (more.durationSec !== undefined) out.durationSec = more.durationSec;
	if (more.width !== undefined) out.width = more.width;
	if (more.height !== undefined) out.height = more.height;
	if (more.thumbnailUrl) out.thumbnailUrl = more.thumbnailUrl;
	return out;
}

/** One status answer's `data`, in core's words. An unknown status counts as still running. */
export function parseStatus(family: StatusFamily, data: Json): ExternalStatus {
	const status = (str(data.status) ?? "").toLowerCase();
	if (status === "failed") return failure(data);
	if (status === "cancelled" || status === "canceled") return failure(data, true);
	if (status === "pending" || status === "queued" || status === "waiting") return { state: "queued" };
	if (status !== "completed") return { state: "running" };

	if (family === "model_image") {
		const outputs = list(data.images)
			.map(obj)
			.flatMap((img) => {
				const url = str(img.image_url);
				return url ? [output(url, "image/png", { width: num(img.width), height: num(img.height) })] : [];
			});
		return completed(outputs);
	}
	if (family === "translation") {
		const video = str(data.video_url);
		const audio = str(data.audio_url);
		const durationSec = num(data.duration);
		if (video) return completed([output(video, "video/mp4", { durationSec })]);
		return completed(audio ? [output(audio, "audio/mpeg", { durationSec })] : []);
	}
	if (family === "model_video") {
		const url = str(data.video_url);
		return completed(url ? [output(url, "video/mp4", { durationSec: num(data.duration), width: num(data.width), height: num(data.height) })] : []);
	}
	// A captioned render exists only when burned-in captions were asked for: that is the file wanted.
	const url = str(data.captioned_video_url) ?? str(data.video_url);
	return completed(url ? [output(url, "video/mp4", { durationSec: num(data.duration), thumbnailUrl: str(data.thumbnail_url) })] : []);
}

// ── Price ────────────────────────────────────────────────────────────────────

/** HeyGen Image 1, per picture, from HeyGen's pricing page dated 2026-11-09. */
const IMAGE_USD = 0.28;

/**
 * A price only where HeyGen publishes one that the request alone decides. Avatar video is
 * charged by the seconds made and by avatar type, translation by the source's length, and
 * HeyGen Video 1 is published as a range: none of those can be said before the job runs.
 */
export function estimateFor(req: ProviderGenRequest): { amount: number; unit: string } | null {
	if (req.model !== MODEL.image) return null;
	const images = number(req.input ?? {}, "num_images") ?? 1;
	if (!Number.isInteger(images) || images < 1 || images > LIMITS.imagesMax) return null;
	return { amount: Math.round(IMAGE_USD * images * 100) / 100, unit: "USD" };
}
