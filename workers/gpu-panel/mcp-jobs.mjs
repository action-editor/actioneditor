/** Argument mapping for the studio panel's MCP tools. Pure: no downloads, no jobs. */

import { backgroundMode } from "./frame-size.mjs";
import { interviewOptions, parseInterviewBeats } from "./interview.mjs";
import { detectScriptLang, voiceIdLang } from "./script-lang.mjs";
import { parseScriptSegments, segmentSeconds } from "./script-segments.mjs";

export const LIP_SYNC_SOURCES = ["video_audio", "video_script", "image_voice", "image_audio"];

const MEDIA_EXT = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif",
	"video/mp4": ".mp4",
	"video/webm": ".webm",
	"video/quicktime": ".mov",
	"audio/wav": ".wav",
	"audio/x-wav": ".wav",
	"audio/wave": ".wav",
	"audio/mpeg": ".mp3",
	"audio/mp3": ".mp3",
	"audio/mp4": ".m4a",
	"audio/x-m4a": ".m4a",
	"audio/aac": ".aac",
	"audio/ogg": ".ogg",
	"audio/flac": ".flac",
	"audio/webm": ".webm",
};

const KNOWN_EXT = new Set([...Object.values(MEDIA_EXT), ".jpeg", ".jpg"]);

const MCP_PROPS = {
	prompt: { type: "string" },
	editModel: { type: "string", enum: ["klein", "qwen-edit-2511"], description: "klein (default): FLUX.2 klein 4B, fast, holds the body. qwen-edit-2511: Qwen Image Edit 2511, follows long instructions and text." },
	videoModel: { type: "string", enum: ["wan-14b", "wan-5b"], description: "wan-14b (default). wan-5b: Wan 2.2 TI2V 5B, faster, 24 fps, 5 s at most, no end frame. A spoken line always uses S2V 14B." },
	text: { type: "string", description: "Script, in whatever language it was written. For lip sync from an image, this is the narration, separate from the motion prompt." },
	translation: { type: "string", description: "Words the voice speaks. You may translate the script into the voice's language and pass it here. If you omit it, this machine translates when the script language and the AI voice differ. A voice clone is read as written unless you pass a translation." },
	voice: { type: "string", description: "Kokoro voice id, such as af_heart. Ignored when refAudioUrl is set." },
	motionPrompt: { type: "string", description: "How the picture should move." },
	durationSec: { type: "number", description: "Length of the generated video, in seconds." },
	width: { type: "number", description: "Output width in pixels. Omit to use the aspect ratio, or the workflow default. For an upscale, height is calculated so the aspect stays the same." },
	scale: { type: "number", description: "Upscale multiplier, such as 2, 4, or 1.5. A width overrides this." },
	height: { type: "number", description: "Output height in pixels. Omit to use the aspect ratio, or the workflow default." },
	aspectRatio: { type: "string", description: "Output shape, such as 9:16, 4:5, 1.91:1, 2.35, or explicit pixels 1080x1920. A small new edge is painted out from the photo. A larger change builds a new background and puts the people and objects back on it." },
	imageUrls: { type: "array", items: { type: "string" }, description: "https URLs of the source stills. People and objects are kept." },
	backgroundUrl: { type: "string", description: "https URL of a background photo. Subjects are placed onto it at the output shape." },
	backgroundMode: { type: "string", enum: ["auto", "inpaint", "redraw"], description: "auto picks from the size change. inpaint continues the photo into a small new edge. redraw builds a new background behind the subjects." },
	imageUrl: { type: "string", description: "https URL of a still or product photo. For a scene, this is the opening frame." },
	endImageUrl: { type: "string", description: "https URL of the closing frame. Wan moves from imageUrl to this still, the same as a 3090 scene with an end frame." },
	sourceUrl: { type: "string", description: "https URL of a GLB already stored for this account." },
	ops: {
		type: "array",
		items: { type: "string", enum: ["recenter", "unitScale", "flipY", "decimate", "reexport"] },
		description: "Named Blender mesh ops. Unknown ops are dropped.",
	},
	videoUrl: { type: "string", description: "https URL of a video." },
	audioUrl: { type: "string", description: "https URL of speech or a soundtrack. mp3, m4a, and wav keep their own type." },
	refAudioUrl: { type: "string", description: "https URL of a short recording of the voice. Uses Chatterbox instead of the stock voice." },
	count: { type: "number", description: "How many stills to draw, from 1 to 16. Ones that fail the nudity check or the reference face are dropped." },
	removeBackground: { type: "boolean", description: "Save a transparent PNG of the subject." },
	referenceUrl: { type: "string", description: "https URL of a face to match. Keep only stills that match it." },
	clearGlass: { type: "boolean", description: "Bottle, jar, or other see-through packaging. An opaque stand-in is painted before the mesh." },
	source: {
		type: "string",
		enum: LIP_SYNC_SOURCES,
		description: "Lip sync start. video_audio needs videoUrl and audioUrl. video_script needs videoUrl and text. image_voice needs imageUrl, a motion prompt, and text. image_audio needs imageUrl, a motion prompt, and audioUrl. Inferred when omitted.",
	},
	segments: {
		type: "array",
		description: "Extra scenes after the first. Each scene has its own line, motion prompt, and seconds (1–5). A spoken line sets the seconds. A blank line is motion only, and a blank motion uses the motion above. start=image uses that scene's imageUrl as a new starting frame. Pass translation with the words to speak, or omit it and this machine translates when the line and the AI voice differ.",
		items: {
			type: "object",
			properties: {
				text: { type: "string" },
				translation: { type: "string" },
				motion: { type: "string" },
				durationSec: { type: "number" },
				start: { type: "string", enum: ["previous", "image"] },
				endOnNext: { type: "boolean" },
				imageUrl: { type: "string" },
			},
		},
	},
	leftPrompt: { type: "string", description: "Who stands on the left. A photo URL can stand in for this." },
	rightPrompt: { type: "string", description: "Who stands on the right. A photo URL can stand in for this." },
	leftVoice: { type: "string", description: "Kokoro voice id for the left person, such as af_heart. Ignored for a voice clone." },
	rightVoice: { type: "string", description: "Kokoro voice id for the right person. Ignored for a voice clone." },
	leftEngine: { type: "string", enum: ["kokoro", "chatterbox"], description: "kokoro is an AI voice. chatterbox is a voice clone and needs leftRefAudioUrl." },
	rightEngine: { type: "string", enum: ["kokoro", "chatterbox"], description: "kokoro is an AI voice. chatterbox is a voice clone and needs rightRefAudioUrl." },
	leftImageUrl: { type: "string", description: "https URL of a photo of the left person." },
	rightImageUrl: { type: "string", description: "https URL of a photo of the right person." },
	leftRefAudioUrl: { type: "string", description: "https URL of a short recording of the left person's voice." },
	rightRefAudioUrl: { type: "string", description: "https URL of a short recording of the right person's voice." },
	backgroundPrompt: { type: "string", description: "The place. A background photo URL can stand in for this." },
	openingSec: { type: "number", description: "An establishing shot of the empty place with a slow camera drift before the first two-shot, this many seconds (0–3). 0 or omitted: none. The usual opener for a street piece is 1.5." },
	jcut: { type: "boolean", description: "The answer's sound starts a few frames before the picture cuts to the single on the speaker. Default true." },
	plateCandidates: { type: "number", description: "How many composes of the two-shot plate to draw (1–3); the face layout check keeps the best. Default 3." },
	parallel: { type: "boolean", description: "Render the lines on every live interview box at once after the plate exists. Default true; only takes effect with more than one box." },
	beats: {
		type: "array",
		description: "Street Interview lines, in order. The first line starts on the opening place. A later line starts fresh from the plate (default, sharpest), continues from the previous shot, or starts on a new background. The camera alternates between the two-shot and a single on the speaker; shot overrides that for a line. Pass translation with the words that person speaks, or omit it and this machine translates when the line and that AI voice differ. A voice clone is read as written unless you pass a translation.",
		items: {
			type: "object",
			properties: {
				who: { type: "string", enum: ["left", "right"] },
				text: { type: "string" },
				translation: { type: "string" },
				motion: { type: "string" },
				start: { type: "string", enum: ["plate", "previous", "background"] },
				shot: { type: "string", enum: ["two", "close"] },
				backgroundPrompt: { type: "string" },
				backgroundUrl: { type: "string" },
			},
		},
	},
};

