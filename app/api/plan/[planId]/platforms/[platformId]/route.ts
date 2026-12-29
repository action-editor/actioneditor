import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { parsePlanId } from "@/lib/social/promotion-plan";
import { deletePlatform, updatePlatform } from "@/lib/pages/plan-store";
import { NOT_YOURS, planAccess } from "@/lib/pages/plan-access";
import { getServiceSupabase } from "@/lib/supabase/service";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RouteContext {
	params: Promise<{ planId: string; platformId: string }>;
}

/**
 * Both endpoints below are **public** by design — `/plan/<slug>` is a
 * fully open collaborative document. Anyone with the link can rename
 * profiles, edit follower counts, and remove platforms (cascading to
 * the platform's content + comments). The plan slug itself has no
 * delete path.
 */

export async function PATCH(request: AppRequest, { params }: RouteContext) {
	const { planId: rawPlanId, platformId } = await params;
	const parsed = parsePlanId(rawPlanId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
	if (!UUID_RE.test(platformId)) {
		return Response.json({ error: "Invalid platform id" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const access = await planAccess(supabase, parsed.id, readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value) ?? null);
	if (!access) return Response.json({ error: "Plan not found" }, { status: 404 });
	if (!access.edit) return Response.json({ error: NOT_YOURS }, { status: 403 });
	const pageId = access.page.id;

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
		const row = await updatePlatform(supabase, pageId, platformId, updates as { name?: string; followers?: number; position?: number });
		if (!row) return Response.json({ error: "Platform not found" }, { status: 404 });
		return Response.json(row);
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Update failed" }, { status: 500 });
	}
}

export async function DELETE(request: AppRequest, { params }: RouteContext) {
	const { planId: rawPlanId, platformId } = await params;
	const parsed = parsePlanId(rawPlanId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
	if (!UUID_RE.test(platformId)) {
		return Response.json({ error: "Invalid platform id" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const access = await planAccess(supabase, parsed.id, readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value) ?? null);
	if (!access) return Response.json({ error: "Plan not found" }, { status: 404 });
	if (!access.edit) return Response.json({ error: NOT_YOURS }, { status: 403 });
	const pageId = access.page.id;

	try {
		await deletePlatform(supabase, pageId, platformId);
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
	}
	return new Response(null, { status: 204 });
}
