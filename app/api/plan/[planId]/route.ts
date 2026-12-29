import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	defaultComparison,
	getPlanWithDetails,
	isValidBudgetType,
	isValidObjective,
	parsePlanId,
	sanitiseComparison,
} from "@/lib/social/promotion-plan";
import { createPromotionPlan, type PlanFields, promotionPageId, sanitizePlanVisitors, updatePromotionPlan } from "@/lib/pages/plan-store";
import { NOT_YOURS, planAccess } from "@/lib/pages/plan-access";
import { isClientPlanToken } from "@/lib/pages/site-paths";
import { getServiceSupabase } from "@/lib/supabase/service";
import { userCanSeeTemplate } from "@/lib/template/visibility";

interface RouteContext {
	params: Promise<{ planId: string }>;
}

/**
 * Plan-level CRUD for the open `/plan/<slug>` collaborative document.
 *
 * Permission model (lib/pages/plan-access.ts): anyone with the slug can
 * create a plan, edit its fields, and contribute platforms/content/comments,
 * unless its maker keeps it to themselves. A client's code is never a name
 * to create a plan at. Attaching a
 * ShotStack template is the exception: it needs the template owner's
 * session, and its edit is returned only to callers who can open it.
 * The plan slug itself has no `DELETE` route.
 */

const ALL_PLAN_FIELDS = new Set([
	"title",
	"intro",
	"objective",
	"objective_description",
	"budget_type",
	"daily_budget",
	"end_date",
	"estimates",
	"comparison",
	"shotstack_template_id",
	"visitors",
]);

/**
 * GET /api/plan/:planId — public read.
 *
 * Returns the full plan detail (platforms, content, comments, attached
 * ShotStack template). The legacy `isAdmin` flag is retained as `true`
 * for any future caller that still inspects it; effectively everyone
 * is now an editor.
 */
