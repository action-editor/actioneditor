/**
 * The model a key starts on when nobody has picked one: what a new workflow key writes with, and
 * what a kind of work gets when it is first pointed at a key. Every model the provider lists can
 * still be picked; this only decides the first choice.
 *
 * Claude starts on its newest Opus, not on the first model listed (Anthropic lists newest first,
 * and its newest is often the dearest). Other providers start on the first model they list.
 *
 * Pure and browser-safe: the settings pages and the server use the same rule.
 */

import type { OwnKeyModel } from "./uses";

/** Each provider's preferred family, as the start of a model id; the newest listed one wins. */
const PREFERRED_PREFIX: Partial<Record<string, string>> = {
	anthropic: "claude-opus-",
};

/** Claude's default when a list cannot be read. */
export const CLAUDE_DEFAULT_MODEL = "claude-opus-5-5";

/** The model to start on from a provider's list (newest first); undefined when the list is empty. */
export function defaultModelOf(provider: string, models: readonly Pick<OwnKeyModel, "id">[]): string | undefined {
	const prefix = PREFERRED_PREFIX[provider];
	const preferred = prefix ? models.find((m) => m.id.startsWith(prefix)) : undefined;
	return preferred?.id ?? models[0]?.id;
}
