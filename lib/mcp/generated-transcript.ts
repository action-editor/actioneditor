/**
 * Generated Wan clips are video-only unless MuseTalk/TTS ran.
 * The project transcribe cron would otherwise Whisper them, fail with
 * "Unable to decode audio data", and retry up to five times.
 */

const ANIMATE_TOOLS = new Set(["editor_animate_scene", "editor_animate_image"]);

export function generatedClipHasSpeech(
	tool: string | undefined,
	args: Record<string, unknown>,
	result?: Record<string, unknown> | null,
): boolean {
	if (!tool || !ANIMATE_TOOLS.has(tool)) return true;
	const script = typeof args.script === "string" && args.script.trim().length > 0;
	if (script) return true;
	const cast = args.cast;
	if (Array.isArray(cast) && cast.length > 0) return true;
	if (cast && typeof cast === "object") return true;
	const mode = result && typeof result.mode === "string" ? result.mode : "";
	return mode === "talking_scene";
}

export function skipTranscriptForGeneratedClip(
	tool: string | undefined,
	args: Record<string, unknown>,
	result?: Record<string, unknown> | null,
): boolean {
	if (!tool || !ANIMATE_TOOLS.has(tool)) return false;
	return !generatedClipHasSpeech(tool, args, result);
}

/** Scan backstop for rows already in the library (including legacy meta). */
export function silentGeneratedSourceMeta(meta: unknown): boolean {
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
	const m = meta as Record<string, unknown>;
	if (m.generated !== true) return false;
	if (m.hasAudio === true) return false;
	const tool = typeof m.tool === "string" ? m.tool : "";
	if (tool === "editor_upscale_video") return false;
	if (tool === "" || ANIMATE_TOOLS.has(tool)) return true;
	return false;
}
