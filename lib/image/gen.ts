/**
 * Character-still helpers: provider routing and child-related prompt rejection.
 */

export const IMAGE_PROVIDERS = ["chrome", "comfy"] as const;
export type ImageProvider = (typeof IMAGE_PROVIDERS)[number];

export const IMAGE_SHAPES = ["portrait", "square", "landscape"] as const;
export type ImageShape = (typeof IMAGE_SHAPES)[number];

export const GENERATE_MAX_COUNT = 16;
export const GENERATE_PANEL_MAX_COUNT = 4;

export type GeneratedStill = {
	mediaId: string | null;
	url: string;
};

const CHILD_RE =
	/\b(child|children|kid|kids|toddler|infant|baby|babies|minor|minors|underage|under-age|loli|lolita|shota|preteen|pre-teen|young\s+boy|young\s+girl|schoolgirl|schoolboy)\b/i;
const BABY_COLOR_RE =
	/\bbaby\s+(blue|pink|yellow|purple|green|orange|brown|grey|gray|white|black)\b/gi;

export function isChildRelatedPrompt(prompt: string): boolean {
	const text = String(prompt ?? "").replace(BABY_COLOR_RE, " ");
	return CHILD_RE.test(text);
}

/**
 * The editor_animate_scene fields a video model reads as a description of the picture: what
 * moves, the character's look, and a plain prompt (T2V). The spoken script is left out: it is
 * what a character says, not what is drawn.
 */
const SCENE_PROMPT_FIELDS = ["motionPrompt", "prompt", "appearance"] as const;

/** True when any described field of an editor_animate_scene call fails the child-prompt check. */
export function isChildRelatedScenePrompt(args: Record<string, unknown> | null | undefined): boolean {
	if (!args) return false;
	return SCENE_PROMPT_FIELDS.some((key) => typeof args[key] === "string" && isChildRelatedPrompt(args[key] as string));
}

export function parseImageProvider(raw: unknown): ImageProvider | "auto" {
	if (raw == null || raw === "") return "auto";
	const s = String(raw).trim().toLowerCase();
	if ((IMAGE_PROVIDERS as readonly string[]).includes(s)) {
		return s as ImageProvider;
	}
	throw new Error(`provider must be chrome or comfy`);
}

export function parseGenerateShape(raw: unknown): ImageShape {
	const s = String(raw ?? "")
		.trim()
		.toLowerCase();
	if (s === "portrait" || s === "landscape" || s === "square") return s;
	return "square";
}

/** Portrait / landscape / square from a compose W×H (equal or missing → square). */
export function shapeFromDimensions(
	width: unknown,
	height: unknown,
): ImageShape {
	const w = typeof width === "number" ? width : Number(width);
	const h = typeof height === "number" ? height : Number(height);
	if (!Number.isFinite(w) || !Number.isFinite(h) || w === h) return "square";
	return w > h ? "landscape" : "portrait";
}

export function assertGeneratePrompt(prompt: string): string {
	const text = String(prompt ?? "").trim();
	if (!text) throw new Error("Add a prompt describing the image.");
	if (isChildRelatedPrompt(text)) {
		throw new Error(
			"Child-related prompts are not allowed for image generation.",
		);
	}
	return text;
}

export function keptStillsFromResult(result: unknown): GeneratedStill[] {
	if (!result || typeof result !== "object") return [];
	const row = result as Record<string, unknown>;
	const out: GeneratedStill[] = [];
	if (Array.isArray(row.kept)) {
		for (const item of row.kept) {
			if (!item || typeof item !== "object") continue;
			const k = item as { url?: unknown; mediaId?: unknown };
			if (typeof k.url !== "string" || !k.url.trim()) continue;
			out.push({
				url: k.url.trim(),
				mediaId: typeof k.mediaId === "string" ? k.mediaId : null,
			});
		}
	}
	if (out.length === 0 && typeof row.url === "string" && row.url.trim()) {
		out.push({
			url: row.url.trim(),
			mediaId: typeof row.mediaId === "string" ? row.mediaId : null,
		});
	}
	return out;
}

export function clampGenerateCount(raw: unknown, fallback = 1): number {
	const n = typeof raw === "number" ? raw : Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(1, Math.min(GENERATE_MAX_COUNT, Math.round(n)));
}

export function imageSizeForShape(shape: ImageShape | undefined): {
	width: number;
	height: number;
} {
	if (shape === "portrait") return { width: 768, height: 1344 };
	if (shape === "landscape") return { width: 1344, height: 768 };
	return { width: 1024, height: 1024 };
}

export function styleIntoPrompt(prompt: string, style?: string): string {
	const s = String(style ?? "").trim();
	if (!s) return prompt;
	return `${prompt}, ${s}`;
}
