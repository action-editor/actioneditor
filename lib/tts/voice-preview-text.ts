/**
 * voice-preview-text.ts — The short sample line each Kokoro voice speaks in a
 * preview: "This is a test of {Name} voice in the Action Editor", localized to
 * the voice's language (the product name "Action Editor" stays in English).
 *
 * Used as the default sample for ai_preview_voice and by the one-time preview
 * generation that populates lib/tts/voice-previews.ts.
 */

import { KOKORO_VOICES } from "@/packages/actioneditor-editor/editor/inspector/tts-constants";

const NAME_BY_ID = new Map(KOKORO_VOICES.map((v) => [v.id, v.name]));
const LANG_BY_ID = new Map(KOKORO_VOICES.map((v) => [v.id, v.language]));

/** Custom-clone intro line used for saved previews and the Voices library. */
export function clonedVoiceIntroText(name: string): string {
	const trimmed = name.trim() || "this";
	return `This is a test of ${trimmed} voice in the Action Editor.`;
}

/** Localized "This is a test of {name} voice in the Action Editor" for a Kokoro language code. */
export function voicePreviewFrame(language: string, name: string): string {
	switch (language) {
		case "ja":
			return `これはAction Editorの${name}の音声テストです。`;
		case "zh":
			return `这是 Action Editor 中${name}声音的测试。`;
		case "es":
			return `Esta es una prueba de la voz de ${name} en Action Editor.`;
		case "fr":
			return `Ceci est un test de la voix de ${name} dans Action Editor.`;
		case "hi":
			return `यह Action Editor में ${name} आवाज़ का परीक्षण है।`;
		case "it":
			return `Questo è un test della voce di ${name} in Action Editor.`;
		case "pt":
			return `Este é um teste da voz de ${name} no Action Editor.`;
		default:
			// en-US, en-GB, and any unknown code → English.
			return `This is a test of ${name} voice in the Action Editor.`;
	}
}

/** The default localized preview line for a specific Kokoro voice id. */
export function voicePreviewText(voiceId: string): string {
	const name = NAME_BY_ID.get(voiceId) ?? voiceId;
	const language = LANG_BY_ID.get(voiceId) ?? "en-US";
	return voicePreviewFrame(language, name);
}
