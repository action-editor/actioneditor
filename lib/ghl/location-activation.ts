import { buildLocationInstallUrl } from "@/lib/ghl/install";
import { getServiceSupabase } from "@/lib/supabase/service";

export const PLACEHOLDER_TOKENS: ReadonlySet<string> = new Set(["pending", "pending-link"]);

export type GhlLocationActivation = {
	needed: boolean;
	installUrl: string | null;
};

export function isPlaceholderGhlToken(token: string | null | undefined): boolean {
	return !token || PLACEHOLDER_TOKENS.has(token);
}

/**
 * True when this location has no real (non-placeholder) API token — Custom
 * Page is up, but media browse and planner posts will 404 until reauthorize.
 * A location switched off by an uninstall has none either: its row keeps the old token.
 */
export async function getGhlLocationActivation(
	locationId: string,
): Promise<GhlLocationActivation | null> {
	const id = locationId.trim();
	if (!id) return null;
	const supabase = getServiceSupabase();
	const { data: locRows } = await supabase
		.from("ghl_locations")
		.select("access_token")
		.eq("location_id", id)
		.eq("is_active", true);
	const realRow = locRows?.find(
		(r) => r.access_token && !PLACEHOLDER_TOKENS.has(r.access_token),
	);
	if (realRow) return { needed: false, installUrl: null };
	return { needed: true, installUrl: buildLocationInstallUrl(id) };
}
