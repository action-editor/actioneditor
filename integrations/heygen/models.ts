/**
 * What can be made at HeyGen with a person's own key, as forms core can draw.
 *
 * Seven fixed models, plus one per template in the account: a template's variables are its
 * fields, so each template is its own model (`template:<id>`), read live from HeyGen.
 *
 * Not offered: text to speech (POST /v3/models/audio/tts answers in the same request and gives
 * no job to ask about later, which the submit-then-poll contract needs).
 */
import { type FetchLike, ProviderError, type ProviderModel, type ProviderModelField, type ProviderSecrets } from "@/lib/generators/types";
import { heygenCall, heygenData, type Json, list, obj, seg, str } from "./client";
import { LIMITS, MODEL, TEMPLATE_PREFIX, VAR_PREFIX } from "./requests";

/** How many templates become models: each costs one read of its variables. */
export const TEMPLATE_MODELS_MAX = 20;

type Option = { value: string; label: string };
const options = (...values: (string | [string, string])[]): Option[] =>
	values.map((v) => (typeof v === "string" ? { value: v, label: v } : { value: v[0], label: v[1] }));

const ENGINE_LABEL: Record<string, string> = {
	avatar_iii: "Avatar III",
	avatar_iv: "Avatar IV",
	avatar_v: "Avatar V",
	"heygen-avatar-6": "Avatar 6",
	"heygen-avatar-6-turbo": "Avatar 6 Turbo",
};

export function engineLabel(engine: string): string {
	return ENGINE_LABEL[engine] ?? engine;
}

const engineOptions = (...engines: string[]): Option[] => engines.map((e) => ({ value: e, label: engineLabel(e) }));

const AVATAR: ProviderModelField = {
	key: "avatar",
	label: "Avatar",
	type: "browse",
	browseKind: "avatars",
	required: true,
	help: "Open an avatar and pick one of its looks.",
};
const VOICE: ProviderModelField = { key: "voice", label: "Voice", type: "browse", browseKind: "voices" };
const SCRIPT: ProviderModelField = { key: "script", label: "Script", type: "textarea", max: LIMITS.script };
const SPEED: ProviderModelField = { key: "speed", label: "Voice speed", type: "number", min: 0.5, max: 1.5, default: 1 };
const ASPECT: ProviderModelField = {
	key: "aspect_ratio",
	label: "Shape",
	type: "select",
	options: options("16:9", "9:16", "1:1", "4:5", "5:4", ["auto", "Match the avatar"]),
	default: "16:9",
};
const TITLE: ProviderModelField = { key: "title", label: "Title", type: "text", max: LIMITS.title, help: "The name the video gets in HeyGen." };
const CAPTIONS: ProviderModelField = { key: "captions", label: "Burn captions into the video", type: "boolean", default: false };
const MOTION: ProviderModelField = {
	key: "motion_prompt",
	label: "Movement",
	type: "text",
	max: 1200,
	help: "How the avatar should move and gesture. HeyGen accepts this for photo avatars, and for video avatars only on Avatar V or Avatar 6.",
};
const BACKGROUND: ProviderModelField[] = [
	{ key: "background_color", label: "Background color", type: "text", help: "A hex color such as #1a2b3c." },
	{ key: "background_image", label: "Background picture", type: "image" },
	{ key: "remove_background", label: "Remove the avatar's own background", type: "boolean", default: false },
];

const AVATAR_ENGINE: ProviderModelField = {
	key: "engine",
	label: "Engine",
	type: "select",
	options: engineOptions("avatar_iv", "avatar_v", "heygen-avatar-6", "heygen-avatar-6-turbo", "avatar_iii"),
	help: "Leave empty for Avatar IV. A look works only with the engines listed on it; the price per minute differs by engine.",
};
const AVATAR_RESOLUTION: ProviderModelField = {
	key: "resolution",
	label: "Resolution",
	type: "select",
	options: options("720p", "1080p", ["4k", "4k (Avatar III twins and studio avatars)"]),
	default: "720p",
};

