/**
 * Whether clip ideas may use a source's transcript yet. Its own module, with
 * no imports: the clip ideas panel (lib/vision/clip-fallback.ts) runs it in the
 * browser, and lib/mcp/tools/transcripts.ts, which re-exports it, reaches
 * server-only code.
 */

/** Clip ideas can use saved words before the last chunk. `wait` means the first chunk is not in yet. */
export function ideasTranscriptGate(
	status: string | undefined,
	wordCount: number,
): "use" | "wait" | "missing" {
	if (wordCount > 0 && (status === "done" || status === "processing")) return "use";
	if (status === "processing") return "wait";
	return "missing";
}
