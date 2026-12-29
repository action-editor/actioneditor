import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { detectMediaKind, isValidMediaKind, parsePlanId } from "@/lib/social/promotion-plan";
import { promotionVisitorRules } from "@/lib/pages/entries";
import { addContent, platformExists } from "@/lib/pages/plan-store";
import { NOT_YOURS, planAccess } from "@/lib/pages/plan-access";
import { getServiceSupabase } from "@/lib/supabase/service";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


interface RouteContext {
	params: Promise<{ planId: string }>;
}

/**
 * POST /api/plan/:planId/content
 *
 * Public. Anyone with the URL can append a new content piece to a
 * platform on the plan. Defaults mirror the React form (Organic Post
 * on, Paid Ad off, dynamic budget). Optional creation-time payload:
 *
 *   { title?, body?, media_url?, media_kind?, cta_label?, cta_url? }
 *
 * If `media_url` is provided without an explicit `media_kind` we
 * auto-detect (YouTube/Vimeo → embed, .mp4/.webm/.mov → video,
 * everything else → image).
 */
export async function POST(request: AppRequest, { params }: RouteContext) {
	const parsed = parsePlanId((await params).planId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
	// The site's owner may switch these off for promotion plans (/admin → Pages → Page kinds).

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	if (typeof body.platform_id !== "string" || !UUID_RE.test(body.platform_id)) {
		return Response.json({ error: "platform_id is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Confirm the platform belongs to this plan (avoids cross-plan inserts).
	const access = await planAccess(supabase, parsed.id, readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value) ?? null);
	if (!access) return Response.json({ error: "Plan not found" }, { status: 404 });
	if (!access.edit) return Response.json({ error: NOT_YOURS }, { status: 403 });
	const { plan, page: { id: pageId } } = access;
	if (!(await promotionVisitorRules(plan.visitors)).contentRows) return Response.json({ error: "Posts and ads can't be added to this plan." }, { status: 403 });
	if (!(await platformExists(supabase, pageId, body.platform_id))) return Response.json({ error: "Platform not found" }, { status: 404 });

	const isPost = body.is_post === undefined ? true : Boolean(body.is_post);
	const isAd = body.is_ad === undefined ? false : Boolean(body.is_ad);

	const title = typeof body.title === "string" ? body.title.slice(0, 280) : "";
	const text = typeof body.body === "string" ? body.body.slice(0, 4000) : "";
	const mediaUrl = typeof body.media_url === "string" ? body.media_url.slice(0, 2048) : "";
	let mediaKind = "none" as ReturnType<typeof detectMediaKind>;
	if (body.media_kind !== undefined) {
		if (!isValidMediaKind(body.media_kind)) {
			return Response.json({ error: "Invalid media_kind" }, { status: 400 });
		}
		mediaKind = body.media_kind;
	} else if (mediaUrl) {
		mediaKind = detectMediaKind(mediaUrl);
	}
	const ctaLabel = typeof body.cta_label === "string" ? body.cta_label.slice(0, 64) : "";
	const ctaUrl = typeof body.cta_url === "string" ? body.cta_url.slice(0, 2048) : "";

	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);

	try {
		const row = await addContent(
			supabase,
			parsed.id,
			pageId,
			body.platform_id,
			{ is_post: isPost, is_ad: isAd, targeting: {}, title, body: text, media_kind: mediaKind, media_url: mediaUrl, cta_label: ctaLabel, cta_url: ctaUrl },
			userId ?? null,
		);
		return Response.json(row, { status: 201 });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Insert failed" }, { status: 500 });
	}
}