const MCP_FIELDS = {
	narrate: ["text", "translation", "prompt", "voice", "refAudioUrl"],
	lip_sync: ["source", "imageUrl", "imageUrls", "videoUrl", "audioUrl", "text", "translation", "prompt", "voice", "motionPrompt", "durationSec", "refAudioUrl", "aspectRatio", "width", "height", "backgroundMode", "segments"],
	talk: ["text", "translation", "prompt", "voice", "imageUrl", "motionPrompt", "durationSec", "aspectRatio", "width", "height", "backgroundMode", "segments"],
	txt2img: ["prompt", "aspectRatio", "width", "height", "count", "removeBackground", "referenceUrl"],
	image_edit: ["prompt", "imageUrl", "imageUrls", "backgroundUrl", "aspectRatio", "width", "height", "backgroundMode", "removeBackground", "referenceUrl", "editModel"],
	i2v: ["imageUrl", "imageUrls", "motionPrompt", "prompt", "text", "translation", "voice", "durationSec", "aspectRatio", "width", "height", "backgroundMode", "segments", "videoModel"],
	scene: ["imageUrl", "endImageUrl", "imageUrls", "text", "translation", "voice", "refAudioUrl", "motionPrompt", "prompt", "durationSec", "aspectRatio", "width", "height", "segments"],
	interview: ["leftPrompt", "rightPrompt", "leftVoice", "rightVoice", "leftEngine", "rightEngine", "leftImageUrl", "rightImageUrl", "leftRefAudioUrl", "rightRefAudioUrl", "backgroundPrompt", "backgroundUrl", "beats", "openingSec", "jcut", "plateCandidates", "stillCache", "parallel", "aspectRatio", "width", "height", "plateUrl", "openingUrl", "lines", "priorLines"],
	upscale: ["imageUrl", "videoUrl", "scale", "width"],
};

