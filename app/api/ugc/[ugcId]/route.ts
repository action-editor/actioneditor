import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	defaultUgcData,
	getUgcPlan,
	parseUgcId,
	sanitiseUgcData,
} from "@/lib/social/ugc-plan";
import { createUgcPlan, getUgcPlanRow, updateUgcPlan } from "@/lib/pages/plan-store";
import { getServiceSupabase } from "@/lib/supabase/service";

interface RouteContext {
	params: Promise<{ ugcId: string }>;
}

/**
 * UGC-plan-level CRUD for the open `/ugc/<slug>` collaborative document.
 *
 * Permission model: anyone with the slug can read a plan. Creating one
 * needs a session, which is recorded as `created_by`; only that account
 * may change it afterwards. A plan from before `created_by` existed has
 * no creator and any signed-in account may edit it. There is no DELETE
 * route — a plan can never be wiped via the API.
 */

/**
 * GET /api/ugc/:ugcId — public read.
 */
export async function GET(_request: AppRequest, { params }: RouteContext) {
	const parsed = parseUgcId((await params).ugcId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	const supabase = getServiceSupabase();
	const plan = await getUgcPlan(supabase, parsed.id);
	if (!plan) return Response.json({ error: "Not found" }, { status: 404 });

	return Response.json(plan);
}

/**
 * PUT /api/ugc/:ugcId — public create.
 *
 * Idempotent: if the plan already exists this is a no-op (200);
 * otherwise we insert a fresh row with sensible defaults.
 */
export async function PUT(request: AppRequest, { params }: RouteContext) {
	const parsed = parseUgcId((await params).ugcId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
	const userId = callerId(request);
	if (!userId) return Response.json({ error: "Sign in to create this plan" }, { status: 401 });

	const supabase = getServiceSupabase();
	try {
		const created = await createUgcPlan(supabase, parsed.id, defaultUgcData(), userId);
		return Response.json({ id: parsed.id, created }, { status: created ? 201 : 200 });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
	}
}

/**
 * PATCH /api/ugc/:ugcId — public edit of plan fields.
 *
 * Accepts `title` (string) and/or `data` (object — the full UGC plan
 * state). Both are optional; only supplied fields are updated.
 */
export async function PATCH(request: AppRequest, { params }: RouteContext) {
	const parsed = parseUgcId((await params).ugcId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const userId = callerId(request);
	if (!userId) return Response.json({ error: "Sign in to edit this plan" }, { status: 401 });

	const allowedKeys = new Set(["title", "data"]);
	const unknownKey = Object.keys(body).find((k) => !allowedKeys.has(k));
	if (unknownKey) {
		return Response.json({ error: `Unknown field: ${unknownKey}` }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const plan = await getUgcPlanRow(supabase, parsed.id);
	if (!plan) return Response.json({ error: "Not found" }, { status: 404 });
	if (plan.createdBy && plan.createdBy !== userId) {
		return Response.json({ error: "Only the person who created this plan can edit it" }, { status: 403 });
	}

	const updates: { title?: string; data?: ReturnType<typeof sanitiseUgcData> } = {};

	if (body.title !== undefined) {
		if (typeof body.title !== "string") {
			return Response.json({ error: "title must be a string" }, { status: 400 });
		}
		updates.title = body.title.slice(0, 200);
	}
	if (body.data !== undefined) {
		if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
			return Response.json({ error: "data must be an object" }, { status: 400 });
		}
		const data = sanitiseUgcData(body.data);
		// The rows are free text: cap what one plan may store.
		if (JSON.stringify(data).length > MAX_UGC_DATA_CHARS) {
			return Response.json({ error: "This plan is too large to save" }, { status: 413 });
		}
		updates.data = data;
	}

	try {
		await updateUgcPlan(supabase, parsed.id, plan.createdBy, updates);
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
	}

	const updated = await getUgcPlan(supabase, parsed.id);
	return Response.json(updated);
}

const MAX_UGC_DATA_CHARS = 512 * 1024;

function callerId(request: AppRequest): string | null {
	return readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
}