const FIXED_MODELS: ProviderModel[] = [
	{
		id: MODEL.avatarVideo,
		label: "Avatar video from a script",
		output: "video",
		about: "One of your HeyGen avatars speaks a script in a voice you choose.",
		fields: [
			AVATAR,
			{ ...SCRIPT, required: true },
			{ ...VOICE, help: "Leave empty to use the avatar's own default voice." },
			AVATAR_ENGINE,
			ASPECT,
			AVATAR_RESOLUTION,
			SPEED,
			MOTION,
			...BACKGROUND,
			CAPTIONS,
			TITLE,
		],
	},
	{
		id: MODEL.avatarAudio,
		label: "Avatar video from your audio",
		output: "video",
		about: "One of your HeyGen avatars speaks an audio file of yours (up to 10 minutes).",
		fields: [
			AVATAR,
			{ key: "audio", label: "Audio", type: "audio", required: true, help: "WAV or MP3, up to 10 minutes." },
			AVATAR_ENGINE,
			ASPECT,
			AVATAR_RESOLUTION,
			MOTION,
			...BACKGROUND,
			CAPTIONS,
			TITLE,
		],
	},
	{
		id: MODEL.photoVideo,
		label: "Talking photo",
		output: "video",
		about: "A picture of a face speaks a script or an audio file. No saved avatar is needed.",
		fields: [
			{ key: "image", label: "Picture", type: "image", required: true, help: "JPG or PNG with one clear face." },
			{ ...SCRIPT, help: "Give a script and a voice, or an audio file." },
			VOICE,
			{ key: "audio", label: "Audio", type: "audio", help: "WAV or MP3, up to 10 minutes. Used in place of a script." },
			{
				key: "engine",
				label: "Engine",
				type: "select",
				options: engineOptions("avatar_iv", "heygen-avatar-6", "heygen-avatar-6-turbo"),
				help: "Leave empty for Avatar IV.",
			},
			ASPECT,
			{ key: "resolution", label: "Resolution", type: "select", options: options("720p", "1080p"), default: "720p" },
			SPEED,
			MOTION,
			CAPTIONS,
			TITLE,
		],
	},
	{
		id: MODEL.textToVideo,
		label: "HeyGen Video 1: text to video",
		output: "video",
		about: "A short clip with sound from a description.",
		fields: [
			{ key: "prompt", label: "Prompt", type: "textarea", required: true, max: LIMITS.prompt },
			{ key: "duration", label: "Length in seconds", type: "number", min: LIMITS.videoSecondsMin, max: LIMITS.videoSecondsMax, default: 5 },
			{ key: "resolution", label: "Resolution", type: "select", options: options("480p", "768p", "1080p", "2k"), default: "768p" },
			{
				key: "aspect_ratio",
				label: "Shape",
				type: "select",
				options: options("16:9", "9:16", "1:1", "4:3", "3:4", "21:9"),
				default: "16:9",
				help: "At 1080p and 2k only 16:9 and 9:16.",
			},
		],
	},
	{
		id: MODEL.imageToVideo,
		label: "HeyGen Video 1: picture to video",
		output: "video",
		about: "A short clip with sound that starts from a picture.",
		fields: [
			{ key: "image", label: "Picture", type: "image", required: true },
			{ key: "prompt", label: "Prompt", type: "textarea", required: true, max: LIMITS.prompt },
			{ key: "duration", label: "Length in seconds", type: "number", min: LIMITS.videoSecondsMin, max: LIMITS.videoSecondsMax, default: 5 },
			{ key: "resolution", label: "Resolution", type: "select", options: options("480p", "768p", "1080p", "2k"), default: "768p" },
			{
				key: "aspect_ratio",
				label: "Shape",
				type: "select",
				options: options(["adaptive", "Match the picture"], "16:9", "9:16", "1:1", "4:3", "3:4", "21:9"),
			},
		],
	},
	{
		id: MODEL.image,
		label: "HeyGen Image 1: person in a scene",
		output: "image",
		about: "Puts the person from your pictures into the scene, pose and light of another picture. It takes no text prompt.",
		fields: [
			{ key: "identity_image", label: "Person picture", type: "image", required: true, help: "One clear face." },
			{ key: "identity_image_2", label: "Person picture 2", type: "image" },
			{ key: "identity_image_3", label: "Person picture 3", type: "image" },
			{ key: "reference_image", label: "Scene picture", type: "image", required: true, help: "The scene, pose, clothing and light come from this picture." },
			{
				key: "aspect_ratio",
				label: "Shape",
				type: "select",
				options: options("1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9"),
				help: "Leave empty to match the scene picture.",
			},
			{ key: "num_images", label: "Pictures", type: "number", min: 1, max: LIMITS.imagesMax, default: 1 },
		],
	},
];

