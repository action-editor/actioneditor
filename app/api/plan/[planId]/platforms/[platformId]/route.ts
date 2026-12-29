import type { AppRequest } from "@/src/web/http";
import { deletePlatform, updatePlatform } from "@/lib/pages/plan-store";
import { openPlan } from "@/lib/pages/plan-access";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RouteContext {
	params: Promise<{ planId: string; platformId: string }>;
}

/**
 * Whoever may change the plan (lib/pages/plan-access.ts: on an open one, anyone
 * with its link) renames profiles, edits follower counts, and removes platforms,
 * whose content and comments go with them.
 */

export async function PATCH(request: AppRequest, { params }: RouteContext) {
	const { planId, platformId } = await params;
	if (!UUID_RE.test(platformId)) {
		return Response.json({ error: "Invalid platform id" }, { status: 400 });
	}
	const open = await openPlan(request, planId, "edit");
	if (open instanceof Response) return open;

	let body: { name?: unknown; followers?: unknown; position?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const updates: Record<string, unknown> = {};
	if (body.name !== undefined) {
		if (typeof body.name !== "string" || !body.name.trim()) {
			return Response.json({ error: "name must be non-empty" }, { status: 400 });
		}
		updates.name = body.name.trim().slice(0, 64);
	}
	if (body.followers !== undefined) {
		const n = Math.floor(Number(body.followers));
		if (!Number.isFinite(n) || n < 0) {
			return Response.json({ error: "followers must be a non-negative integer" }, { status: 400 });
		}
		updates.followers = n;
	}
	if (body.position !== undefined) {
		const n = Number(body.position);
		if (!Number.isFinite(n)) {
			return Response.json({ error: "position must be a finite number" }, { status: 400 });
		}
		updates.position = n;
	}
	if (Object.keys(updates).length === 0) {
		return Response.json({ error: "No fields to update" }, { status: 400 });
	}

	try {
		const row = await updatePlatform(open.db, open.page.id, platformId, updates as { name?: string; followers?: number; position?: number });
		if (!row) return Response.json({ error: "Platform not found" }, { status: 404 });
		return Response.json(row);
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Update failed" }, { status: 500 });
	}
}

export async function DELETE(request: AppRequest, { params }: RouteContext) {
	const { planId, platformId } = await params;
	if (!UUID_RE.test(platformId)) {
		return Response.json({ error: "Invalid platform id" }, { status: 400 });
	}
	const open = await openPlan(request, planId, "edit");
	if (open instanceof Response) return open;

	try {
		await deletePlatform(open.db, open.page.id, platformId);
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
	}
	return new Response(null, { status: 204 });
}
