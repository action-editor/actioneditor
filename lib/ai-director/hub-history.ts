/**
 * The Director hub's canned bubbles (tourHub.hub) are shown in the user's
 * language but go to the model in English, like every other prompt text.
 */

import { createTranslator } from "use-intl";
import enTourHub from "../i18n/messages/en/tourHub.json";

type HubValues = Record<string, string | number>;

const tEnglishHub = createTranslator({
	locale: "en",
	messages: { tourHub: enTourHub },
	namespace: "tourHub.hub",
}) as unknown as (key: string, values?: HubValues) => string;

/** A tourHub.hub message in English, the text the model sees for a canned bubble. */
export function hubEnglish(key: string, values?: HubValues): string {
	return tEnglishHub(key, values);
}

export interface DirectorHistoryBubble {
	role: "user" | "assistant";
	/** What the chat shows, in the user's language. */
	text: string;
	/** English for the model when `text` is a translated canned bubble. */
	modelText?: string;
	pending?: boolean;
}

/** The last turns sent to the model as history: canned bubbles in English. */
export function directorHistory(
	messages: DirectorHistoryBubble[],
	limit = 4,
): Array<{ role: "user" | "assistant"; text: string }> {
	return messages
		.filter((m) => !m.pending)
		.slice(-limit)
		.map((m) => ({ role: m.role, text: m.modelText ?? m.text }));
}