export function mediaExtension(url, contentType, fallback) {
	let fromPath = "";
	try {
		fromPath = new URL(url).pathname.match(/(\.[a-z0-9]+)$/i)?.[1]?.toLowerCase() || "";
	} catch {
		fromPath = "";
	}
	if (KNOWN_EXT.has(fromPath)) return fromPath;
	const type = String(contentType || "").split(";")[0].trim().toLowerCase();
	return MEDIA_EXT[type] || fallback;
}

export function optionalNumber(value) {
	if (value == null || value === "") return undefined;
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) return undefined;
	return n;
}

export function lipSyncSource(args) {
	const explicit = String(args?.source || "").trim();
	if (explicit) {
		if (!LIP_SYNC_SOURCES.includes(explicit)) {
			throw new Error("source must be video_audio, video_script, image_voice, or image_audio.");
		}
		return explicit;
	}
	const image = Boolean(args?.imageUrl);
	const video = Boolean(args?.videoUrl);
	const audio = Boolean(args?.audioUrl);
	if (image && !video) return audio ? "image_audio" : "image_voice";
	if (audio) return "video_audio";
	if (String(args?.text || args?.prompt || "").trim()) return "video_script";
	return "video_audio";
}

export function lipSyncScript(source, args) {
	const text = String(args?.text || "").trim();
	if (source === "image_voice") {
		if (text) return text;
		if (String(args?.motionPrompt || "").trim()) return String(args?.prompt || "").trim();
		return "";
	}
	if (source === "video_script") return text || String(args?.prompt || "").trim();
	return text;
}

export function assertLipSync(source, args) {
	const fromImage = source === "image_voice" || source === "image_audio";
	if (!fromImage && !args?.videoUrl) throw new Error("Send a videoUrl.");
	if (fromImage && !args?.imageUrl) throw new Error("Send an imageUrl.");
	if ((source === "video_audio" || source === "image_audio") && !args?.audioUrl) throw new Error("Send an audioUrl.");
	if ((source === "video_script" || source === "image_voice") && !lipSyncScript(source, args)) throw new Error("Write the script.");
	if (fromImage && !String(args?.motionPrompt || args?.prompt || "").trim()) throw new Error("Write a prompt for the video.");
}

export function lipSyncSummary(source) {
	return {
		video_audio: "Video and audio",
		video_script: "Video and script",
		image_voice: "Image, prompt, and narration",
		image_audio: "Image, prompt, and audio",
	}[source] || "Lip sync";
}

