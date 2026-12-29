/**
 * Who may do what on a plan at /plan/<name>. Every route that reads or changes one asks here.
 *
 * - An open plan: anyone with its link edits it, signed in or not (D1).
 * - A plan its maker keeps to themselves (`pages.data.locked`), and every client's plan (its name is
 *   the client's code): only the maker edits it, and the site's owner the first kind, to take down
 *   what was reported. Anyone with the link reads it, comments, and
 *   approves or rejects its posts and ads.
 * - A client's plan whose link is off exists for nobody but its maker.
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isSiteOwner } from "@/lib/business/client-plan-store";
import type { PromotionPlanRow } from "@/lib/social/promotion-plan";
import { type PlanPage, promotionPage } from "./plan-store";
import type { PlanVisitorSwitches } from "./sections";
import { isClientPlanToken } from "./site-paths";

export interface PlanAccess {
	plan: PromotionPlanRow & { visitors: PlanVisitorSwitches };
	page: PlanPage;
	/** May change anything on it. */
	edit: boolean;
	/** Made by the viewer, who alone may keep it to themselves. */
	mine: boolean;
}

/** Null when there is no such plan for this viewer. */
export async function planAccess(db: SupabaseClient, planId: string, viewer: string | null): Promise<PlanAccess | null> {
	const found = await promotionPage(db, planId);
	if (!found) return null;
	const mine = viewer !== null && found.page.createdBy === viewer;
	if (isClientPlanToken(planId)) {
		if (!mine) {
			const { data, error } = await db.from("client_plans").select("shared").eq("token", planId).maybeSingle<{ shared: boolean }>();
			if (error) throw new Error(error.message);
			if (!data?.shared) return null;
		}
		return { ...found, mine, edit: mine };
	}
	const edit = mine || !found.page.locked || (viewer !== null && (await isSiteOwner(db, viewer)));
	return { ...found, mine, edit };
}

/** What someone who may not edit a plan can still change on a post or ad: their answer to it. */
export const REVIEW_FIELDS: readonly string[] = ["post_status", "ad_status"];

export const NOT_YOURS = "Only whoever made this plan can change it.";
