/**
 * A person's own Docker Space linked to their studio Space: the Docker Space (workers/browser-editor-space, CPU) runs Blender for its owner's
 * rooms and bakes, and each of a room's wall photo fixes goes to the studio Space on the owner's
 * Hugging Face sign-in (POST /api/worker/studio-edit), on their ZeroGPU minutes.
 *
 * The pure rules, for the route and for tests.
 */

/** The most a wall prompt may say (the box's prompts are a few hundred characters). */
const MAX_PROMPT = 2000;
/** As in the tab (services/hf-studio-room.ts): Qwen Image Edit 2511, the first picture's shape, a 3-minute budget. */
export const WALL_EDIT_DEFAULTS = { model: "qwen", size: "same", budget: 3 } as const;

/**
 * The settings of one wall fix as the studio's `edit` takes them, from what the box sent: its prompt
 * and up to three https picture links (the room's photos, which the studio downloads itself). Anything
 * else the box sent is dropped, so it cannot spend more minutes or save elsewhere. Null when unusable.
 */
export function studioEditParams(raw: unknown): { prompt: string; images: string[]; model: "qwen"; size: "same"; budget: 3 } | null {
	const p = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
	const prompt = typeof p?.prompt === "string" ? p.prompt.trim() : "";
	if (!prompt || prompt.length > MAX_PROMPT) return null;
	const images = Array.isArray(p?.images) ? p.images : [];
	if (images.length < 1 || images.length > 3) return null;
	const links: string[] = [];
	for (const url of images) {
		if (typeof url !== "string") return null;
		try {
			if (new URL(url).protocol !== "https:") return null;
		} catch {
			return null;
		}
		links.push(url);
	}
	return { prompt, images: links, ...WALL_EDIT_DEFAULTS };
}