export function mcpInputSchema(name) {
	/** @type {Record<string, { type?: string, enum?: readonly string[], description?: string, items?: { type?: string } }>} */
	const properties = {};
	for (const field of MCP_FIELDS[name] || []) properties[field] = MCP_PROPS[field];
	return { type: "object", properties };
}

/** A caller-supplied translation is spoken as-is. Otherwise the machine translates when the languages differ. */
export function translationRequest(text, voiceId) {
	const line = String(text || "").trim();
	const target = voiceIdLang(voiceId);
	const source = detectScriptLang(line);
	if (!line || !source || !target || source === target) return null;
	return { text: line, source, target };
}

export function lineToSpeak(text, translation, voiceId, clone = false) {
	const original = String(text || "").trim();
	const given = String(translation || "").trim();
	if (given) {
		return {
			speak: given,
			note: {
				original: original || given,
				text: given,
				source: detectScriptLang(original),
				target: voiceIdLang(voiceId),
				provided: true,
			},
			pending: null,
		};
	}
	if (clone || !original) return { speak: original, note: null, pending: null };
	const pending = translationRequest(original, voiceId);
	if (!pending) return { speak: original, note: null, pending: null };
	return { speak: original, note: null, pending };
}

export function mcpSegments(raw) {
	if (raw == null || raw === "") return undefined;
	let list = raw;
	if (typeof raw === "string") {
		const text = raw.trim();
		if (!text) return undefined;
		try {
			list = JSON.parse(text);
		} catch {
			throw new Error("The segments could not be read.");
		}
	}
	if (!Array.isArray(list)) throw new Error("The segments could not be read.");
	const segments = parseScriptSegments(list, "");
	if (!segments.length) return undefined;
	return segments.map((segment, index) => {
		const row = list[index] || {};
		const imageUrl = httpUrl(row.imageUrl);
		return {
			...segment,
			translation: String(row.translation || "").trim(),
			...(imageUrl ? { imageUrl } : {}),
			...(imageUrl && index > 0 ? { start: "image" } : {}),
		};
	});
}

export function mcpInterview(args) {
	const input = args || {};
	const side = (prefix) => ({
		prompt: String(input[`${prefix}Prompt`] || "").trim(),
		engine: input[`${prefix}Engine`] === "chatterbox" ? "chatterbox" : "kokoro",
		voice: String(input[`${prefix}Voice`] || "af_heart").trim() || "af_heart",
		imageUrl: httpUrl(input[`${prefix}ImageUrl`]),
		refAudioUrl: httpUrl(input[`${prefix}RefAudioUrl`]),
	});
	const left = side("left");
	const right = side("right");
	const background = {
		prompt: String(input.backgroundPrompt || "").trim(),
		imageUrl: httpUrl(input.backgroundUrl),
	};
	if (!left.prompt && !left.imageUrl) throw new Error("Left needs a photo or a description.");
	if (!right.prompt && !right.imageUrl) throw new Error("Right needs a photo or a description.");
	if (left.engine === "chatterbox" && !left.refAudioUrl) {
		throw new Error("Left uses Chatterbox, so upload a short recording of that voice.");
	}
	if (right.engine === "chatterbox" && !right.refAudioUrl) {
		throw new Error("Right uses Chatterbox, so upload a short recording of that voice.");
	}
	if (!background.prompt && !background.imageUrl) throw new Error("Add a background photo or describe the place.");
	let rows = input.beats;
	if (typeof rows === "string") {
		try {
			rows = JSON.parse(rows || "[]");
		} catch {
			throw new Error("The dialog could not be read.");
		}
	}
	const beats = parseInterviewBeats(rows);
	let cursor = 0;
	const list = Array.isArray(rows) ? rows : [];
	const withPlaces = beats.map((beat) => {
		while (cursor < list.length && !String(list[cursor]?.text || "").trim()) cursor += 1;
		const source = list[cursor] || {};
		cursor += 1;
		return { ...beat, backgroundUrl: httpUrl(source.backgroundUrl), translation: String(source.translation || "").trim() };
	});
	withPlaces.forEach((beat, index) => {
		if (beat.start === "background" && !beat.backgroundPrompt && !beat.backgroundUrl) {
			throw new Error(`Line ${index + 1} needs a new background photo or a description.`);
		}
	});
	return { left, right, background, beats: withPlaces };
}

