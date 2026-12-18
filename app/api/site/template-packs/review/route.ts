import type { AppRequest } from "@/src/web/http";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { forgetOfferedTemplatePacks } from "@/lib/template/sources/pack";
import {
	reviewTemplatePack,
	TEMPLATE_PACK_REVIEW_ACTIONS,
	TemplatePackError,
	type TemplatePackReviewAction,
	templatePackForReview,
	templatePackReviewList,
} from "@/lib/template/sources/pack-store";

/**
 * The site owner's review of template packs. Owner only.
 *
 * GET — { packs, waiting }: every version of every pack, waiting ones first,
 *   each with one line per template and what it needs, without the edits.
 * GET ?id=&version= — that version whole, with its pack, to read before approving it.
 * POST { id, version, action, note? } — approve | reject. Reject needs a note.
 *   Rejecting an approved version takes it out of what is offered.
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const id = request.nextUrl.searchParams.get("id");
	const version = request.nextUrl.searchParams.get("version");
	try {
		if (id && version) {
			const row = await templatePackForReview(id, version);
			return row ? Response.json(row) : Response.json({ error: "No such version." }, { status: 404 });
		}
		return Response.json(await templatePackReviewList());
	} catch (err) {
		console.error("[site/template-packs/review]", err instanceof Error ? err.message : err);
		return Response.json({ error: "The template packs could not be read." }, { status: 503 });
	}
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as { id?: unknown; version?: unknown; action?: unknown; note?: unknown } | null;
	if (!body || typeof body.id !== "string" || typeof body.version !== "string" || !TEMPLATE_PACK_REVIEW_ACTIONS.includes(body.action as TemplatePackReviewAction)) {
		return Response.json({ error: "Send { id, version, action }." }, { status: 400 });
	}
	try {
		await reviewTemplatePack(owner.userId, {
			id: body.id,
			version: body.version,
			action: body.action as TemplatePackReviewAction,
			note: typeof body.note === "string" ? body.note : null,
		});
		forgetOfferedTemplatePacks();
		return Response.json({ ok: true });
	} catch (err) {
		if (err instanceof TemplatePackError) {
			return Response.json({ error: err.message, ...(err.problems.length ? { problems: err.problems } : {}) }, { status: err.status });
		}
		console.error("[site/template-packs/review]", err instanceof Error ? err.message : err);
		return Response.json({ error: "Not saved. Try again." }, { status: 503 });
	}
}
