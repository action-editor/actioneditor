/**
 * The credit counts the editor shows (GET /api/entitlements/trial and the Director's entitlements):
 * {@link getTrialMeter}, less what no credit can be spent on here. Server only: it reads the
 * worker fallback (lib/mcp/fallback-policy.ts), which a browser bundle cannot hold.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isContainerFallbackEnabled } from "@/lib/mcp/fallback-policy";
import { getTrialMeter, type TrialMeter } from "@/lib/plan/trial-credits";
import { siteSettings } from "@/lib/site/settings";

export async function getEditorTrialMeter(userId: string, supabase?: SupabaseClient): Promise<TrialMeter> {
	const meter = await (supabase ? getTrialMeter(userId, supabase) : getTrialMeter(userId));
	// A site that runs nothing on its own machines (the "This site runs work on its own machines"
	// switch off) has nothing a credit can be spent on: no count is shown, whatever the account holds.
	if (!siteSettings().backend) {
		for (const bucket of Object.keys(meter) as (keyof TrialMeter)[]) {
			if (meter[bucket]) meter[bucket] = { limit: 0, remaining: 0, resetsAt: null, free: false };
		}
	}
	// With no cloud worker for the vision index, the person's own tab runs it and nothing is spent: no count to show.
	return isContainerFallbackEnabled() ? meter : { ...meter, vision_index: null };
}
