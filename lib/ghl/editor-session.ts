import { cookies } from "@/src/web/request";
import {
	ghlLocationAccessDecision,
} from "@/lib/ghl/ext-helpers";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { internalUserHasEditorAccess } from "@/lib/plan/entitlements";
import { getServiceSupabase } from "@/lib/supabase/service";

export {
	ghlContextQs,
	ghlLocationAccessDecision,
} from "@/lib/ghl/ext-helpers";

export type GhlEditorSessionReason =
	| "no_cookie"
	| "no_access"
	| "forbidden_location";

export type GhlEditorSessionResult =
	| { ok: true; internalUserId: string }
	| { ok: false; reason: GhlEditorSessionReason };

export async function connectionIdsForGhlContext(ctx: {
	locationId?: string | null;
	companyId?: string | null;
}): Promise<Set<string>> {
	const locationId = ctx.locationId?.trim() || "";
	const companyId = ctx.companyId?.trim() || "";
	const supabase = getServiceSupabase();
	const connectionIds = new Set<string>();
	if (companyId) {
		const { data } = await supabase
			.from("ghl_connections")
			.select("id")
			.eq("company_id", companyId);
		for (const c of data ?? []) connectionIds.add(c.id);
	}
	if (locationId) {
		const { data } = await supabase
			.from("ghl_locations")
			.select("connection_id")
			.eq("location_id", locationId);
		for (const l of data ?? []) {
			if (l.connection_id) connectionIds.add(l.connection_id);
		}
		const { data: bySynthetic } = await supabase
			.from("ghl_connections")
			.select("id")
			.eq("company_id", `loc:${locationId}`);
		for (const c of bySynthetic ?? []) connectionIds.add(c.id);
	}
	return connectionIds;
}

/**
 * Cookie + trial/paid gate for GHL Custom Pages that need the full product
 * (editor, planner, Pulse). Settings stays ungated so users can sign in there.
 *
 * Location/company is only enforced when we already have connection rows for
 * that context — a brand-new Custom Page install should still reach the editor
 * after signing in.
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
		const connectionIds = await connectionIdsForGhlContext({
			locationId,
			companyId,
		});
		if (connectionIds.size > 0) {
			const supabase = getServiceSupabase();
			const { data: access } = await supabase
				.from("ghl_connection_users")
				.select("id")
				.in("connection_id", Array.from(connectionIds))
				.eq("user_id", internalUserId)
				.limit(1);
			const decision = ghlLocationAccessDecision({
				hasContextIds: true,
				connectionCount: connectionIds.size,
				userHasAccess: !!(access && access.length > 0),
			});
			if (decision === "forbidden_location") {
				return { ok: false, reason: "forbidden_location" };
			}
		}
	}

	if (!(await internalUserHasEditorAccess(internalUserId))) {
		return { ok: false, reason: "no_access" };
	}
	return { ok: true, internalUserId };
}