/** Lines that still need this machine to translate. A provided translation is not included. */
export function translationSlots(name, args) {
	return speechPlan(name, args).pending;
}

function speechPlan(name, args) {
	const input = args || {};
	const source = name === "lip_sync" ? lipSyncSource(input) : "";
	const voice = String(input.voice || "af_heart").trim() || "af_heart";
	const clone = Boolean(String(input.refAudioUrl || "").trim()) && wantsReferenceClip(name, source);
	const notes = [];
	const pending = [];
	const consider = (slot, index, script, translation, lineVoice, lineClone) => {
		const line = lineToSpeak(script, translation, lineVoice, lineClone);
		if (line.note) notes.push({ slot, index, voice: String(lineVoice || ""), ...line.note });
		if (line.pending) pending.push({ slot, index, voice: String(lineVoice || ""), ...line.pending });
		return line.speak;
	};
	const script = source
		? lipSyncScript(source, input)
		: name === "scene" || name === "i2v"
			? String(input.text || "").trim()
			: String(input.text || input.prompt || "").trim();
	let spoken = script;
	if (name === "narrate" || name === "talk" || name === "scene" || name === "lip_sync" || (name === "i2v" && (script || String(input.translation || "").trim()))) {
		spoken = consider("text", 0, script, input.translation, voice, clone);
	}
	let segments;
	if (name === "i2v" || name === "talk" || name === "lip_sync" || name === "scene") {
		const parsed = mcpSegments(input.segments);
		if (parsed) {
			segments = parsed.map((segment, index) => {
				const speak = consider("segment", index, segment.text, segment.translation, voice, clone);
				const { translation: _omit, ...rest } = segment;
				return { ...rest, text: speak, durationSec: speak ? segmentSeconds(speak, segment.durationSec) : segment.durationSec };
			});
		}
	}
	let interview = null;
	if (name === "interview") {
		interview = mcpInterview(input);
		interview.beats = interview.beats.map((beat, index) => {
			const side = beat.who === "right" ? interview.right : interview.left;
			const speak = consider("beat", index, beat.text, beat.translation, side.voice, side.engine === "chatterbox");
			const { translation: _omit, ...rest } = beat;
			return { ...rest, text: speak };
		});
	}
	return { spoken, notes, pending, segments, interview };
}

/** Scalar job inputs. Media URLs are downloaded by the caller. */
export function mcpScalarInputs(name, args) {
	const input = args || {};
	const source = name === "lip_sync" ? lipSyncSource(input) : "";
	if (source) assertLipSync(source, input);
	const voice = String(input.voice || "af_heart").trim() || "af_heart";
	const plan = speechPlan(name, input);
	const storedText = plan.spoken || (name === "scene" || name === "i2v" ? "" : String(input.text || input.prompt || ""));
	return {
		prompt: input.prompt || input.text || "",
		text: name === "i2v" && !String(input.text || input.translation || "").trim() ? String(input.prompt || "") : storedText,
		voice,
		motionPrompt: input.motionPrompt || input.prompt || "",
		durationSec: optionalNumber(input.durationSec),
		width: optionalNumber(input.width),
		height: optionalNumber(input.height),
		scale: optionalNumber(input.scale),
		aspectRatio: String(input.aspectRatio || "").trim(),
		backgroundMode: backgroundMode(input.backgroundMode),
		endImageUrl: typeof input.endImageUrl === "string" ? input.endImageUrl.trim() : "",
		sourceUrl: typeof input.sourceUrl === "string" ? input.sourceUrl.trim() : "",
		ops: blenderObjectOps(input.ops),
		source,
		summary: plan.interview ? `Street Interview · ${plan.interview.beats.length} lines` : source ? lipSyncSummary(source) : "",
		count: (() => {
			const n = optionalNumber(input.count);
			return n ? Math.min(16, Math.round(n)) : undefined;
		})(),
		removeBackground: input.removeBackground === true || input.removeBackground === "true" || input.removeBackground === 1,
		clearGlass: input.clearGlass === true || input.clearGlass === "true" || input.clearGlass === 1,
		...(/2511/.test(String(input.editModel ?? "")) ? { model: "qwen-edit-2511" } : {}),
		...(String(input.videoModel ?? "").replace(/[^a-z0-9]/gi, "").toLowerCase() === "wan5b" ? { model: "wan-5b" } : {}),
		...(plan.notes.length ? { translations: plan.notes } : {}),
		...(plan.segments ? { segments: plan.segments } : {}),
		...(plan.interview
			? {
					left: plan.interview.left,
					right: plan.interview.right,
					background: plan.interview.background,
					beats: plan.interview.beats,
					...interviewOptions(input),
					// A redo: the earlier plate and opening clip, the lines to render
					// again and the earlier result's clips for the rest.
					...(httpUrl(input.plateUrl) ? { plateUrl: httpUrl(input.plateUrl) } : {}),
					...(httpUrl(input.openingUrl) ? { openingUrl: httpUrl(input.openingUrl) } : {}),
					...(Array.isArray(input.lines) && input.lines.length ? { lines: input.lines } : {}),
					...(Array.isArray(input.priorLines) && input.priorLines.length ? { priorLines: input.priorLines } : {}),
				}
			: {}),
	};
}

