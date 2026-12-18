/**
 * The AI Director's model on a machine with a big graphics card: Qwen 3.5 9B
 * in place of the 4B. Pure, so the page (desktop-llama-backend.ts) and the
 * machine's own side (desktop/src/native/helpers.ts, which the desktop app and
 * the AWS editor share) decide the same way.
 *
 * The 9B (Apache-2.0, Q4_K_M, 5.7 GB, about 7 GB of graphics memory) is not in
 * the catalogue, so no picker offers it and the website never loads it. The
 * AWS editor image carries its file (workers/aws/editor/fetch-models.ts); elsewhere it
 * is not there and the 4B starts as before.
 */
import type { HardwareFacts } from "../../desktop/hardware-tier";

/** The Director's own model, catalogue id qwen3.5-4b (lib/ai-director/model-choice.ts). */
export const DIRECTOR_4B_URL = "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf";
export const DIRECTOR_9B_URL = "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/main/Qwen3.5-9B-Q4_K_M.gguf";
/** A graphics card with this much memory runs the 9B in place of the 4B. */
export const DIRECTOR_9B_MIN_VRAM_GB = 10;

/** The model address to start for one the page asked for: the 9B for the Director's 4B on a 10 GB+ card. */
export function directorModelUrl(requested: string, facts: HardwareFacts | null | undefined): string {
	if (requested !== DIRECTOR_4B_URL || !facts) return requested;
	return facts.gpu === "discrete" && (facts.vramGb ?? 0) >= DIRECTOR_9B_MIN_VRAM_GB ? DIRECTOR_9B_URL : requested;
}
