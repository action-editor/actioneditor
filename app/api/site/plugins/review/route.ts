import type { AppRequest } from "@/src/web/http";
import { PluginSubmissionError, reviewAction, reviewFileUrl, reviewList } from "@/lib/site/plugin-review-server";
import { REVIEW_ACTIONS, type ReviewAction } from "@/lib/site/plugin-review";
import { siteOwnerForRequest } from "@/lib/site/owner";

/**
 * The site owner's plugin review. Owner only.
 *
 * GET — { plugins, waiting }: every plugin with its versions, waiting ones
 *   first, each waiting version with its diff from the last approved one.
 * GET ?id=&version= — { url }: a 5-minute address of that version's file, to read its code.
 * POST { id, version?, action, note? } — approve | reject (a version);
 *   list | unlist | block | unblock (the plugin). Reject and block need a note.
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const id = request.nextUrl.searchParams.get("id");
	const version = request.nextUrl.searchParams.get("version");
	try {
		if (id && version) {
			const url = await reviewFileUrl(id, version);
			return url ? Response.json({ url }) : Response.json({ error: "No such version." }, { status: 404 });
		}
		return Response.json(await reviewList());
	} catch (err) {
		console.error("[site/plugins/review]", err instanceof Error ? err.message : err);
		return Response.json({ error: "The plugins could not be read." }, { status: 503 });
	}
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as { id?: unknown; version?: unknown; action?: unknown; note?: unknown } | null;
	if (!body || typeof body.id !== "string" || !REVIEW_ACTIONS.includes(body.action as ReviewAction)) {
		return Response.json({ error: "Send { id, action }." }, { status: 400 });
	}
	try {
		await reviewAction(owner.userId, {
			id: body.id,
			version: typeof body.version === "string" ? body.version : null,
			action: body.action as ReviewAction,
			note: typeof body.note === "string" ? body.note : null,
		});
		return Response.json({ ok: true });
	} catch (err) {
		if (err instanceof PluginSubmissionError) return Response.json({ error: err.message }, { status: err.status });
		console.error("[site/plugins/review]", err instanceof Error ? err.message : err);
		return Response.json({ error: "Not saved. Try again." }, { status: 503 });
	}
}