export async function GET(request: AppRequest, { params }: RouteContext) {
	const parsed = parsePlanId((await params).planId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	const supabase = getServiceSupabase();
	const access = await planAccess(supabase, parsed.id, callerId(request));
	if (!access) return Response.json({ error: "Not found" }, { status: 404 });
	const detail = await getPlanWithDetails(supabase, parsed.id, templateCheck(supabase, callerId(request)));
	if (!detail) return Response.json({ error: "Not found" }, { status: 404 });

	return Response.json({ ...detail, isAdmin: access.edit, viewer: null });
}

/**
 * PUT /api/plan/:planId — public create.
 *
 * Idempotent: if the plan already exists this is a no-op (200);
 * otherwise we insert a fresh row with sensible defaults.
 * A signed-in caller is kept as its maker, who may later keep it to themselves.
 */
export async function PUT(request: AppRequest, { params }: RouteContext) {
	const parsed = parsePlanId((await params).planId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	const supabase = getServiceSupabase();
	if (isClientPlanToken(parsed.id)) return Response.json({ error: "Choose another name." }, { status: 400 });
	if (await promotionPageId(supabase, parsed.id)) {
		return Response.json({ id: parsed.id, created: false }, { status: 200 });
	}

	const created = await createPromotionPlan(supabase, parsed.id, {
		title: "",
		intro:
			"We recommend a comprehensive, cross-platform approach to establish authority, drive engagement, and efficiently convert your audience into loyal customers.",
		objective: "Leads",
		objective_description: "",
		budget_type: "monthly",
		daily_budget: 10,
		estimates: { views: 25000, clicks: 1200, lpViews: 600, leads: 45, sales: 3 },
		end_date: null,
		comparison: defaultComparison(),
		shotstack_template_id: null,
	}, callerId(request)).catch((e: unknown) => (e instanceof Error ? e : new Error(String(e))));

	if (created instanceof Error) return Response.json({ error: created.message }, { status: 500 });
	return Response.json({ id: parsed.id, created }, { status: created ? 201 : 200 });
}

/**
 * PATCH /api/plan/:planId — public edit of any plan field.
 */
export async function PATCH(request: AppRequest, { params }: RouteContext) {
	const parsed = parsePlanId((await params).planId);
	if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });

	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const unknownKey = Object.keys(body).find((k) => !ALL_PLAN_FIELDS.has(k));
	if (unknownKey) {
		return Response.json({ error: `Unknown field: ${unknownKey}` }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const access = await planAccess(supabase, parsed.id, callerId(request));
	if (!access) return Response.json({ error: "Not found" }, { status: 404 });
	if (!access.edit) return Response.json({ error: NOT_YOURS }, { status: 403 });

	const updates: Record<string, unknown> = {};

	if (body.title !== undefined) {
		if (typeof body.title !== "string") {
			return Response.json({ error: "title must be a string" }, { status: 400 });
		}
		updates.title = body.title.slice(0, 200);
	}
	if (typeof body.intro === "string") updates.intro = body.intro.slice(0, 4000);
	if (body.objective !== undefined) {
		if (!isValidObjective(body.objective)) {
			return Response.json({ error: "Invalid objective" }, { status: 400 });
		}
		updates.objective = body.objective;
	}
	if (typeof body.objective_description === "string") {
		updates.objective_description = body.objective_description.slice(0, 4000);
	}
	if (body.budget_type !== undefined) {
		if (!isValidBudgetType(body.budget_type)) {
			return Response.json({ error: "Invalid budget_type" }, { status: 400 });
		}
		updates.budget_type = body.budget_type;
	}
	if (body.daily_budget !== undefined) {
		const n = Number(body.daily_budget);
		if (!Number.isFinite(n) || n < 0) {
			return Response.json({ error: "Invalid daily_budget" }, { status: 400 });
		}
		updates.daily_budget = n;
	}
	if (body.end_date !== undefined) {
		if (body.end_date === null || body.end_date === "") {
			updates.end_date = null;
		} else if (typeof body.end_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.end_date)) {
			updates.end_date = body.end_date;
		} else {
			return Response.json({ error: "Invalid end_date (expected YYYY-MM-DD)" }, { status: 400 });
		}
	}
	if (body.estimates !== undefined) {
		if (!body.estimates || typeof body.estimates !== "object" || Array.isArray(body.estimates)) {
			return Response.json({ error: "estimates must be an object" }, { status: 400 });
		}
		const sanitised: Record<string, number> = {};
		for (const [k, v] of Object.entries(body.estimates as Record<string, unknown>)) {
			const n = Number(v);
			if (Number.isFinite(n) && n >= 0) sanitised[k.slice(0, 32)] = n;
		}
		updates.estimates = sanitised;
	}
	if (body.comparison !== undefined) {
		if (
			!body.comparison ||
			typeof body.comparison !== "object" ||
			Array.isArray(body.comparison)
		) {
			return Response.json({ error: "comparison must be an object" }, { status: 400 });
		}
		// `sanitiseComparison` is the single source of truth — any
		// extra keys are dropped, missing keys are filled in from the
		// defaults, and all numeric fields are clamped to >= 0.
		updates.comparison = sanitiseComparison(body.comparison);
	}
	if (body.shotstack_template_id !== undefined) {
		if (body.shotstack_template_id === null) {
			updates.shotstack_template_id = null;
		} else if (typeof body.shotstack_template_id === "string") {
			// The plan is public, so the attached template's edit is shown to
			// anyone who can open it: only its owner may attach it.
			const userId = callerId(request);
			if (!userId) {
				return Response.json({ error: "Sign in to attach a template" }, { status: 401 });
			}
			const { data: tpl } = await supabase
				.from("shotstack_templates")
				.select("id")
				.eq("id", body.shotstack_template_id)
				.eq("user_id", userId)
				.maybeSingle();
			if (!tpl) {
				return Response.json({ error: "Template not found" }, { status: 404 });
			}
			updates.shotstack_template_id = tpl.id;
		} else {
			return Response.json({ error: "Invalid shotstack_template_id" }, { status: 400 });
		}
	}
	if (body.visitors !== undefined) {
		// This plan's own narrowing of what visitors may add (never wider than the site allows).
		if (!body.visitors || typeof body.visitors !== "object" || Array.isArray(body.visitors)) {
			return Response.json({ error: "visitors must be an object" }, { status: 400 });
		}
		updates.visitors = sanitizePlanVisitors(body.visitors);
	}

	try {
		await updatePromotionPlan(supabase, parsed.id, updates as PlanFields);
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
	}

	const detail = await getPlanWithDetails(supabase, parsed.id, templateCheck(supabase, callerId(request)));
	return Response.json({ ...detail, isAdmin: true, viewer: null });
}

function callerId(request: AppRequest): string | null {
	return readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
}

/** Who may see the attached template's edit: a signed-in caller who can open it. */
function templateCheck(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string | null,
) {
	if (!userId) return undefined;
	return (tpl: { id: string; user_id: string | null; is_builtin: boolean | null }) =>
		userCanSeeTemplate(supabase, userId, tpl, tpl.id);
}