/** Same short take the 3090 uses when a scene has a closing still. */
export const SCENE_MOTION_DEFAULT =
	"Slow camera move through this room, from the opening view to the closing view. Keep the same furniture, colors, and lighting.";

const ROOM_EXTRA_FACES = ["NegX", "PosX", "NegZ", "floor", "ceiling"];
const ROOM_FACES = new Set(["PosZ", ...ROOM_EXTRA_FACES]);
const BLENDER_OBJECT_OPS = ["recenter", "unitScale", "flipY", "decimate", "reexport"];

function httpUrl(value) {
	if (typeof value !== "string") return "";
	const text = value.trim();
	return /^https?:\/\//i.test(text) ? text : "";
}

export function blenderObjectOps(raw, fallback = ["recenter", "unitScale"]) {
	if (raw == null) return [...fallback];
	if (!Array.isArray(raw)) return [...fallback];
	const out = [];
	for (const item of raw) {
		if (typeof item === "string" && BLENDER_OBJECT_OPS.includes(item) && !out.includes(item)) {
			out.push(item);
		}
	}
	return out.length ? out : [...fallback];
}

/** Opening and closing stills. A second loose URL is the end frame only for a scene. */
export function sceneStillUrls(args, { secondIsEnd = false } = {}) {
	const input = args || {};
	const list = [];
	for (const key of ["image", "imageUrl", "startFrameUrl"]) {
		const url = httpUrl(input[key]);
		if (url && !list.includes(url)) list.push(url);
	}
	for (const bag of [input.images, input.imageUrls]) {
		if (!Array.isArray(bag)) continue;
		for (const item of bag) {
			const url = httpUrl(item);
			if (url && !list.includes(url)) list.push(url);
		}
	}
	const end =
		httpUrl(input.endImage) || httpUrl(input.endImageUrl) || httpUrl(input.endFrameUrl) || (secondIsEnd ? list[1] || "" : "");
	const start = list.find((url) => url !== end) || list[0] || "";
	return { start, end: end && end !== start ? end : "" };
}

function sceneHasSpeech(args = {}) {
	if (typeof args.script === "string" && args.script.trim()) return true;
	if (!Array.isArray(args.cast)) return false;
	return args.cast.some(
		(row) => Array.isArray(row?.lines) && row.lines.some((line) => String(line ?? "").trim()),
	);
}

/**
 * Label for an account scene. The studio runs the 3090 scene job, so the
 * label names the backend that job will actually use.
 */
export function sceneAccountSummary(args = {}) {
	const backend = String(args.backend ?? "").trim().toLowerCase();
	const speech = sceneHasSpeech(args);
	let label = "Scene from a still";
	if (backend === "t2v") label = "Text to video";
	else if (backend === "s2v" && speech) label = "Talking video";
	else if (speech) label = "Walk and lip sync";
	else if (sceneStillUrls(args).end) label = "Scene from two stills";
	if (String(args.quality ?? "").trim().toLowerCase() === "draft") label = `${label} · draft`;
	return label;
}

/**
 * Content Rewards tool → studio job. An account scene, including a walk of
 * one still, keeps the 3090 backend (text-to-video, talking
 * video, walk plus lip sync, draft). Stills use the 3090 batch, gate, and
 * compose. Mesh, rigging, and Blender rooms stay on Clore.
 */
