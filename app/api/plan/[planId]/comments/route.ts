import type { AppRequest } from "@/src/web/http";
import type { CommentKind } from "@/lib/social/promotion-plan";
import { promotionVisitorRules } from "@/lib/pages/entries";
import { addComment, contentExists } from "@/lib/pages/plan-store";
import { commentAuthor, openPlan } from "@/lib/pages/plan-access";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RouteContext {
	params: Promise<{ planId: string }>;
}

/**
 * POST /api/plan/:planId/comments
 *
 * Public. Adds a comment either to the plan as a whole or to a specific
 * content piece (post or ad thread). Body:
 *   {
 *     body: string (1..2000 chars),
 *     content_id?: uuid (required when kind != "plan"),
 *     kind?: "plan" | "post" | "ad" (default "plan"),
 *     author_name?: string (defaults to the signed-in user's own name, or "Guest")
 *   }
 *
 * If the caller is signed in, we record their user id for
 * attribution but the operation itself does not require auth.
 */
export async function POST(request: AppRequest, { params }: RouteContext) {
	const open = await openPlan(request, (await params).planId);
	if (open instanceof Response) return open;

	let body: {
		body?: unknown;
		content_id?: unknown;
		kind?: unknown;
		author_name?: unknown;
	};
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const text =
		typeof body.body === "string" ? body.body.trim() : "";
	if (!text) return Response.json({ error: "body is required" }, { status: 400 });
	if (text.length > 2000) {
		return Response.json({ error: "body must be at most 2000 characters" }, { status: 400 });
	}

	let contentId: string | null = null;
	let kind: CommentKind = "plan";
	if (body.kind === "post" || body.kind === "ad") {
		kind = body.kind;
		if (typeof body.content_id !== "string" || !UUID_RE.test(body.content_id)) {
			return Response.json(
				{ error: "content_id is required for post/ad comments" },
				{ status: 400 },
			);
		}
		contentId = body.content_id;
	} else if (body.content_id !== undefined && body.content_id !== null) {
		return Response.json(
			{ error: "content_id requires kind 'post' or 'ad'" },
			{ status: 400 },
		);
	}

	const { db: supabase, plan, page: { id: pageId } } = open;
	// The site's owner may switch these off for promotion plans (/admin → Pages → Page kinds).
	if (!(await promotionVisitorRules(plan.visitors)).comments) return Response.json({ error: "Comments are off on this plan." }, { status: 403 });

	if (contentId && !(await contentExists(supabase, pageId, contentId))) {
		return Response.json({ error: "Content not found" }, { status: 404 });
	}

	try {
		const row = await addComment(supabase, open.id, pageId, { contentId, kind, body: text, authorName: await commentAuthor(open, body.author_name), userId: open.viewer });
		return Response.json(row, { status: 201 });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Insert failed" }, { status: 500 });
	}
}
