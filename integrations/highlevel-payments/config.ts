import { sharedGhlLocationId, sharedGhlUserId } from "@/lib/site/settings";

/**
 * The operator's HighLevel payment settings, as the setup page stores them
 * (lib/settings/store.ts puts them in the environment). Pure: the caller
 * passes the environment.
 *
 * Every install takes payments in its own sub-account with its own token.
 * Nothing here
 * falls back to our HighLevel app or its tokens. The location defaults to
 * the install's own shared HighLevel location (`GHL_SHARED_LOCATION_ID`, else
 * the Admin → Site setting: `sharedGhlLocationId`),
 * so a site that already names it does not set it twice; the token decides
 * which sub-account answers, so a location the token cannot reach fails.
 */

/** The `provider` this method's rows carry, and its integration id. */
export const HIGHLEVEL_PAYMENTS = "highlevel-payments";

export interface HighLevelPaymentsConfig {
	token: string;
	locationId: string;
	liveMode: boolean;
	/** The HighLevel user invoices are made as, when the operator named one. */
	userId: string | null;
}

export function highLevelPaymentsConfig(env: Record<string, string | undefined> = process.env): HighLevelPaymentsConfig | null {
	const token = env.HIGHLEVEL_PAYMENTS_TOKEN?.trim() ?? "";
	const locationId = env.HIGHLEVEL_PAYMENTS_LOCATION_ID?.trim() || sharedGhlLocationId(env) || "";
	if (!token || !locationId) return null;
	return {
		token,
		locationId,
		liveMode: env.HIGHLEVEL_PAYMENTS_LIVE_MODE?.trim().toLowerCase() === "true",
		// On the site's shared location, the user posting acts as (one id, not two settings).
		userId: env.HIGHLEVEL_PAYMENTS_USER_ID?.trim() || (locationId === sharedGhlLocationId(env) ? sharedGhlUserId(env) : null),
	};
}