export function fleetKindForAccountJob(tool, _args) {
	const name = String(tool || "");
	if (name === "editor_animate_scene" || name === "editor_animate_image") return "fleet_scene";
	if (name === "editor_generate_image" || name === "editor_compose_image") return "fleet_still";
	if (name === "editor_generate_mesh" || name === "editor_generate_product_mesh") return null;
	if (name === "editor_compare_media") return "compare";
	if (name === "set_generate_room" || name === "object_bake_blender" || name === "object_edit_mesh") return null;
	if (name === "editor_upscale_video") return "upscale";
	if (name === "editor_interview") return "interview";
	return null;
}

const UPSCALE_NATIVE = [2, 3, 4];
export const UPSCALE_MAX_LONG = 3840;

function evenPixels(value, video) {
	let n = Math.max(2, Math.round(Number(value)));
	if (video && n % 2) n += 1;
	return n;
}

/**
 * A multiplier such as 1.5 or 2, or a target width whose height keeps the
 * source aspect. Real-ESRGAN runs at 2, 3, or 4, then the picture is fit
 * to the exact size.
 * @param {{ sourceWidth: number, sourceHeight: number, scale?: number | string, width?: number | string, video?: boolean }} opts
 */
export function upscalePlan({ sourceWidth, sourceHeight, scale, width, video = false }) {
	const sw = Math.round(Number(sourceWidth));
	const sh = Math.round(Number(sourceHeight));
	if (!(sw >= 2) || !(sh >= 2)) throw new Error("Could not read the source size.");
	const widthGiven = width != null && String(width).trim() !== "";
	const scaleGiven = scale != null && String(scale).trim() !== "";
	let targetW;
	let targetH;
	let requested;
	if (widthGiven) {
		const typed = Number(width);
		if (!Number.isFinite(typed) || typed < 2) throw new Error("Width must be a number of pixels.");
		targetW = evenPixels(typed, video);
		targetH = evenPixels((targetW * sh) / sw, video);
		requested = targetW / sw;
	} else if (scaleGiven) {
		requested = Number(scale);
		if (!Number.isFinite(requested)) throw new Error("Multiplier must be a number.");
		targetW = evenPixels(sw * requested, video);
		targetH = evenPixels(sh * requested, video);
	} else {
		throw new Error("Enter a multiplier or a width.");
	}
	if (!(requested > 1)) throw new Error("Upscale needs a size larger than the source.");
	if (requested > 4.02) throw new Error("Multiplier can be up to 4.");
	if (Math.max(targetW, targetH) > UPSCALE_MAX_LONG) {
		throw new Error(`That size is too large. The long side stays at or under ${UPSCALE_MAX_LONG}.`);
	}
	const nativeScale = UPSCALE_NATIVE.find((n) => n + 1e-6 >= requested) || 4;
	return {
		sourceWidth: sw,
		sourceHeight: sh,
		width: targetW,
		height: targetH,
		scale: Math.round(requested * 1000) / 1000,
		nativeScale,
	};
}

export function upscaleSummary(plan, { byWidth = false } = {}) {
	if (byWidth) return `Upscale ${plan.width}×${plan.height}`;
	const mult = Number.isInteger(plan.scale) ? String(plan.scale) : String(plan.scale);
	return `Upscale ${mult}× · ${plan.width}×${plan.height}`;
}

export function prepareSceneInputs(scalar, imagePaths) {
	const paths = (Array.isArray(imagePaths) ? imagePaths : []).filter(Boolean);
	const endPath = scalar?.endImagePath || paths[1] || "";
	const startPath = scalar?.imagePath || paths[0] || "";
	const motion = String(scalar?.motionPrompt || scalar?.prompt || "").trim();
	return {
		...(scalar || {}),
		imagePath: startPath,
		image1Path: startPath,
		endImagePath: endPath || undefined,
		imagePaths: startPath ? [startPath] : [],
		motionPrompt: motion || (endPath ? SCENE_MOTION_DEFAULT : ""),
		durationSec: optionalNumber(scalar?.durationSec) || (endPath ? 5 : undefined),
	};
}

