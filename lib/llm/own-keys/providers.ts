/**
 * The providers a person can add their own key for. Each is an integration
 * (`integrations/<id>/`, reached through its `index.ts`) that implements `OwnKeyProvider`.
 * Adding one: see README.md in this folder.
 *
 * Used on the server (a key kept on the account) and in the tab (a key kept on the device).
 */

import { anthropicProvider } from "@/integrations/anthropic";
import { geminiProvider } from "@/integrations/gemini";
import { openaiProvider } from "@/integrations/openai";
import type { OwnKeyProvider } from "./provider";
import type { OwnKeyProviderId } from "./uses";

export const OWN_KEY_PROVIDERS: readonly OwnKeyProvider[] = [anthropicProvider, openaiProvider, geminiProvider];

export function ownKeyProvider(id: OwnKeyProviderId): OwnKeyProvider {
	const provider = OWN_KEY_PROVIDERS.find((p) => p.id === id);
	if (!provider) throw new Error(`No provider "${id}"`);
	return provider;
}

/**
 * The provider as a tab calls it with a key kept on this device: the browser's own request
 * where the provider has one, otherwise the same requests the server makes.
 */
export function ownKeyProviderInBrowser(id: OwnKeyProviderId): OwnKeyProvider {
	const provider = ownKeyProvider(id);
	return provider.inBrowser ?? provider;
}
