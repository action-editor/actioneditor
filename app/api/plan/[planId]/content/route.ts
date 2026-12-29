import type { AppRequest } from "@/src/web/http";
import { detectMediaKind, isValidMediaKind } from "@/lib/social/promotion-plan";
import { promotionVisitorRules } from "@/lib/pages/entries";
import { addContent, platformExists } from "@/lib/pages/plan-store";
import { openPlan } from "@/lib/pages/plan-access";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


interface RouteContext {
	params: Promise<{ planId: string }>;
}

/**
 * POST /api/plan/:planId/content
 *
 * Whoever may change the plan appends a new content piece to one of its
 * platforms. Defaults mirror the React form (Organic Post
 * on, Paid Ad off, dynamic budget). Optional creation-time payload:
 *
 *   { title?, body?, media_url?, media_kind?, cta_label?, cta_url? }
 *
 * If `media_url` is provided without an explicit `media_kind` we
 * auto-detect (YouTube/Vimeo → embed, .mp4/.webm/.mov → video,
 * everything else → image).
 */
export async function POST(request: AppRequest, { params }: RouteContext) {
	const open = await openPlan(request, (await params).planId, "edit");
	if (open instanceof Response) return open;

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	if (typeof body.platform_id !== "string" || !UUID_RE.test(body.platform_id)) {
		return Response.json({ error: "platform_id is required" }, { status: 400 });
	}

	const { db: supabase, plan, page: { id: pageId } } = open;
	// The site's owner may switch these off for promotion plans (/admin → Pages → Page kinds).
	if (!(await promotionVisitorRules(plan.visitors)).contentRows) return Response.json({ error: "Posts and ads can't be added to this plan." }, { status: 403 });
	// The platform belongs to this plan (avoids cross-plan inserts).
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

	try {
		const row = await addContent(
			supabase,
			open.id,
			pageId,
			body.platform_id,
			{ is_post: isPost, is_ad: isAd, targeting: {}, title, body: text, media_kind: mediaKind, media_url: mediaUrl, cta_label: ctaLabel, cta_url: ctaUrl },
			open.viewer,
		);
		return Response.json(row, { status: 201 });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Insert failed" }, { status: 500 });
	}
}
