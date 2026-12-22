import { entitlementsEnforced, getEntitlements } from "@/lib/plan/entitlements-read";
import type { EditorCapabilities } from "@/lib/plan/upgrade-offers";
import { isUserEntitled, type EntitlementReason } from "@/lib/plan/user-entitlement";
import { listActivePlanMemberships } from "@/lib/plan/entitlements";
import { pickHighestTier } from "@/lib/plan/tiers";
import { canConnectSocialAccounts } from "@/lib/posting/connect-entitlement";
import { getServiceSupabase } from "@/lib/supabase/service";

export interface EditorBilling {
	entitled: boolean;
	entitledVia: EntitlementReason | null;
	currentProductId: string | null;
	canConnectSocial: boolean;
	capabilities: EditorCapabilities;
}

async function loadCapabilities(internalUserId: string): Promise<EditorCapabilities> {
	const enforced = entitlementsEnforced();
	try {
		const e = await getEntitlements(internalUserId);
		return { features: [...e.features], enforced };
	} catch {
		return { features: null, enforced };
	}
}

export async function loadEditorBilling(internalUserId: string): Promise<EditorBilling> {
	const supabase = getServiceSupabase();
	const [entitlement, memberships, canConnectSocial, capabilities] = await Promise.all([
		isUserEntitled(supabase, internalUserId),
		listActivePlanMemberships(supabase, { internalUserId }),
		canConnectSocialAccounts(supabase, internalUserId),
		loadCapabilities(internalUserId),
	]);
	const current = pickHighestTier(memberships.map((m) => m.tier));
	return {
		entitled: entitlement.entitled,
		entitledVia: entitlement.reason,
		currentProductId: current?.productId ?? null,
		canConnectSocial,
		capabilities,
	};
}
