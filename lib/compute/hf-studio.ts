/**
 * "My Hugging Face" as a runner for the generation rows of "Where work runs".
 *
 * Jobs run on the public Space actioneditor/action-editor-studio (workers/zerogpu-studio) with the
 * person's own Hugging Face sign-in, so ZeroGPU bills their account's minutes and nothing is made in
 * their account. Its API: `/start` (kind, settings) once, then `/step` (job id) until `done`, each
 * step at most one GPU call; `/stop` ends a job and keeps what is finished.
 *
 * How a call travels: the tab asks our server (app/api/compute/huggingface/studio) to send each call
 * with the person's token, which never leaves the server. Each call joins the Space's queue on a
 * session of its own (`studioJoinBody`), and the tab reads the answer from that session's stream at
 * the Space itself (no token needed for that, tested 2026-12-08 and 2026-12-15), so no server request
 * waits on a GPU, and a failed call says why (`readStudioQueue`; Gradio's `/call` stream drops that). Result files download from the Space without a token, and it
 * answers CORS for our sites.
 *
 * Pure: the editor (packages/actioneditor-editor/services/hf-studio-runner.ts) and the route use it.
 */

import { site } from "@/sites";

export const HF_STUDIO_SPACE = "actioneditor/action-editor-studio";
export const HF_STUDIO_ORIGIN = "https://actioneditor-action-editor-studio.hf.space";
/** The machine config's address for this runner (gpu-machine.ts GpuMachineConfig.runner). */
export const HF_STUDIO_RUNNER = "huggingface" as const;

export type HfStudioFn = "start" | "step" | "stop";
export const HF_STUDIO_FNS: readonly HfStudioFn[] = ["start", "step", "stop"];

/** The machine job kinds the studio Space runs (the editor's names, gpu-machine.ts). */
export const HF_STUDIO_KINDS = [
	"txt2img",
	"image_edit",
	"image_edit_2511",
	"i2v",
	"t2v",
	"video_5b",
	"talking_scene",
	"interview",
	"upscale",
	// Blender on the Space's CPU: a set's room, a model's bake.
	"room",
	"object_bake",
	// A product's 3D model from one photo: TRELLIS, as the GPU boxes make it.
	"product_mesh",
	// Speech in a cloned voice, for a HighLevel workflow whose own Space has no graphics card.
	"cloned_voice",
] as const;

export function hfStudioRunsKind(kind: string): boolean {
	return (HF_STUDIO_KINDS as readonly string[]).includes(kind);
}

/** Where scratch inputs live (private post-media bucket), per user; deleted when the job ends. */
export const HF_STUDIO_INPUTS = "hf-studio/";

export function hfStudioInputPrefix(userId: string): string {
	return `${HF_STUDIO_INPUTS}${userId}/`;
}

/**
 * "Keep a copy in my Hugging Face bucket" (2026-12-08): the studio Space saves each job (its files,
 * settings and inputs) into a private bucket in the person's account, with their own token.
 *
 * The bucket is one our app makes: a sign-in token with `contribute-repos` can create buckets and
 * write to the ones its own OAuth app created, and cannot see any other (tested 2026-12-08: the
 * person's own buckets answer 404). So it is never the Space's own default `action-editor-studio`,
 * and each site's Hugging Face app has its own name (hfKeepBucketName): a person who keeps copies
 * from two AI Studio sites gets two buckets, never two apps fighting over one name. Our server makes
 * the bucket when the switch is turned on (lib/compute/hf-bucket.ts), trying `-2`, `-3`… when a
 * name is taken by a bucket this sign-in cannot see, and keeps the name that worked in the
 * connection's fields: `keepCopy: "1"`, `bucket: "<user>/<name>"`. A failed save turns it off with
 * the reason (`keepCopyError`).
 */
export const HF_KEEP_SCOPE = "contribute-repos";
/** The name a site with no Hugging Face app of its own uses (pasted tokens see every bucket). */
export const HF_KEEP_BUCKET_NAME = site.huggingFace.keepBucket;

