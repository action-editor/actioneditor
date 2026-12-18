/** Client-safe helpers for Chatterbox clone voice ids (no DB). */

export function toCloneVoiceId(uuid: string): string {
	return `clone:${uuid}`;
}

export function parseCloneVoiceId(voiceId: string | null | undefined): string | null {
	if (!voiceId || !voiceId.startsWith("clone:")) return null;
	const id = voiceId.slice("clone:".length).trim();
	return id || null;
}

export function isClonedVoiceId(voiceId: string | null | undefined): boolean {
	return parseCloneVoiceId(voiceId) != null;
}

export function resolveTtsEngine(voiceId: string | null | undefined): "kokoro" | "chatterbox" {
	return isClonedVoiceId(voiceId) ? "chatterbox" : "kokoro";
}