/** First still is +Z. Later stills go left, right, behind, floor, ceiling. */
export function roomPhotosFromList(photos) {
	const list = Array.isArray(photos) ? photos : [];
	const out = [];
	for (let i = 0; i < list.length; i++) {
		const item = list[i];
		const url = typeof item === "string" ? item : item?.url;
		if (typeof url !== "string" || !url.trim()) continue;
		const tagged = typeof item === "object" && item && ROOM_FACES.has(item.face) ? item.face : "";
		const face = tagged || (i === 0 ? "PosZ" : ROOM_EXTRA_FACES[i - 1] || "PosZ");
		out.push({
			url: url.trim(),
			face,
			...(typeof item?.name === "string" && item.name.trim() ? { name: item.name.trim() } : {}),
		});
	}
	return out;
}

/**
 * @param {Record<string, any> | null | undefined} job
 * @param {string | null} url
 * @returns {{
 *   ok: boolean,
 *   provider: string,
 *   usedBlender: boolean,
 *   tool: string,
 *   url: string | null,
 *   mode?: string,
 *   engine?: string,
 *   added?: boolean,
 *   glbUrl?: string | null,
 *   objectId?: string | null,
 *   seed?: number | null,
 *   generationRecipe?: { seed?: number | null, prompt?: string, width?: number, height?: number } | null,
 *   width?: number | null,
 *   height?: number | null,
 *   scale?: number | null,
 *   rigged?: boolean,
 *   visemeMorphs?: string[],
 *   faceMorphs?: unknown[],
 *   animations?: unknown[],
 *   glassStandIn?: boolean,
 *   kept?: any[],
 *   discarded?: any[],
 *   backgroundRemoved?: boolean,
 * }}
 */
export function fleetJobResult(job, url) {
	const kind = String(job?.kind || "");
	const tool = job?.fleet?.tool || kind;
	if (kind === "fleet_still") {
		const kept = Array.isArray(job?.kept) ? job.kept : [];
		const recipe = job?.generationRecipe && typeof job.generationRecipe === "object" ? job.generationRecipe : null;
		return {
			ok: kept.length > 0,
			provider: "comfy",
			mode: job?.mode === "compose" ? "compose" : "txt2img",
			usedBlender: false,
			tool,
			url: kept[0]?.url ?? null,
			kept,
			backgroundRemoved: job?.backgroundRemoved === true,
			discarded: Array.isArray(job?.discarded) ? job.discarded : [],
			...(recipe?.seed ? { seed: recipe.seed } : {}),
			...(recipe?.width ? { width: recipe.width } : {}),
			...(recipe?.height ? { height: recipe.height } : {}),
			...(recipe ? { generationRecipe: recipe } : {}),
		};
	}
	if (kind === "compare") {
		return {
			ok: true,
			provider: "auraface",
			usedBlender: false,
			tool,
			url: null,
			kept: Array.isArray(job?.kept) ? job.kept : [],
			discarded: Array.isArray(job?.discarded) ? job.discarded : [],
		};
	}
	const blenderKind = kind === "room" || kind === "blender_object";
	const glb = blenderKind || String(job?.outputName || "").endsWith(".glb");
	const character = kind === "character";
	return {
		ok: Boolean(url),
		provider: blenderKind ? "blender" : "comfy",
		usedBlender: blenderKind,
		tool: job?.fleet?.tool || kind,
		url: url || null,
		...(glb ? { glbUrl: url || null, objectId: job?.fleet?.objectId ?? null } : {}),
		seed: job?.inputs?.seed ?? null,
		generationRecipe: {
			seed: job?.inputs?.seed ?? null,
			prompt: job?.inputs?.prompt || job?.inputs?.motionPrompt || "",
			width: kind === "upscale" ? job?.width : job?.inputs?.width,
			height: kind === "upscale" ? job?.height : job?.inputs?.height,
		},
		...(kind === "upscale"
			? { width: job?.width ?? null, height: job?.height ?? null, scale: job?.inputs?.scale ?? null }
			: {}),
		...(character
			? {
					rigged: job?.rigged === true,
					visemeMorphs: Array.isArray(job?.visemeMorphs) ? job.visemeMorphs : [],
					faceMorphs: Array.isArray(job?.faceMorphs) ? job.faceMorphs : [],
					animations: Array.isArray(job?.animations) ? job.animations : [],
				}
			: {}),
		...(kind === "fleet_product" ? { glassStandIn: job?.glassStandIn === true } : {}),
	};
}

export function wantsReferenceClip(name, source) {
	return Boolean(name === "narrate" || name === "scene" || source === "video_script" || source === "image_voice");
}