/** The bucket name for a site's Hugging Face OAuth app: actioneditor.com's own, else `action-editor-<id>`. */
export function hfKeepBucketName(clientId: string | null | undefined): string {
	const id = (clientId ?? "").trim();
	if (!id || id === site.huggingFace.clientId) return site.huggingFace.keepBucket;
	const short = id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
	return short ? `${site.huggingFace.keepBucket}-${short}` : site.huggingFace.keepBucket;
}

/** The names to try in order: the name, then `-2` … `-5`. */
export function hfKeepBucketCandidates(name: string): string[] {
	return [name, ...[2, 3, 4, 5].map((n) => `${name}-${n}`)];
}

/** Whether a connection may keep copies: a sign-in that granted the scope, or a pasted token. */
export function hfCanKeepCopy(connection: { method: string; scopes?: readonly string[] }): boolean {
	return connection.method === "key" || (connection.method === "oauth" && (connection.scopes ?? []).includes(HF_KEEP_SCOPE));
}

/** The bucket a job is saved to, from the connection's fields, or null when keeping is off. */
export function hfKeepBucketFrom(fields: Record<string, string> | null | undefined): string | null {
	const bucket = fields?.keepCopy === "1" ? (fields.bucket ?? "").trim() : "";
	return /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(bucket) ? bucket : null;
}

/** The settings the server alone decides: where the Space saves. The tab's own are dropped. */
export const HF_SAVE_PARAMS = ["save", "save_inputs", "save_settings", "bucket"] as const;

export function withKeepCopy(params: Record<string, unknown>, bucket: string | null): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(params)) if (!(HF_SAVE_PARAMS as readonly string[]).includes(k)) out[k] = v;
	return bucket ? { ...out, save: true, save_inputs: true, save_settings: true, bucket } : out;
}

/** An input the tab uploaded, named in a job's settings until the server swaps in a signed link. */
export const HF_INPUT_PREFIX = "upload:";

const RATIOS: ReadonlyArray<readonly [string, number]> = [
	["9:16", 9 / 16],
	["2:3", 2 / 3],
	["4:5", 4 / 5],
	["3:4", 3 / 4],
	["1:1", 1],
	["4:3", 4 / 3],
	["3:2", 3 / 2],
	["16:9", 16 / 9],
	["21:9", 21 / 9],
];

/** The studio's picture ratio closest to width × height. */
export function nearestStudioRatio(width: number, height: number): string {
	if (!(width > 0 && height > 0)) return "1:1";
	const want = Math.log(width / height);
	let best = RATIOS[0];
	for (const r of RATIOS) if (Math.abs(Math.log(r[1]) - want) < Math.abs(Math.log(best[1]) - want)) best = r;
	return best[0];
}

/**
 * A picture size in pixels as the studio draws it (workers/zerogpu-studio/app.py exact_size): no more
 * than about 1.5 megapixels (scaled down keeping the shape), each side 256 to 2048, in steps of 16.
 * Null without both. A Space from before exact sizes ignores them and draws the named ratio.
 */
