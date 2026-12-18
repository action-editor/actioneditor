import type { AppRequest } from "@/src/web/http";
import { NO_STORE } from "@/lib/access/http";
import { AffiliateInputError, adminAffiliates, markPaid } from "@/lib/affiliates/store";
import { saveSiteSettings, SiteSettingError, siteSettings } from "@/lib/site/settings";
import { siteOwnerForRequest } from "@/lib/site/owner";

/**
 * /admin → Affiliates.
 *
 * GET → { affiliates, settings: { percent, holdDays, actionEditorReferralCode } }
 * POST { action, … }:
 *   settings { percent?, holdDays?, actionEditorReferralCode? } → { settings }
 *   markPaid { userId, note? } → { count, amount }: everything payable to them now
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	try {
		return Response.json({ ...(await adminAffiliates()), settings: settingsOut() }, { headers: NO_STORE });
	} catch (e) {
		return errorResponse(e);
	}
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body.action !== "string") return Response.json({ error: "Send an action." }, { status: 400, headers: NO_STORE });
	try {
		switch (body.action) {
			case "settings": {
				const changes: Record<string, unknown> = {};
				if (body.percent !== undefined) changes.affiliatePercent = body.percent;
				if (body.holdDays !== undefined) changes.affiliateHoldDays = body.holdDays;
				if (body.actionEditorReferralCode !== undefined) changes.actionEditorReferralCode = body.actionEditorReferralCode;
				await saveSiteSettings(changes, { userId: owner.userId });
				return Response.json({ settings: settingsOut() }, { headers: NO_STORE });
			}
			case "markPaid":
				return Response.json(await markPaid(body.userId, body.note), { headers: NO_STORE });
			default:
				return Response.json({ error: "Unknown action." }, { status: 400, headers: NO_STORE });
		}
	} catch (e) {
		if (e instanceof SiteSettingError) return Response.json({ error: e.message }, { status: e.status, headers: NO_STORE });
		return errorResponse(e);
	}
}

function settingsOut() {
	const s = siteSettings();
	return { percent: s.affiliatePercent, holdDays: s.affiliateHoldDays, actionEditorReferralCode: s.actionEditorReferralCode };
}

function errorResponse(e: unknown): Response {
	if (e instanceof AffiliateInputError) return Response.json({ error: e.message }, { status: 400, headers: NO_STORE });
	console.error("[affiliates/admin]", e);
	return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500, headers: NO_STORE });
}
