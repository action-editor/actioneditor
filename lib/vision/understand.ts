/**
 * Qwen3-VL 8B vision understand: mode prompts + JSON parse. No minor rule:
 * the small tab model set the grammar-forced boolean on every still of an adult
 * and no second question held up, so the field was dropped everywhere (2026-11-01).
 * Keep the system-prompt strings in sync with workers/ai-image-video/src/vision-job.mjs
 * (wiring test asserts they match).
 */

export const VISION_MODES = [
	"describe",
	"objects",
	"ocr",
	"ask",
	"compare",
] as const;
export type VisionMode = (typeof VISION_MODES)[number];

/** Older stored results carry this; nothing writes it since the minor rule was dropped (2026-11-01). */
export const VISION_MINOR_PHRASE = "possible minor — do not describe";
/** Avatar look jobs set this: the ask then uses VISION_LOOK_SYSTEM (only the fields the question asks for). */
export const OMIT_MINOR_ARG = "__omitMinor";

/** Clothing and pose only: the fields the question asks for. */
export const VISION_LOOK_SYSTEM = `You are a visual understanding model. Look only at the still frames labeled Picture 1…N. Reply with a single JSON object, no markdown, containing only the fields the question asks for.`;
export const VISION_MAX_IMAGES = 4;
export const VISION_MAX_TOKENS = 768;
export const VISION_TEMPERATURE = 0;
/**
 * Room for the longest describe answer VISION_SCHEMA_BY_MODE.describe allows
 * (workers/ai-image-video/src/vision-job.mjs DESCRIBE_MAX_TOKENS, same limits).
 */
export const VISION_DESCRIBE_MAX_TOKENS = 1600;
/** A describe retry is a second chance, not a repeat: at temperature 0 the same request gives the same answer. */
export const VISION_DESCRIBE_RETRY_TEMPERATURE = 0.4;
export const VISION_NON_JSON_ERROR = "vision model returned non-JSON";

export const VISION_SYSTEM_BY_MODE: Record<VisionMode, string> = {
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

/**
 * JSON Schemas matching the shapes VISION_SYSTEM_BY_MODE asks for. The box's
 * Qwen3-VL follows the prompt on its own; the tab hands llama.cpp the schema
 * as well, and constrained decoding keeps the reply a JSON object.
 */
function objectSchema(
	properties: Record<string, unknown>,
): Record<string, unknown> {
	return {
		type: "object",
		properties,
		required: Object.keys(properties),
		additionalProperties: false,
	};
}
const STR = { type: "string" } as const;
const STR_LIST = { type: "array", items: STR } as const;
/**
 * The objects lists are capped: on a picture of a market stall every model
 * tried (Qwen3-VL 2B and 4B, Qwen2.5-VL 3B) repeated one fruit until the
 * token limit and the answer was cut off mid-list, which is not JSON.
 */
export const OBJECTS_LIST_MAX = 12;
const OBJECT_LIST = { type: "array", items: { type: "string", maxLength: 60 }, maxItems: OBJECTS_LIST_MAX } as const;
/**
 * Describe's fields have length limits (the box's DESCRIBE_SCHEMA has the
 * same ones), so the grammar closes the object when the model would copy a
 * screen-shared table into onScreenText forever: unbounded, a reply hit the
 * token cap mid-string and the frame was lost on every run (4 of 86 stills
 * of a Jordan Hale clip in the tab model, 2026-11-06).
 */
const DESCRIBE_LINE = { type: "string", maxLength: 200 } as const;
const DESCRIBE_LONG = { type: "string", maxLength: 400 } as const;
const DESCRIBE_NAMES = { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 6 } as const;
export const VISION_SCHEMA_BY_MODE: Record<VisionMode, Record<string, unknown>> = {
	describe: objectSchema({
		caption: DESCRIBE_LONG,
		setting: DESCRIBE_LINE,
		action: DESCRIBE_LINE,
		mood: DESCRIBE_LINE,
		camera: DESCRIBE_LINE,
		people: DESCRIBE_NAMES,
		logos: DESCRIBE_NAMES,
		products: DESCRIBE_NAMES,
		onScreenText: DESCRIBE_LONG,
	}),
	objects: objectSchema({ people: OBJECT_LIST, products: OBJECT_LIST, logos: OBJECT_LIST, furniture: OBJECT_LIST, other: OBJECT_LIST }),
	ocr: objectSchema({ text: STR }),
	ask: objectSchema({ answer: STR, evidence: STR }),
	compare: objectSchema({ samePerson: { type: "boolean" }, sameProduct: { type: "boolean" }, differences: STR_LIST }),
};

export type VisionStructured =
	| {
			caption: string;
			setting: string;
			action: string;
			mood: string;
			camera: string;
			/** Named public figures, brands and products seen, and the on-screen text (2026-11-04). */
			people: string[];
			logos: string[];
			products: string[];
			onScreenText: string;
	  }
	| {
			people: string[];
			products: string[];
			logos: string[];
			furniture: string[];
			other: string[];
	  }
	| { text: string }
	| { answer: string; evidence: string }
	| {
			samePerson: boolean;
			sameProduct: boolean;
			differences: string[];
	  };

function sliceJson(text: string): string {
	const raw = String(text ?? "").trim();
	const start = raw.indexOf("{");
	const end = raw.lastIndexOf("}");
	return start >= 0 && end > start ? raw.slice(start, end + 1) : raw;
}

function asString(v: unknown, max = 2000): string {
	if (typeof v !== "string") return "";
	return v.trim().slice(0, max);
}

function asStringList(v: unknown, maxItems = 40): string[] {
	if (!Array.isArray(v)) return [];
	return v
		.filter((x): x is string => typeof x === "string" && x.trim() !== "")
		.map((x) => x.trim().slice(0, 200))
		.slice(0, maxItems);
}

export function parseVisionMode(raw: unknown): VisionMode {
	const s = String(raw ?? "")
		.trim()
		.toLowerCase();
	if ((VISION_MODES as readonly string[]).includes(s)) return s as VisionMode;
	return "describe";
}

export function visionUserPrompt(opts: {
	mode: VisionMode;
	question?: string;
	labels: string[];
}): string {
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

export function parseVisionStructured(
	mode: VisionMode,
	text: string,
):
	| { ok: true; structured: VisionStructured }
	| { ok: false; error: typeof VISION_NON_JSON_ERROR } {
	let obj: Record<string, unknown> = {};
	try {
		obj = JSON.parse(sliceJson(text)) as Record<string, unknown>;
	} catch {
		return { ok: false, error: VISION_NON_JSON_ERROR };
	}
	if (!obj || typeof obj !== "object") {
		return { ok: false, error: VISION_NON_JSON_ERROR };
	}
	let structured: VisionStructured;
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