export function studioExactSize(width: unknown, height: unknown): { width: number; height: number } | null {
	const w = Number(width);
	const h = Number(height);
	if (!(w > 0 && h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
	const scale = Math.min(1, Math.sqrt((1536 * 1024) / (w * h)));
	const side = (v: number) => Math.min(2048, Math.max(256, Math.floor((v * scale) / 16) * 16));
	return { width: side(w), height: side(h) };
}

/** The shape a clip was asked in, and its start picture's size for when none was. */
export interface StudioClipShape {
	ratio?: string;
	orientation?: string;
	width?: number;
	height?: number;
	picture?: { width: number; height: number };
}

/** Frames for the shapes a call usually names, at 480p and in HD. The studio's own names are the first two. */
const CLIP_FRAMES = [
	{ shape: 16 / 9, name: "Landscape", sd: [832, 480], hd: [1280, 720] },
	{ shape: 9 / 16, name: "Portrait", sd: [480, 832], hd: [720, 1280] },
	{ shape: 1, name: "", sd: [640, 640], hd: [960, 960] },
] as const;

/** Width over height as a call words it: "4:5", "4/5", "widescreen", "portrait". 0 when it names no shape. */
function shapeOf(raw: unknown): number {
	const s = text(raw).toLowerCase().replace(/\s+/g, "");
	if (s === "landscape" || s === "horizontal" || s === "widescreen") return 16 / 9;
	if (s === "portrait" || s === "vertical") return 9 / 16;
	if (s === "square") return 1;
	const [w, h] = s.split(/[:/]/).map(Number);
	return w > 0 && h > 0 ? w / h : 0;
}

/** Width over height as the call asked for it: its pixels, ratio or orientation, in that order. 0 when it named none. */
export function askedClipShape(ask: Omit<StudioClipShape, "picture">): number {
	const w = Number(ask.width);
	const h = Number(ask.height);
	return (w >= 16 && h >= 16 && Number.isFinite(w * h) ? w / h : 0) || shapeOf(ask.ratio) || shapeOf(ask.orientation);
}

/**
 * The frame the studio draws a clip in: the shape asked for, else the start picture's own, as our machines do it
 * (workers/ai-image-video/src/scene-size.mjs and the node that reads the still), else `otherwise`. About 832 × 480 pixels' worth, or 1280 × 720 in HD, whatever the shape: the GPU minutes
 * are counted on that. `name` is the studio's word for the nearest frame it has always had; `exact` is there when that
 * is another shape, and a Space from before exact clip sizes ignores it.
 */
export function studioClipFrame(
	ask: StudioClipShape,
	hd: boolean,
	otherwise: "Landscape" | "Portrait",
): { name: "Landscape" | "Portrait"; exact?: { width: number; height: number } } {
	const picture = ask.picture && ask.picture.width > 0 && ask.picture.height > 0 ? ask.picture.width / ask.picture.height : 0;
	const asked = askedClipShape(ask) || picture;
	if (!asked) return { name: otherwise };
	const shape = Math.min(21 / 9, Math.max(9 / 21, asked));
	const near = CLIP_FRAMES.find((f) => Math.abs(Math.log(shape / f.shape)) < 0.05);
	if (near?.name) return { name: near.name };
	const area = hd ? 1280 * 720 : 832 * 480;
	const side = (v: number) => Math.round(Math.sqrt(area * v) / 16) * 16;
	const [width, height] = near ? near[hd ? "hd" : "sd"] : [side(shape), side(1 / shape)];
	// A Space that knows only the two names: the tall one keeps a head that the wide one would cut off.
	return { name: width > height ? "Landscape" : "Portrait", exact: { width, height } };
}

/** What a machine job asks of the studio: its kind and settings, inputs still as `upload:<n>`. */
export interface StudioRequest {
	kind: "image" | "edit" | "video" | "talk" | "interview" | "upscale" | "room" | "object_bake" | "product_mesh" | "voice";
	params: Record<string, unknown>;
}

export interface StudioJobValues {
	prompt?: string;
	motionPrompt?: string;
	model?: string;
	width?: number;
	height?: number;
	/** Pictures, already uploaded: `upload:<n>` names, in order (start image or images to edit). */
	images?: string[];
	/** True when the job has a frame to end on: the studio's video has none, so it cannot take it. */
	endImage?: boolean;
	/** True when the job asks for its background removed: the studio does not do that. */
	removeBackground?: boolean;
	/** A clip's shape as the call asked for it (with `width` and `height`), and its start picture's size in pixels. */
	ratio?: string;
	orientation?: string;
	picture?: { width: number; height: number };
	/** A video's length in seconds (studioClipSeconds rounds it to the Space's 5 s pieces). */
	seconds?: number;
	/** A video at 720p instead of 480p. */
	hd?: boolean;
	/** A talking scene's speech, or the recording a cloned voice is taken from, already uploaded: an `upload:<n>` name. */
	audio?: string;
	/** What a cloned voice says, in pieces the engine can say at once (lib/tts/chatterbox-chunk.ts), and how lively (0 to 1.5). */
	lines?: string[];
	exaggeration?: number;
	/** A street interview: the editor_interview call as it was made (hfStudioTakesInterview said yes). */
	interview?: Record<string, unknown>;
	/** A video to upscale, already uploaded: an `upload:<n>` name. */
	video?: string;
	/** How many times larger an upscale makes it (1.1 to 4). */
	scale?: number;
	/** The seed to draw with. Without one the Space uses 1, so the same prompt draws the same picture. */
	seed?: number;
	/** A set's room as Blender builds it (lib/sets/graph.ts cuboidBakeSpec), its photos already edited. */
	room?: Record<string, unknown>;
	/** A model to bake: the https address of its .glb. */
	source?: string;
	/** The bake's named operations (lib/object/blender.ts OBJECT_MESH_OPS). */
	ops?: string[];
}

/** The studio's upscale limits (workers/zerogpu-studio/app.py UPSCALE_MAX_SECONDS, UPSCALE_MAX_LONG). */
export const STUDIO_UPSCALE_MAX_SECONDS = 60;
export const STUDIO_UPSCALE_MAX_LONG = 3840;

/**
 * The most GPU minutes an upscale may use. Real-ESRGAN's video model on the Space's card is a guess until measured:
 * a minute for every 15 s of video, with room for loading; a still takes one short call.
 */
export function studioUpscaleBudget(seconds: number | undefined, video: boolean): number {
	if (!video) return 3;
	const s = Number.isFinite(seconds) && Number(seconds) > 0 ? Number(seconds) : STUDIO_UPSCALE_MAX_SECONDS;
	return Math.min(20, Math.ceil(s / 15) + 3);
}

const KOKORO_VOICE = /^[abefhijpz][fm]_[a-z]+$/;

function text(v: unknown): string {
	return typeof v === "string" ? v.trim() : "";
}

function interviewLines(args: Record<string, unknown>): Array<{ who: "left" | "right"; words: string }> {
	// editor_interview's own field is `beats` (the Street Interview panel and the tool schema);
	// `lines` objects are taken too, as earlier calls sent them.
	const lines = Array.isArray(args.beats) && args.beats.length ? args.beats : Array.isArray(args.lines) ? args.lines : [];
	const out: Array<{ who: "left" | "right"; words: string }> = [];
	for (const line of lines) {
		const l = (line ?? {}) as Record<string, unknown>;
		const words = text(l.translation) || text(l.text);
		if ((l.who === "left" || l.who === "right") && words) out.push({ who: l.who, words });
	}
	return out;
}

/**
 * Whether the studio's street interview can take this editor_interview call: lines that say who
 * speaks, Kokoro voices (no cloned voice), pictures as https links, and none of the box's own
 * options (a line or plate of another job, a job to render again). Per-line shots and motion are
 * the studio's own choice there.
 */
export function hfStudioTakesInterview(args: Record<string, unknown> | null | undefined): boolean {
	const a = args ?? {};
	if (a.__line || a.__plate || text(a.fromJobId)) return false;
	if (interviewLines(a).length === 0) return false;
	for (const side of ["left", "right"]) {
		if (a[`${side}Engine`] === "chatterbox" || text(a[`${side}RefAudioUrl`])) return false;
		const voice = text(a[`${side}Voice`]);
		if (voice && !KOKORO_VOICE.test(voice)) return false;
		const picture = text(a[`${side}ImageUrl`]);
		if (picture && !/^https:\/\//i.test(picture)) return false;
		if (!picture && !text(a[`${side}Prompt`])) return false;
	}
	const place = text(a.backgroundUrl);
	if (place && !/^https:\/\//i.test(place)) return false;
	return true;
}

/** The studio's clip lengths: 5 to 60 seconds in whole 5-second pieces. */
export function studioClipSeconds(seconds: number | undefined): number {
	const s = Number.isFinite(seconds) ? Number(seconds) : 5;
	return Math.min(60, Math.max(5, Math.ceil(s / 5) * 5));
}

/**
 * The most GPU minutes a video may use: a 480p 5 s piece takes about 70 s on the card, a 720p one
 * about 190 s (the Space's own estimates), with room for loading the model once.
 */
export function studioVideoBudget(seconds: number, hd: boolean): number {
	const pieces = Math.ceil(studioClipSeconds(seconds) / 5);
	return pieces * (hd ? 4 : 2) + 4;
}

/** Thrown for a job the studio cannot do as asked; the message is for the person. */
export class HfStudioUnsupported extends Error {}

/**
 * The studio settings for one machine job. Image edits keep the row's model (klein unless Qwen Edit
 * 2511 is asked); new pictures use Qwen-Image; video uses the 14B unless the 5B is asked, 5 to 60
 * seconds in five-second pieces, at 480p or 720p (the Space makes 720p in 2.5 s pieces itself).
 */
export function studioRequestFor(kind: string, v: StudioJobValues): StudioRequest {
	const request = unseededRequestFor(kind, v);
	// Every kind draws from a seed but the upscale and Blender's, which draw nothing new.
	if (!["upscale", "room", "object_bake"].includes(request.kind) && v.seed) request.params.seed = v.seed;
	return request;
}

function unseededRequestFor(kind: string, v: StudioJobValues): StudioRequest {
	if (v.removeBackground) throw new HfStudioUnsupported("Removing the background is not offered on Hugging Face yet.");
	if (kind === "txt2img") {
		return {
			kind: "image",
			params: {
				prompt: req(v.prompt, "prompt"),
				model: "qwen",
				size: nearestStudioRatio(v.width ?? 1024, v.height ?? 1024),
				...studioExactSize(v.width, v.height),
				budget: 3,
			},
		};
	}
	if (kind === "image_edit" || kind === "image_edit_2511") {
		const images = (v.images ?? []).slice(0, 3);
		if (images.length === 0) throw new HfStudioUnsupported("An edit needs at least one picture.");
		return {
			kind: "edit",
			params: {
				prompt: req(v.prompt, "prompt"),
				images,
				model: kind === "image_edit_2511" || /2511/.test(v.model ?? "") ? "qwen" : "klein",
				size: v.width && v.height ? nearestStudioRatio(v.width, v.height) : "same",
				...studioExactSize(v.width, v.height),
				budget: 3,
			},
		};
	}
	if (kind === "i2v" || kind === "t2v" || kind === "video_5b") {
		if (v.endImage) throw new HfStudioUnsupported("A clip with an end frame does not run on Hugging Face yet.");
		const start = kind === "t2v" ? undefined : v.images?.[0];
		if (kind === "i2v" && !start) throw new HfStudioUnsupported("Animate needs a picture.");
		const seconds = studioClipSeconds(v.seconds);
		const hd = v.hd === true;
		const frame = studioClipFrame(v, hd, "Landscape");
		return {
			kind: "video",
			params: {
				prompt: req(v.motionPrompt ?? v.prompt, "motion prompt"),
				...(start ? { start_image: start } : {}),
				model: kind === "video_5b" || /5b/i.test(v.model ?? "") ? "Fast" : "a14b",
				size: `${frame.name} ${hd ? "720p" : "480p"}`,
				...frame.exact,
				seconds,
				piece: "5 s",
				budget: studioVideoBudget(seconds, hd),
			},
		};
	}
	if (kind === "talking_scene") {
		const image = v.images?.[0];
		if (!image) throw new HfStudioUnsupported("A talking scene needs a picture.");
		if (!v.audio) throw new HfStudioUnsupported("A talking scene needs its speech.");
		const frame = studioClipFrame(v, false, "Portrait");
		const seconds = Math.max(1, Number(v.seconds) || 5);
		return {
			kind: "talk",
			params: {
				image,
				audio: v.audio,
				prompt: text(v.motionPrompt ?? v.prompt),
				shape: frame.name.toLowerCase(),
				...frame.exact,
				chunk: "5 s",
				quality: "fast",
				// S2V fast: about a GPU minute for each 5 s of speech, with room for loading the model.
				budget: Math.min(30, Math.ceil(seconds / 5) * 1.5 + 3),
			},
		};
	}
	if (kind === "interview") {
		const a = v.interview ?? {};
		if (!hfStudioTakesInterview(a)) throw new HfStudioUnsupported("This street interview does not run on Hugging Face as asked.");
		const lines = interviewLines(a);
		const frame = studioClipFrame({ ratio: text(a.aspectRatio), width: Number(a.width), height: Number(a.height) }, false, "Landscape");
		const pick = (key: string) => text(a[key]);
		return {
			kind: "interview",
			params: {
				script: lines.map((l) => `${l.who === "left" ? "A" : "B"}: ${l.words}`).join("\n"),
				...(pick("leftImageUrl") ? { left_image: pick("leftImageUrl") } : { left: pick("leftPrompt") }),
				...(pick("rightImageUrl") ? { right_image: pick("rightImageUrl") } : { right: pick("rightPrompt") }),
				...(pick("backgroundUrl") ? { place_image: pick("backgroundUrl") } : pick("backgroundPrompt") ? { place: pick("backgroundPrompt") } : {}),
				...(pick("leftVoice") ? { voice_a: pick("leftVoice") } : {}),
				...(pick("rightVoice") ? { voice_b: pick("rightVoice") } : {}),
				// The lines are the words spoken (a line's translation when it has one).
				translate: false,
				shape: frame.name.toLowerCase(),
				...frame.exact,
				chunk: "5 s",
				quality: "fast",
				budget: Math.min(60, 8 + lines.length * 3),
			},
		};
	}
	if (kind === "upscale") {
		// Real-ESRGAN on the studio (its Upscale tab): a video, or failing that a still.
		const image = v.video ? undefined : v.images?.[0];
		if (!v.video && !image) throw new HfStudioUnsupported("An upscale needs a video or a picture.");
		const scale = Number.isFinite(v.scale) ? Math.min(4, Math.max(1.1, Number(v.scale))) : 2;
		return {
			kind: "upscale",
			params: {
				...(v.video ? { video: v.video } : { image }),
				scale,
				budget: studioUpscaleBudget(v.seconds, Boolean(v.video)),
			},
		};
	}
	if (kind === "room") {
		// Blender alone: the wall edits were sent first, as ordinary edits (lib/sets/room-walls.ts).
		const room = v.room;
		const size = (room?.sizeMeters ?? null) as Record<string, unknown> | null;
		if (!room || !size || !["x", "y", "z"].every((k) => Number(size[k]) > 0)) throw new HfStudioUnsupported("A room needs its size.");
		return { kind: "room", params: { room } };
	}
	if (kind === "object_bake") {
		const source = text(v.source);
		if (!/^https:\/\//i.test(source)) throw new HfStudioUnsupported("A bake needs the model's https address.");
		return { kind: "object_bake", params: { source, ops: (v.ops ?? []).filter((o) => typeof o === "string") } };
	}
	if (kind === "cloned_voice") {
		const lines = (v.lines ?? []).map((line) => line.trim()).filter(Boolean);
		if (lines.length === 0) throw new HfStudioUnsupported("A cloned voice needs words to say.");
		if (!v.audio) throw new HfStudioUnsupported("A cloned voice needs its recording.");
		// One GPU call: the budget only has to let it through.
		return { kind: "voice", params: { text: lines, reference: v.audio, ...(v.exaggeration === undefined ? {} : { exaggeration: v.exaggeration }), budget: 4 } };
	}
	throw new HfStudioUnsupported(`${kind} does not run on Hugging Face.`);
}

function req(value: string | undefined, name: string): string {
	const s = (value ?? "").trim();
	if (!s) throw new HfStudioUnsupported(`The job needs a ${name}.`);
	return s;
}

/** One answer of the studio's /start, /step or /stop. */
export interface StudioAnswer {
	job: string;
	done: boolean;
	stopped: boolean;
	paused: boolean;
	status: string;
	files: string[];
	/** Where the Space saved the job in the person's bucket ("<user>/<bucket>/<date>/<job folder>"), when it did. */
	savedTo: string | null;
	/** The bucket stopped taking the results: the Space makes nothing more until they are saved (or the job is stopped). */
	saveBlocked: boolean;
	saveError: string | null;
}

/**
 * The answer in a Gradio call stream (`event: complete` / `data: [answer]`), or an error with the
 * Space's message. Only files on the studio Space are kept.
 */
export function readStudioStream(text: string): StudioAnswer {
	let event = "";
	let data = "";
	for (const line of text.split(/\r?\n/)) {
		if (line.startsWith("event:")) event = line.slice(6).trim();
		else if (line.startsWith("data:")) data = line.slice(5).trim();
	}
	if (event === "error") {
		let message = "";
		try {
			const parsed = JSON.parse(data) as unknown;
			message = typeof parsed === "string" ? parsed : "";
		} catch {}
		throw new Error(message ? `Hugging Face: ${message}` : "The Hugging Face studio refused the job (it may have ended or restarted).");
	}
	if (event !== "complete") throw new Error("The Hugging Face studio did not answer.");
	return studioAnswerFrom((JSON.parse(data) as unknown[])[0]);
}

/** A studio function's answer (`/start`, `/step`, `/stop`), however it arrived. */
function studioAnswerFrom(answer: unknown): StudioAnswer {
	const body = answer as Record<string, unknown> | undefined;
	if (!body || typeof body.job !== "string") throw new Error("The Hugging Face studio answered without a job.");
	const files = Array.isArray(body.files) ? body.files.filter((f): f is string => typeof f === "string" && isStudioFile(f)) : [];
	return {
		job: body.job,
		done: body.done === true,
		stopped: body.stopped === true,
		paused: body.paused === true,
		status: typeof body.status === "string" ? body.status : "",
		files,
		savedTo: typeof body.saved_to === "string" && body.saved_to ? body.saved_to : null,
		saveBlocked: body.save_blocked === true,
		saveError: typeof body.save_error === "string" && body.save_error ? body.save_error : null,
	};
}

/** A result address on the studio Space. */
export function isStudioFile(url: string): boolean {
	return url.startsWith(`${HF_STUDIO_ORIGIN}/gradio_api/file=`);
}


/*
 * The queue way to call the studio. Gradio's `/call/<fn>/<event>` stream drops a failed call's
 * message (it sends `event: error` with `data: null`, even for the Space's own gr.Error), so a
 * call goes in by `/queue/join` instead, on a session of its own, and is read from
 * `/queue/data?session_hash=…`, whose `process_completed` carries the Space's words. Joining needs the
 * function's number, which only `/config` says; a restart may renumber, so the numbers are kept with
 * the launch's `app_id` and read again when that changes (`/gradio_api/app_id` is a few bytes).
 */

/** The studio functions' numbers in one launch of the Space. */
export interface StudioFns {
	appId: string;
	ids: Record<HfStudioFn, number>;
}

/** The numbers of /start, /step and /stop in the Space's `/config`. */
export function studioFnsFromConfig(config: unknown): StudioFns {
	const c = config as { app_id?: unknown; dependencies?: { id?: unknown; api_name?: unknown }[] } | null;
	const ids: Partial<Record<HfStudioFn, number>> = {};
	for (const dep of c?.dependencies ?? []) {
		if (typeof dep.id === "number" && HF_STUDIO_FNS.includes(dep.api_name as HfStudioFn)) ids[dep.api_name as HfStudioFn] = dep.id;
	}
	if (c?.app_id == null || HF_STUDIO_FNS.some((fn) => ids[fn] === undefined)) throw new Error("The Hugging Face studio is not ready: try again in a minute.");
	return { appId: String(c.app_id), ids: ids as Record<HfStudioFn, number> };
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** How long numbers are used without asking whether the Space restarted. */
const FNS_FRESH_MS = 30_000;

/**
 * The studio functions' numbers, kept between calls. Each use older than 30 s first asks the Space
 * for its launch id, and reads `/config` again when it changed.
 */
export function studioFnsCache(now: () => number = Date.now): (fetchImpl: Fetch, signal?: AbortSignal) => Promise<StudioFns> {
	let kept: { fns: StudioFns; at: number } | null = null;
	return async (fetchImpl, signal) => {
		if (kept && now() - kept.at < FNS_FRESH_MS) return kept.fns;
		if (kept) {
			const res = await fetchImpl(`${HF_STUDIO_ORIGIN}/gradio_api/app_id`, { signal }).catch(() => null);
			const appId = res?.ok ? ((await res.json().catch(() => null)) as { app_id?: unknown } | null)?.app_id : undefined;
			if (appId != null && String(appId) === kept.fns.appId) {
				kept.at = now();
				return kept.fns;
			}
		}
		const res = await fetchImpl(`${HF_STUDIO_ORIGIN}/config`, { signal });
		if (!res.ok) throw new Error(`The Hugging Face studio answered ${res.status}. It may be starting up: try again in a minute.`);
		const fns = studioFnsFromConfig(await res.json());
		kept = { fns, at: now() };
		return fns;
	};
}

/** A new queue session for one call. */
export function studioSessionHash(): string {
	return `ae${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

/** The `/queue/join` body for one call. `simple_format` gives the same answer `/call` gave. */
export function studioJoinBody(fns: StudioFns, fn: HfStudioFn, data: unknown[], sessionHash: string): Record<string, unknown> {
	return { data, fn_index: fns.ids[fn], session_hash: sessionHash, event_data: null, trigger_id: null, simple_format: true };
}

/** Where a queue call's answer is read: the session's stream, no token needed. */
export function studioQueueUrl(sessionHash: string): string {
	if (!/^[A-Za-z0-9_-]{8,64}$/.test(sessionHash)) throw new Error("Bad session from the Hugging Face studio.");
	return `${HF_STUDIO_ORIGIN}/gradio_api/queue/data?session_hash=${sessionHash}`;
}

/**
 * The answer to one call in its session's stream (`data: {msg, event_id, …}` lines). A failed call
 * says the Space's own words.
 */
export function readStudioQueue(text: string, eventId: string): StudioAnswer {
	for (const line of text.split(/\r?\n/)) {
		if (!line.startsWith("data:")) continue;
		let msg: { msg?: unknown; event_id?: unknown; success?: unknown; output?: { data?: unknown; error?: unknown }; message?: unknown };
		try {
			msg = JSON.parse(line.slice(5).trim());
		} catch {
			continue;
		}
		if (msg.msg === "unexpected_error") {
			throw new Error(typeof msg.message === "string" && msg.message ? `Hugging Face: ${msg.message}` : REFUSED);
		}
		if (msg.msg !== "process_completed" || msg.event_id !== eventId) continue;
		if (msg.success !== true) {
			const error = msg.output?.error;
			throw new Error(typeof error === "string" && error.trim() ? `Hugging Face: ${error.trim()}` : REFUSED);
		}
		const data = msg.output?.data;
		return studioAnswerFrom(Array.isArray(data) ? data[0] : undefined);
	}
	throw new Error("The Hugging Face studio did not answer.");
}

const REFUSED = "The Hugging Face studio refused the job (it may have ended or restarted).";

/**
 * The studio Space's state on Hugging Face (`GET https://huggingface.co/api/spaces/<space>/runtime`, no
 * token, CORS for our sites) and what a job does about it. A Space that sat unused goes to sleep and
 * takes a few minutes to start again on the first request; until then calls hang or fail, so a job
 * waits and says so ("waking") rather than look stuck.
 */
export const HF_STUDIO_RUNTIME_URL = `https://huggingface.co/api/spaces/${HF_STUDIO_SPACE}/runtime`;

/** ready: go on. wake: asleep, ask once to start it, then wait. wait: starting or building. down: it will not start by itself. */
export function studioStageStep(stage: unknown): "ready" | "wake" | "wait" | "down" {
	switch (stage) {
		case "RUNNING":
			return "ready";
		case "SLEEPING":
		case "STOPPED":
			return "wake";
		case "BUILDING":
		case "RUNNING_BUILDING":
		case "RUNNING_APP_STARTING":
		case "APP_STARTING":
		case "STARTING":
			return "wait";
		case "PAUSED":
		case "BUILD_ERROR":
		case "RUNTIME_ERROR":
		case "CONFIG_ERROR":
		case "NO_APP_FILE":
		case "DELETING":
			return "down";
		default:
			// A state this code does not know (or no answer): try the job.
			return "ready";
	}
}
