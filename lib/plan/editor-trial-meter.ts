/**
 * The credit counts the editor shows (GET /api/entitlements/trial and the Director's entitlements):
 * {@link getTrialMeter}, less what no credit can be spent on here. Server only: it reads the
 * worker fallback (lib/mcp/fallback-policy.ts), which a browser bundle cannot hold.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isContainerFallbackEnabled } from "@/lib/mcp/fallback-policy";
import { getTrialMeter, type TrialMeter } from "@/lib/plan/trial-credits";

export async function getEditorTrialMeter(userId: string, supabase?: SupabaseClient): Promise<TrialMeter> {
	const meter = await (supabase ? getTrialMeter(userId, supabase) : getTrialMeter(userId));
	// With no cloud worker for the vision index, the person's own tab runs it and nothing is spent: no count to show.
	return isContainerFallbackEnabled() ? meter : { ...meter, vision_index: null };
}
