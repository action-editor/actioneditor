import { cookies } from "@/src/web/request";
import { mayUseSubaccount } from "@/lib/ghl/location-access";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { internalUserHasEditorAccess } from "@/lib/plan/entitlements";
import { getServiceSupabase } from "@/lib/supabase/service";

export { ghlContextQs } from "@/lib/ghl/ext-helpers";

export type GhlEditorSessionReason =
	| "no_cookie"
	| "no_access"
	| "forbidden_location";

export type GhlEditorSessionResult =
	| { ok: true; internalUserId: string }
	| { ok: false; reason: GhlEditorSessionReason };

/**
 * Cookie + trial/paid gate for GHL Custom Pages that need the full product
 * (editor, planner, Pulse). Settings stays ungated so users can sign in there.
 *
 * Location/company is only enforced (lib/ghl/location-access.ts) when we
 * already have connection rows for that context — a brand-new Custom Page
 * install should still reach the editor after signing in.
 */
export async function requireGhlEditorSession(ctx: {
	locationId?: string | null;
	companyId?: string | null;
} = {}): Promise<GhlEditorSessionResult> {
	const jar = await cookies();
	const internalUserId = readSessionCookie(jar.get(SESSION_COOKIE)?.value);
	if (!internalUserId) return { ok: false, reason: "no_cookie" };

	const locationId = ctx.locationId?.trim() || "";
	const companyId = ctx.companyId?.trim() || "";
	if (locationId || companyId) {
		const may = await mayUseSubaccount(getServiceSupabase(), internalUserId, companyId || null, locationId || null);
		if (may === false) return { ok: false, reason: "forbidden_location" };
	}

	if (!(await internalUserHasEditorAccess(internalUserId))) {
		return { ok: false, reason: "no_access" };
	}
	return { ok: true, internalUserId };
}
