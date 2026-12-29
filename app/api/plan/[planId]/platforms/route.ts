import type { AppRequest } from "@/src/web/http";
import { addPlatform } from "@/lib/pages/plan-store";
import { openPlan } from "@/lib/pages/plan-access";

interface RouteContext {
	params: Promise<{ planId: string }>;
}

/**
 * POST /api/plan/:planId/platforms
 *
 * Whoever may change the plan adds a new platform profile to it.
 * Body: { name: string, followers?: number }. A signed-in caller is recorded
 * as the creator.
 */
export async function POST(request: AppRequest, { params }: RouteContext) {
	const open = await openPlan(request, (await params).planId, "edit");
	if (open instanceof Response) return open;

	let body: { name?: unknown; followers?: unknown };
	try {
		body = (await request.json()) as { name?: unknown; followers?: unknown };
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const name =
		typeof body.name === "string" && body.name.trim().length > 0
			? body.name.trim().slice(0, 64)
			: null;
	if (!name) return Response.json({ error: "name is required" }, { status: 400 });

	const followers =
		body.followers === undefined || body.followers === null
			? 0
			: Math.max(0, Math.floor(Number(body.followers) || 0));

	// Compute next position so newly added profiles always go to the end.
	try {
		const row = await addPlatform(open.db, open.id, open.page.id, { name, followers, userId: open.viewer });
		return Response.json(row, { status: 201 });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Insert failed" }, { status: 500 });
	}
}
