import { beehiivMarketingProvider } from "@/integrations/beehiiv";
import { highLevelMarketingProvider } from "@/integrations/highlevel";
import { isIntegrationEnabled } from "@/integrations";
import type { MarketingProvider } from "./types";

/**
 * Every marketing provider the app has. Adding one (Constant Contact, Mailchimp,
 * …) is a folder under integrations/ with a provider and a line here.
 */
export const ALL_MARKETING_PROVIDERS: readonly MarketingProvider[] = [beehiivMarketingProvider, highLevelMarketingProvider];

/**
 * Pure: which providers are on. A provider is on when its integration's env is
 * set (its manifest's `enabledWhen`) and its own settings are present; when
 * `MARKETING_PROVIDERS` is set (a comma list of ids, or `none`), only those.
 */
export function activeMarketingProviders(
	env: Record<string, string | undefined> = process.env,
	all: readonly MarketingProvider[] = ALL_MARKETING_PROVIDERS,
): MarketingProvider[] {
	const listed = env.MARKETING_PROVIDERS?.trim();
	const allowed = listed
		? new Set(
				listed
					.split(",")
					.map((s) => s.trim().toLowerCase())
					.filter(Boolean),
			)
		: null;
	return all.filter(
		(p) => (!allowed || allowed.has(p.id)) && isIntegrationEnabled(p.id, env) && p.configured(env),
	);
}
