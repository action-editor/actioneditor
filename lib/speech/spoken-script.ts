import { translationPair } from "./script-lang";
import { translateText } from "../translate/text";

/**
 * The words Kokoro should speak.
 *
 * A saved translation wins. Otherwise, when the script language and the voice
 * language differ, ask for a translation (`lib/translate/text.ts`: this tab for
 * a guest, the server with this tab as the fallback for an account). A clone,
 * or a matching language, speaks the script as written.
 */
export async function resolveSpoken(
	script: string,
	voiceId: string | null | undefined,
	translation?: string | null,
): Promise<string> {
	const original = script.trim();
	const given = (translation || "").trim();
	const pair = translationPair(original, voiceId);
	if (!pair) return original;
	if (given) return given;
	try {
		const out = await translateText({ text: original, source: pair.source, target: pair.target });
		if (out.text) return out.text;
	} catch {
		// The box stays editable. Speech falls back to the original line.
	}
	return original;
}
