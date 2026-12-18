/**
 * The Higgsfield models this app offers, as a table: one row per endpoint.
 *
 * Higgsfield has no documented list-models call, so the catalogue is fixed and refreshed by hand
 * from each model's "Complete JSON schema" (docs.higgsfield.ai/docs/models/…) or its Console page
 * (dash.higgsfield.ai/models/{model id}/llms.txt). A row's `id` is the endpoint path
 * (`POST https://api.higgsfield.ai/{id}`). A row lists only parameters read in that schema, with
 * the schema's own allowed values and defaults; parameters this app's form cannot express
 * (Kling `elements` and `multi_prompt`, Recraft colour objects, long reference arrays) are left
 * out, which the API allows because they are optional.
 *
 * Every row was compared with both sources on 2026-12-01; README.md ("The model table, checked
 * 2026-12-01") lists the rows only one of them confirms and the fields left out. A row's `price`
 * is the Console page's published rate on that day.
 *
 * To add a model: add one row. `frames` names which of Higgsfield's three start/end frame field
 * spellings the endpoint uses; the form always calls them `start_image` and `end_image`.
 *
 * Pure data: no Node, no network.
 */

/** How an endpoint spells its start and end frame. */
export type FrameScheme = "start_only" | "last_image" | "end_image" | "first_last";

export const FRAME_FIELDS: Record<FrameScheme, { start: string; end?: string }> = {
	/** `image_url` alone: no end frame on this endpoint. */
	start_only: { start: "image_url" },
	/** Kling 3.0 Standard / Pro image-to-video. */
	last_image: { start: "image_url", end: "last_image_url" },
	/** Seedance, LTX, MiniMax H3, PixVerse, Wan 2.7 / 3.0, Kling 4.0. */
	end_image: { start: "image_url", end: "end_image_url" },
	/** Kling O3 and Kling Omni first-last-frame. */
	first_last: { start: "first_frame_url", end: "last_frame_url" },
};

/** The form's names for the two frames, whatever the endpoint calls them. */
export const START_IMAGE = "start_image";
export const END_IMAGE = "end_image";

interface ParamBase {
	/** The API's own field name. Also the form's key, except for a `list` (see there). */
	key: string;
	label: string;
	help?: string;
	/** Send this one only when that other form key has a value (a strength with no reference means nothing). */
	onlyWith?: string;
}

export type Param =
	| (ParamBase & { kind: "text"; required?: boolean; long?: boolean; minLen?: number; maxLen?: number })
	| (ParamBase & { kind: "choice"; values: readonly (string | number)[]; default?: string | number })
	| (ParamBase & { kind: "number"; min: number; max: number; integer: boolean; default?: number; required?: boolean })
	| (ParamBase & { kind: "flag"; default?: boolean })
	/** One public https URL. */
	| (ParamBase & { kind: "media"; media: "image" | "video" | "audio"; required?: boolean })
	/** An array of URLs, drawn as `slots` single inputs named after what they hold: `image_1`, `image_2`… (`video_1`, `audio_1`). */
	| (ParamBase & { kind: "list"; media: "image" | "video" | "audio"; min: number; max: number; slots: number })
	/** An id picked from one of the browse lists (integrations/higgsfield/browse.ts). */
	| (ParamBase & { kind: "pick"; browseKind: string; required?: boolean; shape?: "selection" });

/** A rule between two inputs that the schema states in words: when `when` holds, `need` must have a value (one of `oneOf` when given). */
export interface Rule {
	when: [key: string, equals: string | number | boolean];
	need: string;
	oneOf?: readonly (string | number | boolean)[];
	say: string;
}

/** "Give at least one of these": form keys (`image_1`, `video_1`, `start_image`…), for endpoints whose page says so in words. */
export interface NeedOne {
	keys: readonly string[];
	say: string;
}

export interface ModelRow {
	/** The endpoint path. */
	id: string;
	label: string;
	output: "image" | "video";
	about: string;
	/**
	 * Higgsfield's published self-serve price, in US dollars, as the model's Console page stated
	 * it on the day the row was checked. Shown beside the model; the estimate call, asked with
	 * the person's own key, is what they are really charged. Absent where the page publishes none.
	 */
	price?: string;
	frames?: { scheme: FrameScheme; startRequired: boolean };
	params: Param[];
	rules?: Rule[];
	needOne?: NeedOne[];
}

// ── Small builders, so a row reads like the schema it was copied from ────────

const prompt = (required: boolean, limits: { minLen?: number; maxLen?: number } = {}): Param => ({
	kind: "text",
	key: "prompt",
	label: "Prompt",
	long: true,
	required,
	...limits,
});
const text = (key: string, label: string, limits: { maxLen?: number; minLen?: number } = {}, help?: string): Param => ({
	kind: "text",
	key,
	label,
	...limits,
	help,
});
const choice = (key: string, label: string, values: readonly (string | number)[], dflt?: string | number, help?: string): Param => ({
	kind: "choice",
	key,
	label,
	values,
	default: dflt,
	help,
});
const int = (key: string, label: string, min: number, max: number, dflt?: number, help?: string): Param => ({
	kind: "number",
	key,
	label,
	min,
	max,
	integer: true,
	default: dflt,
	help,
});
const flag = (key: string, label: string, dflt?: boolean, help?: string): Param => ({ kind: "flag", key, label, default: dflt, help });
const aspect = (values: readonly string[], dflt?: string): Param => choice("aspect_ratio", "Aspect ratio", values, dflt);
const resolution = (values: readonly string[], dflt: string): Param => choice("resolution", "Resolution", values, dflt);
const seconds = (min: number, max: number, dflt: number): Param => int("duration", "Seconds", min, max, dflt);
const secondsOf = (values: readonly number[], dflt: number): Param => choice("duration", "Seconds", values, dflt);
const seed = (min: number, max: number): Param => int("seed", "Seed", min, max, undefined, "The same seed and settings ask for the same sample. Leave empty for a random one.");
const images = (min: number, max: number, label = "Reference image"): Param => ({
	kind: "list",
	key: "image_urls",
	label,
	media: "image",
	min,
	max,
	slots: Math.min(max, 4),
});
const videos = (min: number, max: number, label = "Reference video"): Param => ({
	kind: "list",
	key: "video_urls",
	label,
	media: "video",
	min,
	max,
	slots: Math.min(max, 2),
});
const audios = (min: number, max: number, label = "Reference audio"): Param => ({
	kind: "list",
	key: "audio_urls",
	label,
	media: "audio",
	min,
	max,
	slots: Math.min(max, 2),
});
const file = (key: string, label: string, media: "image" | "video" | "audio", required = false, help?: string): Param => ({ kind: "media", key, label, media, required, help });
const sound = (dflt: "on" | "off"): Param => choice("sound", "Sound", ["on", "off"], dflt, "Native audio. On costs more per second.");
const audio = (dflt: boolean): Param => flag("generate_audio", "Make audio", dflt);
const cfg: Param = { kind: "number", key: "cfg_scale", label: "Prompt strength", min: 0, max: 1, integer: false, default: 0.5 };
const negative = (limits: { minLen?: number; maxLen?: number } = {}): Param => text("negative_prompt", "Leave out", limits, "What the result should avoid.");
const soulId = (version: string): Param => ({
	kind: "pick",
	key: "custom_reference_id",
	label: "Soul ID",
	browseKind: "soul_ids",
	help: `A finished Soul ID trained for ${version} in the same Higgsfield account.`,
});
const soulStrength: Param = {
	kind: "number",
	key: "custom_reference_strength",
	label: "Soul ID strength",
	min: 0,
	max: 1,
	integer: false,
	default: 1,
	onlyWith: "custom_reference_id",
	help: "Keep it above 0 when a Soul ID is chosen.",
};

