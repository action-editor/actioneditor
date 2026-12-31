/**
 * Keys for services that are neither an AI model, a machine nor an account that makes media: Apify.
 * Added in Settings → Keys, any number each with a name (./named.ts), kept on the account
 * (`user_provider_credentials`), in this browser (./device-service-keys.ts) or both, and shareable
 * one by one from the account (./shares.ts). Browser-safe.
 *
 * To add one: its integration with a check, an entry here, its name in KEY_LABELS (./inventory.ts).
 */
import { checkApifyKey } from "@/integrations/apify";
import type { FetchLike, ProviderAccount } from "@/lib/generators/types";

export interface ServiceKey {
	id: string;
	/** Where the person makes a key. */
	keyPage: string;
	/** Where a person without an account signs up. `affiliate`: we may be paid, and the page says so. */
	signupPage: { url: string; affiliate: boolean };
	/** Asks the service whose key it is; throws `ProviderError` when it is refused. */
	check(key: string, fetchImpl?: FetchLike): Promise<ProviderAccount>;
}

export const SERVICE_KEYS: readonly ServiceKey[] = [
	{
		id: "apify",
		keyPage: "https://console.apify.com/settings/integrations",
		signupPage: { url: "https://www.apify.com?fpr=actioneditor", affiliate: true },
		check: checkApifyKey,
	},
];

export function serviceKey(id: string): ServiceKey | null {
	return SERVICE_KEYS.find((s) => s.id === id) ?? null;
}