function translationModel(languages: string[]): ProviderModel {
	const language: ProviderModelField =
		languages.length > 0
			? { key: "output_language", label: "Language", type: "select", required: true, options: languages.map((l) => ({ value: l, label: l })) }
			: { key: "output_language", label: "Language", type: "text", required: true, max: 100, help: "A language name as HeyGen lists it, such as Spanish (Spain)." };
	return {
		id: MODEL.translation,
		label: "Translate a video",
		output: "video",
		about: "The same video with the speech in another language, in the speaker's voice.",
		fields: [
			{ key: "video", label: "Video", type: "video", required: true },
			language,
			{
				key: "mode",
				label: "Mode",
				type: "select",
				options: options(["speed", "Speed"], ["precision", "Precision (slower, costs more)"]),
				default: "speed",
			},
			{ key: "translate_audio_only", label: "Translate the sound only (no lip sync)", type: "boolean", default: false },
			TITLE,
		],
	};
}

/** A template's variables as fields. Text is sent as typed; anything left empty keeps the template's own. */
export function templateModel(template: Json): ProviderModel | null {
	const id = str(template.id);
	if (!id) return null;
	const fields: ProviderModelField[] = [];
	for (const [name, raw] of Object.entries(obj(template.variables))) {
		const variable = obj(raw);
		const type = str(variable.type);
		const key = `${VAR_PREFIX}${name}`;
		const keep = "Leave empty to keep the template's own.";
		if (type === "text") {
			const own = typeof variable.content === "string" ? variable.content : "";
			fields.push({ key, label: name, type: "textarea", required: !own.trim(), max: LIMITS.templateText, ...(own.trim() ? { default: own } : {}) });
		} else if (type === "image" || type === "video" || type === "audio") {
			fields.push({ key, label: name, type, help: keep });
		} else if (type === "voice") {
			fields.push({ key, label: name, type: "browse", browseKind: "voices", help: keep });
		} else if (type === "character") {
			fields.push({ key, label: name, type: "browse", browseKind: "avatars", help: keep });
		}
	}
	fields.push({ key: "captions", label: "Captions", type: "boolean", default: false }, TITLE);
	return {
		id: `${TEMPLATE_PREFIX}${id}`,
		label: `Template: ${str(template.name) ?? id}`,
		output: "video",
		about: "Fill this HeyGen template's variables and render it.",
		fields,
	};
}

/** A refused key always surfaces; any other failure only means this optional part is left out. */
async function optional<T>(work: Promise<T>, fallback: T): Promise<T> {
	try {
		return await work;
	} catch (err) {
		if (err instanceof ProviderError && err.code === "bad_key") throw err;
		return fallback;
	}
}

async function templateModels(secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderModel[]> {
	const res = await heygenCall<unknown>(secrets, { path: "/v3/templates", query: { limit: TEMPLATE_MODELS_MAX } }, fetchImpl);
	const ids = list(res.data)
		.map((t) => str(obj(t).id))
		.filter((id): id is string => Boolean(id))
		.slice(0, TEMPLATE_MODELS_MAX);
	const details = await Promise.all(ids.map((id) => optional(heygenData<Json>(secrets, { path: `/v3/templates/${seg(id)}` }, fetchImpl), null)));
	return details.flatMap((d) => {
		const model = d ? templateModel(obj(d)) : null;
		return model ? [model] : [];
	});
}

async function translationLanguages(secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<string[]> {
	const data = obj(await heygenData(secrets, { path: "/v3/video-translations/languages" }, fetchImpl));
	// Prefer the names this account's plan can use; fall back to every name.
	const onPlan = list(data.available_on_current_plan).filter((l): l is string => typeof l === "string" && l.trim() !== "");
	const all = list(data.languages).filter((l): l is string => typeof l === "string" && l.trim() !== "");
	return onPlan.length > 0 ? onPlan : all;
}

export async function listModels(secrets: ProviderSecrets, fetchImpl?: FetchLike): Promise<ProviderModel[]> {
	const [templates, languages] = await Promise.all([
		optional(templateModels(secrets, fetchImpl), []),
		optional(translationLanguages(secrets, fetchImpl), []),
	]);
	const [avatarVideo, avatarAudio, photoVideo, ...rest] = FIXED_MODELS;
	return [avatarVideo, avatarAudio, photoVideo, translationModel(languages), ...rest, ...templates];
}
