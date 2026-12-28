/**
 * Which of a person's keys may be shared with other people (lib/keys/shares.ts). Pure, browser-safe.
 *
 * AI keys, the Hugging Face sign-in (its GPU minutes), an account that makes media with a key
 * (a manifest with a `provider`: HeyGen, Higgsfield) and a service's key (Apify). A key that rents machines (RunPod, Modal,
 * AWS, Clore, SaladCloud) is not: a machine keeps costing its owner after the share ends.
 */
import { getIntegration } from "@/integrations/index";
import { isOwnKeyProviderId } from "@/lib/llm/own-keys/uses";
import { serviceKey } from "./service-keys";

/** An account that makes media, kept in `user_provider_credentials` under its single connection. */
export function isGeneratorKeyProvider(provider: string): boolean {
	return Boolean(getIntegration(provider)?.provider);
}

export function isShareableKey(provider: string): boolean {
	return isOwnKeyProviderId(provider) || provider === "huggingface" || isGeneratorKeyProvider(provider) || serviceKey(provider) !== null;
}