const SOUL_ASPECTS = ["9:16", "16:9", "4:3", "3:4", "1:1", "2:3", "3:2"] as const;
const SOUL_SEED = seed(1, 1_000_000);
const BATCH = choice("batch_size", "Images", [1, 4], 1);
const QWEN_ASPECTS = ["1:1", "2:3", "3:2", "3:4", "4:3", "7:9", "9:7", "9:16", "16:9", "21:9"] as const;
const SEEDREAM_ASPECTS = ["auto", "1:1", "4:3", "16:9", "3:2", "21:9", "3:4", "9:16", "2:3"] as const;
const KLING_IMAGE_ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "auto"] as const;
const RECRAFT_ASPECTS = ["1:1", "2:1", "1:2", "3:2", "2:3", "4:3", "3:4", "5:4", "4:5", "6:10", "14:10", "10:14", "16:9", "9:16"] as const;
const KLING_ASPECTS = ["16:9", "9:16", "1:1"] as const;
const KLING4_ASPECTS = ["21:9", "16:9", "9:16", "1:1"] as const;
const SIX_ASPECTS = ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"] as const;
const WAN3_ASPECTS = ["16:9", "4:3", "1:1", "3:4", "9:16", "adaptive"] as const;
const FIVE_ASPECTS = ["16:9", "9:16", "1:1", "4:3", "3:4"] as const;
const H3_ASPECTS = ["auto", "adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
const INT32 = 2_147_483_647;
const LTX_MOVES = ["dolly_in", "dolly_out", "dolly_left", "dolly_right", "jib_up", "jib_down", "static", "focus_shift"] as const;

const H3_FAST_ASPECTS = H3_ASPECTS;
const KLING4_REF_ASPECTS = ["21:9", "16:9", "9:16", "1:1", "adaptive"] as const;
const GENJUTSU_SIZES = ["720p", "480p", "1080p"] as const;
const ONE_REFERENCE: NeedOne = { keys: ["image_1", "video_1", "audio_1"], say: "Add at least one reference: an image, a video or an audio file." };
const IMAGE_OR_VIDEO: NeedOne = { keys: ["image_1", "video_1"], say: "Add at least one reference image or video." };

/** Cinema Studio 4.0's own names, as its schema lists them. */
const CINEMA_MOVES = [
	"snorricam", "robot-arm", "tilt-up", "rack-focus", "tilt-down", "pov", "pan-left", "crane-up", "pan-right", "crane-down", "side-tracking",
	"pedestal-up", "pedestal-down", "handheld", "tracking", "drone-orbit", "dolly-zoom", "aerial-pullback", "static-shot", "bullet-time", "whip-pan",
	"slow-zoom-in", "arc-left", "slow-zoom-out", "arc-right", "truck-right", "dolly-in", "truck-left", "dolly-out", "slider-right", "crush-zoom",
	"slider-left", "helicopter-shot",
] as const;
const CINEMA_PALETTES = [
	"static-noon", "twilight-fable", "back-row-kissing-seats", "on-the-other-side-of-the-porthole", "the-emerald-ambush", "highway-standoff",
	"the-faded-fresco", "oil-ochre", "the-mountain-convent", "ghost-in-the-code", "pink-velvet", "two-days-to-the-horizon", "industrial-fog",
	"stairs-go-up", "field-post", "home-is-the-next-gas-station", "glossy-flesh", "the-crimson-ballet", "neon-rain-at-midnight",
	"the-morning-after-rain", "the-iron-borough", "the-ground", "the-investigation", "turquoise-mirage", "a-dream-in-color", "breakfast-on-schedule",
	"favela-gold", "a-hotel-for-one", "after-dark", "crimson-vigi", "the-neighbors-saw-everything", "the-grey-channel", "mirage-at-noon",
	"bubblegum-boulevard", "yellow-room", "the-earth-keeps-things-reluctantly", "tropic-fever-dream", "bioluminescent-night",
	"dont-turn-it-off-im-watching", "the-silk-curtain-falls", "the-butterfly", "playtime", "wallpaper-romance", "overtime", "the-way-home-is-longer",
	"everyone-speaks-in-whispers", "runaway-summer", "amber-wasteland", "the-circus", "gasoline-sunset",
] as const;

const THINKING_NEEDS_EXTEND: Rule = {
	when: ["enable_thinking", true],
	need: "prompt_extend",
	oneOf: [true],
	say: "Thinking needs Extend prompt on. Turn both off to send the prompt as written.",
};
const HDR_NEEDS_1080: Rule = { when: ["dynamic_range", "hdr"], need: "resolution", oneOf: ["1080p", "4k"], say: "HDR needs 1080p or 4k." };

/** A text-to-video row and its image-to-video twin, which differ by the frames and (often) the aspect ratio. */
function videoPair(family: {
	label: string;
	about: string;
	price?: string;
	textId: string;
	imageId: string;
	scheme: FrameScheme;
	/** Whether the image endpoint's schema marks the prompt required. */
	imagePromptRequired: boolean;
	promptLimits?: { minLen?: number; maxLen?: number };
	/** Parameters both endpoints take, after the prompt. */
	shared: Param[];
	/** Parameters only the text endpoint takes (the aspect ratio, where the image decides the framing). */
	textOnly?: Param[];
	imageOnly?: Param[];
	rules?: Rule[];
}): ModelRow[] {
	return [
		{
			id: family.textId,
			label: `${family.label}: text to video`,
			output: "video",
			about: family.about,
			price: family.price,
			params: [prompt(true, family.promptLimits), ...family.shared, ...(family.textOnly ?? [])],
			rules: family.rules,
		},
		{
			id: family.imageId,
			label: `${family.label}: image to video`,
			output: "video",
			about: family.about,
			price: family.price,
			frames: { scheme: family.scheme, startRequired: true },
			params: [prompt(family.imagePromptRequired, family.promptLimits), ...family.shared, ...(family.imageOnly ?? [])],
			rules: family.rules,
		},
	];
}

export const MODEL_ROWS: readonly ModelRow[] = [
	// ── Images ───────────────────────────────────────────────────────────────
	{
		id: "higgsfield-ai/soul/v2/standard",
		label: "Soul V2",
		output: "image",
		about: "Higgsfield's own photo model, with styles and trained characters (Soul IDs).",
		params: [
			prompt(true),
			aspect(SOUL_ASPECTS, "1:1"),
			resolution(["720p", "1080p"], "720p"),
			flag("enhance_prompt", "Enhance prompt", false),
			soulId("Soul V2"),
			soulStrength,
			{ kind: "pick", key: "style_id", label: "Style", browseKind: "soul_styles_v2" },
			SOUL_SEED,
			BATCH,
		],
	},
	{
		id: "higgsfield-ai/soul/cinema",
		label: "Soul Cinema",
		output: "image",
		about: "Soul with one fixed cinematic look.",
		params: [
			prompt(true),
			aspect(SOUL_ASPECTS, "1:1"),
			flag("enhance_prompt", "Enhance prompt", false),
			resolution(["720p", "1080p"], "720p"),
			soulId("Soul Cinema"),
			soulStrength,
			SOUL_SEED,
			BATCH,
		],
	},
	{
		id: "higgsfield-ai/soul/standard",
		label: "Soul",
		output: "image",
		about: "The first Soul model, with its own style list.",
		params: [
			prompt(true),
			aspect(SOUL_ASPECTS, "4:3"),
			flag("enhance_prompt", "Enhance prompt", false),
			{ kind: "pick", key: "style_id", label: "Style", browseKind: "soul_styles" },
			// In both of Higgsfield's schemas for this endpoint. (On Soul V2 the docs say it "currently has no effect", so it is not offered there.)
			{ kind: "number", key: "style_strength", label: "Style strength", min: 0, max: 1, integer: false, default: 1, onlyWith: "style_id" },
			resolution(["720p", "1080p"], "720p"),
			SOUL_SEED,
			soulId("Soul"),
			soulStrength,
			{ kind: "media", key: "image_reference_url", label: "Image to guide the prompt", media: "image", help: "Guides prompt enhancement. It is not a Soul ID." },
			BATCH,
		],
	},
	{
		id: "bytedance/seedream/v5.0/pro/text-to-image",
		label: "Seedream 5.0 Pro",
		output: "image",
		about: "Text to image.",
		params: [prompt(true, { minLen: 1 }), resolution(["1k", "1.5k", "2k"], "2k"), aspect(SEEDREAM_ASPECTS, "1:1")],
	},
	{
		id: "bytedance/seedream/v5.0/pro/edit",
		label: "Seedream 5.0 Pro: edit",
		output: "image",
		about: "Change or combine up to 10 images with a prompt (the form offers 4).",
		params: [prompt(true, { minLen: 1 }), images(1, 10, "Image"), resolution(["1k", "1.5k", "2k"], "2k"), aspect(SEEDREAM_ASPECTS, "1:1")],
	},
	{
		id: "kling-image/v4.0/text-to-image",
		label: "Kling Image 4.0",
		output: "image",
		about: "Text to image, up to 8k.",
		params: [prompt(true, { minLen: 1, maxLen: 50_000 }), resolution(["2k", "4k", "8k"], "2k"), aspect(KLING_IMAGE_ASPECTS, "auto")],
	},
	{
		id: "kling-image/v4.0/edit",
		label: "Kling Image 4.0: edit",
		output: "image",
		about: "Edit JPG or PNG images with a prompt. Name them @image_1, @image_2 in the prompt.",
		params: [prompt(true, { minLen: 1, maxLen: 50_000 }), images(1, 10, "Image"), resolution(["2k", "4k", "8k"], "2k"), aspect(KLING_IMAGE_ASPECTS, "auto")],
	},
	{
		id: "alibaba/qwen-image-3/text-to-image",
		label: "Qwen Image 3",
		output: "image",
		about: "Text to image.",
		params: [
			prompt(true, { minLen: 1 }),
			resolution(["1k", "2k"], "1k"),
			aspect(QWEN_ASPECTS, "1:1"),
			flag("prompt_extend", "Extend prompt", true),
			flag("enable_thinking", "Thinking", true),
			negative(),
			seed(0, INT32),
		],
		rules: [THINKING_NEEDS_EXTEND],
	},
	{
		id: "alibaba/qwen-image-3/edit",
		label: "Qwen Image 3: edit",
		output: "image",
		about: "Edit one to three images with a prompt.",
		params: [
			prompt(true, { minLen: 1 }),
			images(1, 3, "Image"),
			resolution(["1k", "2k"], "1k"),
			aspect(QWEN_ASPECTS, "1:1"),
			flag("prompt_extend", "Extend prompt", true),
			flag("enable_thinking", "Thinking", true),
			negative(),
			seed(0, INT32),
		],
		rules: [THINKING_NEEDS_EXTEND],
	},
	{
		id: "xai/grok-imagine-image-2.0",
		label: "Grok Image 2.0",
		output: "image",
		about: "Text to image, or an edit when images are given.",
		params: [
			prompt(true),
			choice("quality", "Quality", ["low", "medium"], "medium"),
			images(0, 10),
			resolution(["1k", "2k"], "1k"),
			aspect(["auto", "1:1", "1:2", "2:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16"], "auto"),
		],
	},
	{
		id: "ideogram/v4.0",
		label: "Ideogram 4.0",
		output: "image",
		about: "Text to image that is good at lettering, or a remix of one image.",
		params: [
			prompt(true, { minLen: 2, maxLen: 2048 }),
			{ kind: "media", key: "image_url", label: "Image to remix", media: "image" },
			aspect(
				["1:1", "1:2", "2:1", "2:3", "3:2", "4:5", "5:4", "9:16", "16:9", "5:8", "8:5", "3:4", "4:3", "9:22", "22:9", "9:23", "23:9", "3:8", "8:3", "5:12", "12:5", "1:3", "3:1"],
				"1:1",
			),
			{ ...int("image_weight", "Keep of the image", 1, 100, undefined, "How much of the remixed image is kept, 1 to 100."), onlyWith: "image_url" },
			choice("rendering_speed", "Speed", ["TURBO", "DEFAULT", "QUALITY"], "DEFAULT"),
		],
	},
	{
		id: "recraft/v4.1/text-to-image",
		label: "Recraft V4.1",
		output: "image",
		about: "Text to image for design work, at 1k.",
		params: [prompt(true, { minLen: 1, maxLen: 10_000 }), resolution(["1k"], "1k"), aspect(RECRAFT_ASPECTS, "1:1"), choice("output_format", "File type", ["jpg", "png", "webp"], "jpg")],
	},
	{
		id: "recraft/v4.1/pro/text-to-image",
		label: "Recraft V4.1 Pro",
		output: "image",
		about: "Text to image for design work, at 2k.",
		params: [prompt(true, { minLen: 1, maxLen: 10_000 }), resolution(["2k"], "2k"), aspect(RECRAFT_ASPECTS, "1:1"), choice("output_format", "File type", ["jpg", "png", "webp"], "jpg")],
	},
	{
		id: "z-image/turbo",
		label: "Z-Image Turbo",
		output: "image",
		about: "Fast, low-cost text to image.",
		params: [
			prompt(true, { minLen: 1, maxLen: 800 }),
			resolution(["1k", "2k"], "1k"),
			aspect(QWEN_ASPECTS, "1:1"),
			flag("prompt_extend", "Extend prompt", false, "On uses the higher price tier."),
			seed(0, INT32),
		],
	},
	{
		id: "marketing-studio/image/flare",
		label: "Marketing Studio Image 2.5 Flare",
		output: "image",
		about: "Product and ad images, from a prompt alone or from a preset with a product photo.",
		price: "by tokens used; about $0.016 for a 1k picture at low quality, more at higher quality and size",
		params: [
			prompt(true, { minLen: 1, maxLen: 5000 }),
			choice("quality", "Quality", ["low", "medium", "high", "xhigh", "max"], "high"),
			{ kind: "pick", key: "preset_id", label: "Preset", browseKind: "marketing_presets" },
			images(0, 16, "Image"),
			resolution(["1k", "2k", "4k"], "2k"),
			aspect(["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"], "auto"),
			flag("enhance_prompt", "Enhance with the preset", false, "Needs a preset and one or two images: the product first, a person second."),
		],
		rules: [
			{ when: ["enhance_prompt", true], need: "preset_id", say: "Enhance with the preset needs a preset." },
			{ when: ["enhance_prompt", true], need: "image_1", say: "Enhance with the preset needs the product image." },
		],
	},
	{
		id: "higgsfield/ai-influencer",
		label: "AI Influencer",
		output: "image",
		about: "A made-up character from a short brief and picked looks.",
		params: [
			text("brief", "Brief", { maxLen: 4000 }),
			choice("tier", "Type", ["normal", "freak", "total", "insects", "frogs", "cats", "dogs", "capybaras", "birds"], "normal"),
			{
				kind: "pick",
				key: "selection",
				label: "Looks",
				browseKind: "influencer_options",
				shape: "selection",
				help: "Options picked from the AI Influencer list. Which ones apply depends on the type.",
			},
			{ kind: "media", key: "image_url", label: "Image", media: "image" },
			seed(1, 1_000_000),
		],
	},

	// ── Video: Kling ─────────────────────────────────────────────────────────
	...videoPair({
		label: "Kling 4.0",
		about: "Kling's newest model: up to 30 seconds, up to 4k.",
		price: "$0.1257 at 720p, $0.1879 at 1080p, $0.549 at 4k a second of video; HDR adds $0.047 (1080p) or $0.078 (4k) a second",
		textId: "kling-video/v4.0/text-to-video",
		imageId: "kling-video/v4.0/image-to-video",
		scheme: "end_image",
		imagePromptRequired: false,
		promptLimits: { minLen: 1 },
		shared: [seconds(3, 30, 10), resolution(["720p", "1080p", "4k"], "1080p"), choice("dynamic_range", "Dynamic range", ["sdr", "hdr"], "sdr", "HDR needs 1080p or 4k and costs more.")],
		textOnly: [aspect(KLING4_ASPECTS, "16:9")],
		rules: [HDR_NEEDS_1080],
	}),
	...videoPair({
		label: "Kling 4.0 Flash",
		about: "The faster, cheaper Kling 4.0, at 720p.",
		textId: "kling-video/v4.0-flash/text-to-video",
		imageId: "kling-video/v4.0-flash/image-to-video",
		scheme: "start_only",
		imagePromptRequired: false,
		promptLimits: { minLen: 1 },
		shared: [seconds(3, 20, 10), resolution(["720p"], "720p")],
		textOnly: [aspect(KLING4_ASPECTS, "16:9")],
	}),
	// Kling 3.0's schema leaves `prompt` optional, but its page says "Always include a non-empty top-level prompt".
	...videoPair({
		label: "Kling 3.0 Pro",
		about: "1080p, 3 to 15 seconds, with native sound.",
		price: "$0.0962 without sound, $0.1443 with sound a second of video",
		textId: "kling-video/v3.0/pro/text-to-video",
		imageId: "kling-video/v3.0/pro/image-to-video",
		scheme: "last_image",
		imagePromptRequired: true,
		shared: [sound("on"), seconds(3, 15, 5), cfg],
		textOnly: [aspect(KLING_ASPECTS, "16:9")],
	}),
	...videoPair({
		label: "Kling 3.0 Standard",
		about: "720p, 3 to 15 seconds, with native sound.",
		price: "$0.0714 without sound, $0.1071 with sound a second of video",
		textId: "kling-video/v3.0/std/text-to-video",
		imageId: "kling-video/v3.0/std/image-to-video",
		scheme: "last_image",
		imagePromptRequired: true,
		shared: [sound("on"), seconds(3, 15, 5), cfg],
		textOnly: [aspect(KLING_ASPECTS, "16:9")],
	}),
	...videoPair({
		label: "Kling 3.0 Turbo",
		about: "Faster Kling 3.0, without sound.",
		price: "$0.0839 at 720p, $0.1049 at 1080p a second of video",
		textId: "kling-video/v3.0-turbo/text-to-video",
		imageId: "kling-video/v3.0-turbo/image-to-video",
		scheme: "start_only",
		imagePromptRequired: true,
		shared: [seconds(3, 15, 5), resolution(["720p", "1080p"], "720p")],
		textOnly: [aspect(KLING_ASPECTS, "16:9")],
	}),
	...videoPair({
		label: "Kling 2.6 Pro",
		about: "1080p, 5 or 10 seconds, with native sound.",
		price: "$0.0666 without sound, $0.1332 with sound a second of video",
		textId: "kling-video/v2.6/pro/text-to-video",
		imageId: "kling-video/v2.6/pro/image-to-video",
		scheme: "start_only",
		imagePromptRequired: true,
		shared: [sound("on"), secondsOf([5, 10], 5), cfg],
		textOnly: [aspect(KLING_ASPECTS, "16:9")],
		imageOnly: [aspect(KLING_ASPECTS)],
	}),
	...videoPair({
		label: "Kling 2.5 Turbo Pro",
		about: "1080p, 5 or 10 seconds, no sound.",
		price: "$0.0525 a second of video",
		textId: "kling-video/v2.5-turbo/pro/text-to-video",
		imageId: "kling-video/v2.5-turbo/pro/image-to-video",
		scheme: "start_only",
		imagePromptRequired: true,
		shared: [secondsOf([5, 10], 5), cfg, negative()],
	}),
	{
		// The schema leaves both frames optional; the page says `first_frame_url` "supplies the starting frame", so the form asks for it.
		id: "kling-video/o3/first-last-frame",
		label: "Kling O3: first and last frame",
		output: "video",
		about: "A clip that moves from one picture to another.",
		price: "Standard (720p) $0.0683 without sound, $0.0911 with; Pro (1080p) $0.0860 without sound, $0.1075 with, a second of video",
		frames: { scheme: "first_last", startRequired: true },
		params: [prompt(true), choice("mode", "Tier", ["std", "pro", "4k"], "pro"), sound("off"), seconds(3, 15, 5), aspect(KLING_ASPECTS)],
	},
	{
		id: "kling-video/omni/first-last-frame",
		label: "Kling Omni: first and last frame",
		output: "video",
		about: "A clip that moves from one picture to another.",
		price: "$0.0632 at 720p, $0.0837 at 1080p a second of video",
		frames: { scheme: "first_last", startRequired: true },
		params: [prompt(true), choice("mode", "Tier", ["std", "pro"], "pro"), secondsOf([5, 10], 5), aspect(KLING_ASPECTS, "16:9")],
	},

	// ── Video: Seedance ──────────────────────────────────────────────────────
	...videoPair({
		label: "Seedance 2.5",
		about: "ByteDance's model: 4 to 30 seconds with sound.",
		price: "$0.1177 at 480p, $0.2647 at 720p, $0.6518 at 1080p a second of video",
		textId: "bytedance/seedance-2.5/text-to-video",
		imageId: "bytedance/seedance-2.5/image-to-video",
		scheme: "end_image",
		imagePromptRequired: false,
		promptLimits: { minLen: 1 },
		shared: [seconds(4, 30, 5), resolution(["480p", "720p", "1080p"], "720p"), choice("bitrate_mode", "Bitrate", ["standard", "high"], "high"), audio(true)],
		textOnly: [aspect(SIX_ASPECTS, "16:9")],
	}),
	...videoPair({
		label: "Seedance 2.0",
		about: "4 to 15 seconds with sound, up to 4k.",
		price: "$0.0804 at 480p, $0.1735 at 720p, $0.4293 at 1080p, $0.8907 at 4k a second of video",
		textId: "bytedance/seedance-2.0/text-to-video",
		imageId: "bytedance/seedance-2.0/image-to-video",
		scheme: "end_image",
		imagePromptRequired: false,
		promptLimits: { minLen: 1 },
		shared: [seconds(4, 15, 5), resolution(["480p", "720p", "1080p", "4k"], "720p"), audio(true)],
		textOnly: [aspect(SIX_ASPECTS, "16:9")],
	}),

	// ── Video: Wan ───────────────────────────────────────────────────────────
	...videoPair({
		label: "Wan 3.0 Prime",
		about: "Alibaba's top Wan model: 2 to 30 seconds with sound.",
		price: "$0.0510 at 480p, $0.1050 at 720p, $0.2100 at 1080p a second of video",
		textId: "alibaba/wan-3.0-prime/text-to-video",
		imageId: "alibaba/wan-3.0-prime/image-to-video",
		scheme: "end_image",
		imagePromptRequired: true,
		shared: [seconds(2, 30, 5), resolution(["480p", "720p", "1080p"], "1080p"), aspect(WAN3_ASPECTS, "adaptive"), audio(true), flag("enable_thinking", "Thinking", false), seed(0, INT32)],
	}),
	...videoPair({
		label: "Wan 3.0",
		about: "2 to 30 seconds with sound.",
		price: "$0.0375 at 480p, $0.0750 at 720p, $0.1500 at 1080p a second of video",
		textId: "alibaba/wan-3.0/text-to-video",
		imageId: "alibaba/wan-3.0/image-to-video",
		scheme: "end_image",
		imagePromptRequired: true,
		shared: [seconds(2, 30, 5), resolution(["480p", "720p", "1080p"], "1080p"), aspect(WAN3_ASPECTS, "adaptive"), audio(true), flag("enable_thinking", "Thinking", false), seed(0, INT32)],
	}),
	...videoPair({
		label: "Wan 2.7",
		about: "2 to 15 seconds, and it can follow an audio file.",
		price: "$0.0750 at 720p, $0.1125 at 1080p a second of video",
		textId: "wan/v2.7/text-to-video",
		imageId: "wan/v2.7/image-to-video",
		scheme: "end_image",
		imagePromptRequired: false,
		shared: [
			seconds(2, 15, 5),
			{ kind: "media", key: "audio_url", label: "Audio to follow", media: "audio" },
			resolution(["720p", "1080p"], "720p"),
			flag("prompt_extend", "Extend prompt", false),
			negative(),
			seed(1, 2_147_483_646),
		],
		textOnly: [aspect(FIVE_ASPECTS, "16:9")],
	}),

	// ── Video: MiniMax ───────────────────────────────────────────────────────
	...videoPair({
		label: "MiniMax H3",
		about: "2K video, 5 to 15 seconds.",
		textId: "minimax/h3/text-to-video",
		imageId: "minimax/h3/image-to-video",
		scheme: "end_image",
		imagePromptRequired: true,
		promptLimits: { minLen: 1 },
		shared: [seconds(5, 15, 5), resolution(["2K"], "2K"), aspect(H3_ASPECTS, "auto"), flag("aigc_watermark", "Visible AI watermark", false)],
	}),
	...videoPair({
		label: "MiniMax Hailuo 2.3 Standard",
		about: "768p video, 6 or 10 seconds.",
		textId: "minimax/hailuo-2.3/standard/text-to-video",
		imageId: "minimax/hailuo-2.3/standard/image-to-video",
		scheme: "start_only",
		imagePromptRequired: true,
		shared: [secondsOf([6, 10], 6), flag("prompt_optimizer", "Improve prompt", true)],
	}),

	// ── Video: PixVerse, LTX, Happy Horse, Grok ──────────────────────────────
	...videoPair({
		label: "PixVerse V6",
		about: "1 to 15 seconds with sound.",
		price: "without sound $0.025 (360p), $0.035 (540p), $0.045 (720p), $0.090 (1080p); with sound $0.035, $0.045, $0.060, $0.115 a second of video",
		textId: "pixverse/v6/text-to-video",
		imageId: "pixverse/v6/image-to-video",
		scheme: "end_image",
		imagePromptRequired: true,
		promptLimits: { minLen: 1, maxLen: 5000 },
		shared: [
			{ kind: "number", key: "duration", label: "Seconds", min: 1, max: 15, integer: false, default: 5 },
			resolution(["360p", "540p", "720p", "1080p"], "720p"),
			audio(true),
			negative({ minLen: 1, maxLen: 2048 }),
			seed(0, INT32),
		],
		textOnly: [aspect(["16:9", "4:3", "1:1", "3:4", "9:16"], "16:9")],
	}),
	...videoPair({
		label: "LTX-2.5 Fast",
		about: "6, 8 or 10 seconds with sound, up to 4k.",
		textId: "lightricks/ltx-2.5/text-to-video/fast",
		imageId: "lightricks/ltx-2.5/image-to-video/fast",
		scheme: "end_image",
		imagePromptRequired: true,
		promptLimits: { minLen: 2, maxLen: 5000 },
		shared: [
			secondsOf([6, 8, 10], 6),
			resolution(["720p", "1080p", "2k", "4k"], "720p"),
			aspect(["16:9", "9:16"], "16:9"),
			choice("fps", "Frames per second", [24, 25, 48, 50], 25),
			audio(true),
			choice("camera_movement", "Camera move", LTX_MOVES),
		],
	}),
	...videoPair({
		label: "LTX-2.5 Pro",
		about: "6, 8 or 10 seconds with sound, at 720p or 1080p.",
		textId: "lightricks/ltx-2.5/text-to-video/pro",
		imageId: "lightricks/ltx-2.5/image-to-video/pro",
		scheme: "end_image",
		imagePromptRequired: true,
		promptLimits: { minLen: 2, maxLen: 5000 },
		shared: [
			secondsOf([6, 8, 10], 6),
			resolution(["720p", "1080p"], "720p"),
			aspect(["16:9", "9:16"], "16:9"),
			choice("fps", "Frames per second", [24, 25, 50], 25),
			audio(true),
			choice("camera_movement", "Camera move", LTX_MOVES),
		],
	}),
	{
		id: "alibaba/happy-horse/v1.1/text-to-video",
		label: "HappyHorse 1.1: text to video",
		output: "video",
		about: "3 to 15 seconds at 720p or 1080p.",
		params: [prompt(true), seconds(3, 15, 5), resolution(["720p", "1080p"], "1080p"), aspect(FIVE_ASPECTS, "16:9"), seed(1, 2_147_483_646)],
	},
	{
		id: "alibaba/happy-horse/v1.1/image-to-video",
		label: "HappyHorse 1.1: image to video",
		output: "video",
		about: "2 to 15 seconds from one picture.",
		frames: { scheme: "start_only", startRequired: true },
		params: [prompt(false), seconds(2, 15, 5), resolution(["720p", "1080p"], "1080p"), seed(1, 2_147_483_646)],
	},
	{
		// The endpoint is named reference-to-video; this row uses its text-only and one-first-frame modes, which the page documents.
		id: "xai/grok-imagine-video/v1.5/reference-to-video",
		label: "Grok Imagine Video 1.5",
		output: "video",
		about: "1 to 15 seconds from a prompt, or from a prompt and a first frame.",
		frames: { scheme: "start_only", startRequired: false },
		params: [
			prompt(true),
			seconds(1, 15, 5),
			resolution(["480p", "720p", "1080p"], "480p"),
			aspect(["auto", "1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"], "auto"),
		],
	},

	// ── Video from video ─────────────────────────────────────────────────────
	{
		id: "higgsfield/genjutsu/restyle/v1.0",
		label: "Genjutsu Restyle",
		output: "video",
		about: "Redraws a video in a chosen style and keeps its motion and sound. The video must be 4 seconds or longer; only the first 30 are used.",
		price: "roughly $0.318 at 480p, $0.681 at 720p, $1.632 at 1080p a second of video",
		params: [
			{ kind: "media", key: "video_url", label: "Video", media: "video", required: true },
			{ kind: "pick", key: "preset_id", label: "Style", browseKind: "restyle_presets", required: true },
			text("prompt", "Prompt", { maxLen: 10_000 }),
			images(0, 5, "Character image"),
			resolution(["480p", "720p", "1080p"], "720p"),
		],
	},

	// ── Added 2026-12-01 from each endpoint's own page (dash.higgsfield.ai/models/{id}/llms.txt) ──

	// ── More images ──────────────────────────────────────────────────────────
	{
		id: "marketing-studio/image",
		label: "Marketing Studio Image",
		output: "image",
		about: "Campaign images up to 4k, from a prompt alone or from a preset with a product photo.",
		price: "by tokens used; about $0.016 for a 1k picture at low quality, more at higher quality and size",
		params: [
			prompt(true, { minLen: 1, maxLen: 5000 }),
			choice("quality", "Quality", ["low", "medium", "high"], "high"),
			{ kind: "pick", key: "preset_id", label: "Preset", browseKind: "marketing_presets" },
			images(0, 16, "Image"),
			resolution(["1k", "2k", "4k"], "2k"),
			aspect(["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"], "auto"),
			flag("enhance_prompt", "Enhance with the preset", false, "Needs a preset and one or two images: the product first, a person second. Costs 10% more."),
		],
		rules: [
			{ when: ["enhance_prompt", true], need: "preset_id", say: "Enhance with the preset needs a preset." },
			{ when: ["enhance_prompt", true], need: "image_1", say: "Enhance with the preset needs the product image." },
		],
	},
	{
		id: "marketing-studio/image/sunburst",
		label: "Marketing Studio Image 2.5 Sunburst",
		output: "image",
		about: "Product and ad images with the Sunburst model, from a prompt alone or from a preset with a product photo.",
		price: "by tokens used; about $0.016 for a 1k picture at low quality, more at higher quality and size",
		params: [
			prompt(true, { minLen: 1, maxLen: 5000 }),
			choice("quality", "Quality", ["low", "medium", "high", "xhigh", "max"], "high"),
			{ kind: "pick", key: "preset_id", label: "Preset", browseKind: "marketing_presets" },
			images(0, 16, "Image"),
			resolution(["1k", "2k", "4k"], "2k"),
			aspect(["auto", "1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "21:9"], "auto"),
			flag("enhance_prompt", "Enhance with the preset", false, "Needs a preset and one or two images: the product first, a person second."),
		],
		rules: [
			{ when: ["enhance_prompt", true], need: "preset_id", say: "Enhance with the preset needs a preset." },
			{ when: ["enhance_prompt", true], need: "image_1", say: "Enhance with the preset needs the product image." },
		],
	},
	{
		id: "higgsfield/ads-studio/v1.0",
		label: "Ads Studio",
		output: "image",
		about: "Ad concepts from one brief: each concept comes back as one 2k picture.",
		price: "by tokens used; Higgsfield's example is about $0.084 a picture",
		params: [
			prompt(true, { minLen: 1, maxLen: 8000 }),
			text("niche", "Niche", { maxLen: 1000 }),
			text("target_audience", "Audience", { maxLen: 2000 }),
			text("language", "Language", { maxLen: 80 }),
			int("batch_size", "Concepts", 1, 8, 1, "Each concept is one picture."),
			images(0, 10, "Image"),
			aspect(["1:1", "4:5", "5:4", "16:9", "9:16", "4:3", "3:4", "21:9", "3:2", "2:3", "2:1", "1:2"], "1:1"),
		],
	},
	{
		id: "kling-image/v4.0/text-to-image/series",
		label: "Kling Image 4.0: series",
		output: "image",
		about: "A set of 2 to 10 pictures that belong together, from one prompt.",
		params: [
			prompt(true, { minLen: 1, maxLen: 50_000 }),
			{ kind: "number", key: "series_amount", label: "Pictures", min: 2, max: 10, integer: true, required: true },
			resolution(["2k", "4k", "8k"], "2k"),
			aspect(KLING_IMAGE_ASPECTS, "auto"),
		],
	},
	{
		id: "kling-image/v4.0/edit/series",
		label: "Kling Image 4.0: edit as a series",
		output: "image",
		about: "A set of 2 to 10 pictures that belong together, from your images and a prompt.",
		params: [
			prompt(true, { minLen: 1, maxLen: 50_000 }),
			images(1, 10, "Image"),
			{ kind: "number", key: "series_amount", label: "Pictures", min: 2, max: 10, integer: true, required: true },
			resolution(["2k", "4k", "8k"], "2k"),
			aspect(KLING_IMAGE_ASPECTS, "auto"),
		],
	},
	{
		id: "recraft/v4.1/utility/text-to-image",
		label: "Recraft V4.1 Utility",
		output: "image",
		about: "Recraft's utility model for design work, at 1k.",
		params: [prompt(true, { minLen: 1, maxLen: 10_000 }), resolution(["1k"], "1k"), aspect(RECRAFT_ASPECTS, "1:1"), choice("output_format", "File type", ["jpg", "png", "webp"], "jpg")],
	},
	{
		id: "recraft/v4.1/utility/pro/text-to-image",
		label: "Recraft V4.1 Utility Pro",
		output: "image",
		about: "Recraft's utility model for design work, at 2k.",
		params: [prompt(true, { minLen: 1, maxLen: 10_000 }), resolution(["2k"], "2k"), aspect(RECRAFT_ASPECTS, "1:1"), choice("output_format", "File type", ["jpg", "png", "webp"], "jpg")],
	},

	// ── More Kling ───────────────────────────────────────────────────────────
	...videoPair({
		label: "Kling 3.0 4K",
		about: "Kling 3.0 at 4k, 3 to 15 seconds, with native sound.",
		price: "$0.3151 a second of video",
		textId: "kling-video/v3.0/4k/text-to-video",
		imageId: "kling-video/v3.0/4k/image-to-video",
		scheme: "last_image",
		imagePromptRequired: true,
		shared: [sound("on"), seconds(3, 15, 5), cfg],
		textOnly: [aspect(KLING_ASPECTS, "16:9")],
	}),
	{
		id: "kling-video/v2.5-turbo/standard/image-to-video",
		label: "Kling 2.5 Turbo Standard: image to video",
		output: "video",
		about: "720p, 5 or 10 seconds, no sound: Kling's lowest price.",
		price: "$0.0315 a second of video",
		frames: { scheme: "start_only", startRequired: true },
		params: [prompt(true), secondsOf([5, 10], 5), cfg, negative()],
	},
	{
		id: "kling-video/v4.0/reference-to-video",
		label: "Kling 4.0: references to video",
		output: "video",
		about: "A new clip guided by reference images or videos. Name them @image_1, @video_1 in the prompt.",
		price: "$0.1257 at 720p, $0.1879 at 1080p, $0.549 at 4k a second of video; more with a reference video",
		frames: { scheme: "end_image", startRequired: false },
		params: [
			prompt(true, { minLen: 1 }),
			seconds(3, 30, 10),
			images(0, 10),
			videos(0, 5),
			resolution(["720p", "1080p", "4k"], "1080p"),
			aspect(KLING4_REF_ASPECTS, "adaptive"),
			choice("dynamic_range", "Dynamic range", ["sdr", "hdr"], "sdr", "HDR needs 1080p or 4k and costs more."),
		],
		rules: [HDR_NEEDS_1080],
	},
	{
		id: "kling-video/v4.0/video-edit",
		label: "Kling 4.0: edit a video",
		output: "video",
		about: "Changes a video with a prompt, with optional reference images or videos.",
		price: "$0.1544 at 720p, $0.2336 at 1080p a second of video; 4k is priced on input and output length together",
		frames: { scheme: "end_image", startRequired: false },
		params: [
			prompt(true, { minLen: 1 }),
			file("video_url", "Video", "video", true),
			seconds(3, 30, 10),
			images(0, 10),
			videos(0, 5),
			resolution(["720p", "1080p", "4k"], "1080p"),
			aspect(KLING4_REF_ASPECTS, "adaptive"),
			choice("dynamic_range", "Dynamic range", ["sdr", "hdr"], "sdr", "HDR needs 1080p or 4k and costs more."),
		],
		rules: [HDR_NEEDS_1080],
	},
	{
		id: "kling-video/v4.0-flash/reference-to-video",
		label: "Kling 4.0 Flash: references to video",
		output: "video",
		about: "The faster Kling 4.0, guided by reference images or videos, at 720p.",
		price: "$0.094 a second of video with no reference video; with one, $0.063 a second of input and output together",
		frames: { scheme: "start_only", startRequired: false },
		params: [prompt(true, { minLen: 1 }), seconds(3, 20, 10), images(0, 10), videos(0, 5), resolution(["720p"], "720p"), aspect(KLING4_REF_ASPECTS, "16:9")],
	},
	{
		// The schema leaves the prompt optional; the page says "Always include a non-empty top-level prompt".
		// `image_urls` has no stated limit there: 4 is what this form sends, not Higgsfield's number.
		id: "kling-video/o3/image-reference",
		label: "Kling O3: images to video",
		output: "video",
		about: "A clip guided by reference images, with an optional first and last frame.",
		price: "Standard (720p) $0.0683 without sound, $0.0911 with; Pro (1080p) $0.0860 without sound, $0.1075 with, a second of video",
		frames: { scheme: "first_last", startRequired: false },
		params: [prompt(true), choice("mode", "Tier", ["std", "pro", "4k"], "std"), sound("off"), seconds(3, 15, 5), images(0, 4), aspect(KLING_ASPECTS)],
	},
	{
		id: "kling-video/o3/video-reference",
		label: "Kling O3: video to video",
		output: "video",
		about: "A new clip that follows one reference video, with up to four reference images.",
		price: "$0.0945 at 720p, $0.1263 at 1080p a second of video",
		params: [prompt(true), videos(1, 1, "Reference video"), images(0, 4), choice("mode", "Tier", ["std", "pro"], "pro"), seconds(3, 10, 5), aspect(KLING_ASPECTS)],
	},
	{
		id: "kling-video/o3/video-edit",
		label: "Kling O3: edit a video",
		output: "video",
		about: "Changes one video with a prompt. The video must be 3 to 15.5 seconds and at most 200 MB; the result is as long as it.",
		price: "$0.0945 at 720p, $0.1263 at 1080p a second of the source video",
		params: [prompt(true), videos(1, 1, "Video"), images(0, 4), choice("mode", "Tier", ["std", "pro", "4k"], "pro")],
	},
	{
		// `image_urls` has no stated limit in the schema: 4 is what this form sends.
		id: "kling-video/omni/image-reference",
		label: "Kling Omni: images to video",
		output: "video",
		about: "A clip guided by reference images.",
		price: "$0.0632 at 720p, $0.0837 at 1080p a second of video",
		params: [prompt(true), choice("mode", "Tier", ["std", "pro"], "pro"), seconds(3, 10, 5), images(0, 4), aspect(KLING_ASPECTS, "16:9")],
	},
	{
		id: "kling-video/omni/video-reference",
		label: "Kling Omni: video to video",
		output: "video",
		about: "A new clip that follows one reference video, with up to four reference images.",
		price: "$0.0945 at 720p, $0.1252 at 1080p a second of video",
		params: [prompt(true), videos(1, 1, "Reference video"), images(0, 4), choice("mode", "Tier", ["std", "pro"], "pro"), seconds(3, 10, 5), aspect(KLING_ASPECTS, "16:9")],
	},
	{
		id: "kling-video/omni/video-edit",
		label: "Kling Omni: edit a video",
		output: "video",
		about: "Changes one video with a prompt. The video must be 3 to 10 seconds and at most 200 MB; the result is as long as it.",
		price: "$0.0945 at 720p, $0.1252 at 1080p a second of the source video",
		params: [prompt(true), videos(1, 1, "Video"), images(0, 4), choice("mode", "Tier", ["std", "pro"], "pro")],
	},
	...(
		[
			["kling-video/v3/motion-control/pro", "Kling 3.0 Motion Control Pro", "1080p", "$0.1189"],
			["kling-video/v3/motion-control/std", "Kling 3.0 Motion Control Standard", "720p", "$0.0920"],
			["kling-video/motion-control/pro", "Kling 2.6 Motion Control Pro", "1080p", "$0.0779"],
			["kling-video/motion-control/std", "Kling 2.6 Motion Control Standard", "720p", "$0.0523"],
		] as const
	).map(
		([id, label, size, rate]): ModelRow => ({
			id,
			label,
			output: "video",
			about: `Makes the character in a picture move like the person in a video, at ${size}. The video must be 3 to 30 seconds; the result is as long as it.`,
			price: `${rate} a second of the motion video`,
			params: [
				file("image_url", "Character image", "image", true, "Up to 10 MB."),
				file("video_url", "Motion video", "video", true),
				prompt(false),
				choice("keep_original_sound", "Keep the video's sound", ["yes", "no"], "yes"),
				choice("character_orientation", "Character faces as in", ["image", "video"], "video"),
			],
		}),
	),

	// ── References, edits and extensions: Seedance ───────────────────────────
	{
		id: "bytedance/seedance-2.5/reference-to-video",
		label: "Seedance 2.5: references to video",
		output: "video",
		about: "A new clip guided by reference images, videos or audio.",
		price: "$0.1177 at 480p, $0.2647 at 720p, $0.6518 at 1080p a second of video; more with a reference video",
		params: [
			prompt(false, { minLen: 1 }),
			seconds(4, 30, 5),
			images(0, 30),
			videos(0, 10),
			audios(0, 10),
			resolution(["480p", "720p", "1080p"], "720p"),
			aspect(SIX_ASPECTS, "16:9"),
			choice("bitrate_mode", "Bitrate", ["standard", "high"], "high"),
			audio(true),
		],
		needOne: [ONE_REFERENCE],
	},
	{
		id: "bytedance/seedance-2.0/reference-to-video",
		label: "Seedance 2.0: references to video",
		output: "video",
		about: "A new clip guided by reference images, videos or audio, up to 4k.",
		price: "$0.0804 at 480p, $0.1735 at 720p, $0.4293 at 1080p, $0.8907 at 4k a second of video; more with a reference video",
		params: [prompt(false, { minLen: 1 }), seconds(4, 15, 5), images(0, 9), videos(0, 3), audios(0, 3), resolution(["480p", "720p", "1080p", "4k"], "720p"), aspect(SIX_ASPECTS, "16:9"), audio(true)],
		needOne: [ONE_REFERENCE],
	},
	{
		id: "bytedance/seedance-2.5/video-edit",
		label: "Seedance 2.5: edit a video",
		output: "video",
		about: "Changes a video with a prompt. The result is as long as the video and framed like it.",
		price: "$0.1387 at 480p, $0.3264 at 720p, $0.7858 at 1080p a second of the source video",
		params: [
			prompt(true, { minLen: 1 }),
			file("video_url", "Video", "video", true),
			images(0, 30),
			videos(0, 9),
			audios(0, 10),
			resolution(["480p", "720p", "1080p"], "720p"),
			choice("bitrate_mode", "Bitrate", ["standard", "high"], "high"),
			audio(true),
		],
	},
	{
		id: "bytedance/seedance-2.5/video-extend",
		label: "Seedance 2.5: extend a video",
		output: "video",
		about: "Continues a video for 4 to 30 more seconds.",
		price: "$0.1387 at 480p, $0.3264 at 720p, $0.7858 at 1080p a second added",
		params: [
			prompt(true, { minLen: 1 }),
			file("video_url", "Video", "video", true),
			seconds(4, 30, 5),
			images(0, 30),
			videos(0, 9),
			audios(0, 10),
			resolution(["480p", "720p", "1080p"], "720p"),
			choice("bitrate_mode", "Bitrate", ["standard", "high"], "high"),
			audio(true),
		],
	},

	// ── References: Wan, Happy Horse ─────────────────────────────────────────
	...(
		[
			["alibaba/wan-3.0-prime/reference-to-video", "Wan 3.0 Prime", "$0.0510 at 480p, $0.1050 at 720p, $0.2100 at 1080p"],
			["alibaba/wan-3.0/reference-to-video", "Wan 3.0", "$0.0375 at 480p, $0.0750 at 720p, $0.1500 at 1080p"],
		] as const
	).map(
		([id, name, rates]): ModelRow => ({
			id,
			label: `${name}: references to video`,
			output: "video",
			about: "A clip guided by reference images, videos or audio (WAV or MP3). Reference videos: 1 to 30 seconds each, 30 in all.",
			price: `${rates} a second of video; about twice that with a reference video`,
			params: [
				prompt(true),
				seconds(2, 30, 5),
				images(0, 10),
				videos(0, 5),
				audios(0, 5),
				resolution(["480p", "720p", "1080p"], "1080p"),
				aspect(WAN3_ASPECTS, "adaptive"),
				// `prompt_extend` is on the Console page's schema and not on the docs site's: left out until they agree.
				audio(true),
				flag("enable_thinking", "Thinking", false),
				seed(0, INT32),
			],
		}),
	),
	{
		// The page: "The combined number of image and video references must not exceed 5".
		id: "wan/v2.7/reference-to-video",
		label: "Wan 2.7: references to video",
		output: "video",
		about: "A 2 to 10 second clip guided by reference images or videos, five in all at most.",
		price: "$0.0750 at 720p, $0.1125 at 1080p a second of video",
		params: [
			prompt(true),
			seconds(2, 10, 5),
			images(0, 5),
			videos(0, 5),
			resolution(["720p", "1080p"], "720p"),
			aspect(["16:9", "9:16"], "16:9"),
			flag("prompt_extend", "Extend prompt", false),
			negative(),
			seed(1, 2_147_483_646),
		],
		needOne: [IMAGE_OR_VIDEO],
	},
	{
		id: "wan/v2.6/text-to-video",
		label: "Wan 2.6: text to video",
		output: "video",
		about: "5, 10 or 15 seconds, and it can follow an audio file.",
		price: "$0.0752 at 720p, $0.1129 at 1080p a second of video",
		params: [
			prompt(true),
			secondsOf([5, 10, 15], 5),
			file("audio_url", "Audio to follow", "audio"),
			resolution(["720p", "1080p"], "720p"),
			flag("multi_shots", "Several shots", false),
			flag("prompt_extend", "Extend prompt", false),
			seed(-1, 10_000_000),
		],
	},
	{
		id: "wan/v2.6/image-to-video",
		label: "Wan 2.6: image to video",
		output: "video",
		about: "5, 10 or 15 seconds from one picture, and it can follow an audio file.",
		price: "$0.0752 at 480p and 720p, $0.1129 at 1080p a second of video",
		frames: { scheme: "start_only", startRequired: true },
		params: [
			prompt(true),
			secondsOf([5, 10, 15], 5),
			file("audio_url", "Audio to follow", "audio"),
			resolution(["480p", "720p", "1080p"], "720p"),
			flag("multi_shots", "Several shots", false),
			flag("prompt_extend", "Extend prompt", false),
			negative(),
			seed(-1, 10_000_000),
		],
	},
	{
		id: "wan/v2.6/reference-to-video",
		label: "Wan 2.6: video to video",
		output: "video",
		about: "A 5 or 10 second clip guided by one to three reference videos.",
		price: "$0.0752 at 720p, $0.1129 at 1080p a second of video",
		params: [prompt(true), videos(1, 3), secondsOf([5, 10], 5), resolution(["720p", "1080p"], "720p"), aspect(FIVE_ASPECTS, "16:9")],
	},
	{
		// The page: "Provide 1–9 reference images. This limit is enforced at submission even though the stored JSON Schema does not set minItems or maxItems."
		id: "alibaba/happy-horse/v1.1/reference-to-video",
		label: "HappyHorse 1.1: images to video",
		output: "video",
		about: "2 to 15 seconds guided by one to nine reference images.",
		params: [prompt(true), images(1, 9), seconds(2, 15, 5), resolution(["720p", "1080p"], "1080p"), seed(1, 2_147_483_646)],
	},
	{
		id: "alibaba/happy-horse/text-to-video",
		label: "Happy Horse 1.0: text to video",
		output: "video",
		about: "The earlier Happy Horse: 3 to 15 seconds at 720p or 1080p.",
		params: [prompt(true), seconds(3, 15, 5), resolution(["720p", "1080p"], "720p"), aspect(FIVE_ASPECTS, "16:9"), seed(1, 2_147_483_646)],
	},
	{
		id: "alibaba/happy-horse/image-to-video",
		label: "Happy Horse 1.0: image to video",
		output: "video",
		about: "The earlier Happy Horse: 2 to 15 seconds from one picture.",
		frames: { scheme: "start_only", startRequired: true },
		params: [prompt(false), seconds(2, 15, 5), resolution(["720p", "1080p"], "720p"), seed(1, 2_147_483_646)],
	},
	{
		id: "alibaba/happy-horse/reference-to-video",
		label: "Happy Horse 1.0: images to video",
		output: "video",
		about: "The earlier Happy Horse: 2 to 15 seconds guided by reference images.",
		params: [prompt(true), images(1, 9), seconds(2, 15, 5), resolution(["720p", "1080p"], "720p"), seed(1, 2_147_483_646)],
	},

	// ── MiniMax H3 Highspeed and Lite (Console pages only), H3 references (docs page only) ──
	...(
		[
			["minimax/h3-highspeed", "MiniMax H3 Highspeed", "auto", H3_FAST_ASPECTS, "$0.04 at 480P, $0.06 at 768P", "$0.03"],
			["minimax/h3-lite", "MiniMax H3 Lite", "16:9", ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"], "$0.025 at 480P, $0.04 at 768P", "$0.02"],
		] as const
	).flatMap(([base, name, ratio, refAspects, refRates, perImage]): ModelRow[] => {
		const shared = [seconds(4, 15, 5), resolution(["480P", "768P"], "768P")];
		const limits = { minLen: 1, maxLen: 7000 };
		return [
			{
				id: `${base}/text-to-video`,
				label: `${name}: text to video`,
				output: "video",
				about: "4 to 15 seconds at 480P or 768P.",
				params: [prompt(true, limits), ...shared, aspect(H3_ASPECTS, ratio)],
			},
			{
				// The schema leaves the start frame optional; a row called image to video asks for it.
				id: `${base}/image-to-video`,
				label: `${name}: image to video`,
				output: "video",
				about: "4 to 15 seconds from a start picture, with an optional end picture.",
				frames: { scheme: "end_image", startRequired: true },
				params: [prompt(true, limits), ...shared, aspect(H3_ASPECTS, ratio)],
			},
			{
				id: `${base}/reference-to-video`,
				label: `${name}: references to video`,
				output: "video",
				about: "4 to 15 seconds guided by reference images, videos or audio.",
				price: `${refRates} a second of output and input video together; each reference image past five adds ${perImage}`,
				params: [prompt(true, limits), ...shared, images(0, 9), videos(0, 3), audios(0, 3), aspect(refAspects, ratio)],
			},
		];
	}),
	{
		id: "minimax/h3/reference-to-video",
		label: "MiniMax H3: references to video",
		output: "video",
		about: "2K video, 5 to 15 seconds, guided by reference images or videos.",
		params: [
			prompt(true, { minLen: 1 }),
			seconds(5, 15, 5),
			images(0, 9),
			videos(0, 3),
			audios(0, 3),
			resolution(["2K"], "2K"),
			aspect(H3_ASPECTS, "auto"),
			flag("aigc_watermark", "Visible AI watermark", false),
		],
		needOne: [IMAGE_OR_VIDEO],
	},

	// ── Genjutsu, Cinema Studio ──────────────────────────────────────────────
	...(
		[
			["higgsfield/genjutsu/motion-transfer/v1.0", "Genjutsu Motion Transfer", "Puts the motion of a video onto the characters and scenes in your pictures. The video must be 4 seconds or longer; only the first 30 are used.", "$0.1540 at 480p, $0.3446 at 720p, $0.8346 at 1080p a second of the source video"],
			["higgsfield/genjutsu/object-swap/v1.0", "Genjutsu Object Swap", "Swaps an object in a video for the one in your pictures. The video must be 4 seconds or longer and at least 409,600 pixels a frame; only the first 30 seconds are used.", "$0.1540 at 480p, $0.3446 at 720p, $0.8346 at 1080p a second of the source video"],
			["higgsfield/genjutsu-light/motion-transfer/v1.0", "Genjutsu Light Motion Transfer", "A lower-cost motion transfer. It uses the first 15 seconds of the video and keeps its sound.", "$0.0739 at 480p, $0.1471 at 720p, $0.2936 at 1080p a second of video"],
		] as const
	).map(
		([id, label, about, price]): ModelRow => ({
			id,
			label,
			output: "video",
			about,
			price,
			params: [file("video_url", "Video", "video", true), images(1, 8), prompt(false, { maxLen: 10_000 }), resolution(GENJUTSU_SIZES, "720p")],
		}),
	),
	{
		id: "higgsfield/cinema-studio/4.0",
		label: "Cinema Studio 4.0",
		output: "video",
		about: "A directed clip of 4 to 30 seconds with camera, lens, light and colour choices, from a prompt alone or with references. Name references <<<image_1>>>, <<<video_1>>>, <<<audio_1>>> in the prompt. A choice left empty is made for you.",
		price: "by video tokens: $0.0214 per 1,000 tokens at 480p or 720p with no reference video, which Higgsfield lists as from $0.2057 a second",
		params: [
			prompt(true, { minLen: 1 }),
			seconds(4, 30, 5),
			images(0, 30),
			videos(0, 10),
			audios(0, 10),
			resolution(["480p", "720p"], "720p"),
			aspect(SIX_ASPECTS, "16:9"),
			audio(true),
			choice("genre", "Genre", ["epic", "drama", "noir", "comedy", "horror", "action"]),
			choice("era", "Era", ["1960s", "1980s", "1990s", "2000s", "2020s"]),
			choice("pacing", "Pacing", ["chaotic", "dynamic", "calm", "single-shot"]),
			choice("light", "Light", ["silhouette", "practicals", "window", "overhead-fall", "contre-jour", "soft-cross"]),
			choice("camera_model", "Camera", ["modern", "35mm-film", "8mm-film", "dv-camcorder"]),
			choice("camera_lens", "Lens", ["clean-sharp", "anamorphic", "vintage-anamorphic", "warm-vintage", "halation-vintage"]),
			choice("camera_aperture", "Aperture", ["f14-wide-open", "f4-moderate", "f11-deep-focus"]),
			choice("camera_movement", "Camera move", CINEMA_MOVES),
			choice("color_palette", "Colour palette", CINEMA_PALETTES),
		],
	},
];

const ROWS_BY_ID = new Map(MODEL_ROWS.map((row) => [row.id, row]));

export function modelRow(id: string): ModelRow | null {
	return ROWS_BY_ID.get(id) ?? null;
}
