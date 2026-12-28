import type { AppRequest } from "@/src/web/http";
import { HIGHLEVEL_SSO_HEADER } from "@/lib/ghl/active-user";
import { getInternalUserForGhl } from "@/lib/ghl/shotstack-auth";
import { verifyGhlSsoFrom } from "@/lib/ghl/sso-attempts";
import { listWorkflowKeyModels, loadWorkflowSettings, renameWorkflowKey, saveWorkflowBackend, saveWorkflowKeyModel, saveWorkflowLimit, saveWorkflowPayer, saveWorkflowPool } from "../settings";

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/**
 * GET /api/highlevel-workflows/settings?locationId=…&companyId=…
 * PUT the same, body { scope: "location" | "company", userEmail?, monthlyRuns: number | null }
 * PUT the same, body { scope, backend: { provider, values: {…} | null } }: connect or remove a backend
 *     with `name` it adds a named key (a step chooses it by name), with `keyId` it replaces or removes that one
 * PUT the same, body { scope, rename: { provider, keyId, name } }: rename a named key
 * PUT the same, body { scope, pool: { provider, values: { keep, max, cap } } }: size a Clore or SaladCloud pool
 * PUT the same, body { scope, payer: "agency" | "location" | null }: who pays for workflow runs (agency admins only);
 *     scope "company" is the agency's default, "location" this location alone, null removes the rule
 * PUT the same, body { scope, model: { provider, job, model | null } }: the model an AI key writes one kind of job with
 * GET  …&models=<provider>&scope=location|company → { models }: what that scope's AI key can use (editors only)
 *
 * The Workflows section of the HighLevel settings page. The viewer is the
 * signed-in account (ae_session) with access to the location; who may change
 * limits comes from HighLevel's SSO payload in the x-ghl-sso header.
 */
async function context(request: AppRequest) {
	const locationId = request.nextUrl.searchParams.get("locationId");
	const companyId = request.nextUrl.searchParams.get("companyId");
	if (!locationId) return { error: Response.json({ error: "locationId is required" }, { status: 400 }) };
	const auth = await getInternalUserForGhl(request, { locationId, companyId });
	if (!auth.ok) return { error: auth.response };
	const sso = verifyGhlSsoFrom(request.headers.get(HIGHLEVEL_SSO_HEADER), request.headers);
	return { locationId, userId: auth.internalUserId, sso };
}

export async function GET(request: AppRequest) {
	const ctx = await context(request);
	if ("error" in ctx) return ctx.error;
	const modelsOf = request.nextUrl.searchParams.get("models");
	if (modelsOf) {
		const scope = request.nextUrl.searchParams.get("scope") === "company" ? "company" : "location";
		const listed = await listWorkflowKeyModels(ctx.locationId, ctx.sso, scope, modelsOf, undefined, request.nextUrl.searchParams.get("keyId"));
		if ("error" in listed) return Response.json(listed, { status: 400, headers: { "Cache-Control": "no-store" } });
		return Response.json(listed, { headers: { "Cache-Control": "no-store" } });
	}
	const view = await loadWorkflowSettings(ctx.locationId, ctx.sso);
	if (!view) return Response.json({ error: "This location is not connected" }, { status: 404 });
	return Response.json(view);
}

export async function PUT(request: AppRequest) {
	const ctx = await context(request);
	if ("error" in ctx) return ctx.error;
	let body: {
		scope?: unknown;
		userEmail?: unknown;
		monthlyRuns?: unknown;
		backend?: { provider?: unknown; values?: unknown; keyId?: unknown; name?: unknown };
		rename?: { provider?: unknown; keyId?: unknown; name?: unknown };
		pool?: { provider?: unknown; values?: unknown };
		model?: { provider?: unknown; job?: unknown; model?: unknown; keyId?: unknown };
		payer?: unknown;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const scope = body.scope === "company" ? "company" : "location";
	if ("payer" in body) {
		const payer = body.payer === "agency" || body.payer === "location" ? body.payer : body.payer === null ? null : undefined;
		if (payer === undefined) return Response.json({ error: "Choose the agency or the sub-account." }, { status: 400 });
		const error = await saveWorkflowPayer(ctx.locationId, ctx.sso, { scope, payer }, ctx.userId);
		if (error) return Response.json({ error }, { status: 403 });
		return Response.json(await loadWorkflowSettings(ctx.locationId, ctx.sso));
	}
	if (body.model && typeof body.model === "object") {
		const m = body.model;
		const error = await saveWorkflowKeyModel(ctx.locationId, ctx.sso, {
			scope,
			provider: String(m.provider ?? ""),
			job: String(m.job ?? ""),
			model: typeof m.model === "string" && m.model ? m.model : null,
			keyId: str(m.keyId),
		});
		if (error) return Response.json({ error }, { status: 400 });
		return Response.json(await loadWorkflowSettings(ctx.locationId, ctx.sso));
	}
	if (body.rename && typeof body.rename === "object") {
		const r = body.rename;
		const error = await renameWorkflowKey(ctx.locationId, ctx.sso, { scope, provider: String(r.provider ?? ""), keyId: String(r.keyId ?? ""), name: String(r.name ?? "") });
		if (error) return Response.json({ error }, { status: 400 });
		return Response.json(await loadWorkflowSettings(ctx.locationId, ctx.sso));
	}
	if (body.pool && typeof body.pool === "object") {
		const values = body.pool.values && typeof body.pool.values === "object" ? (body.pool.values as Record<string, unknown>) : {};
		const error = await saveWorkflowPool(ctx.locationId, ctx.sso, { scope, provider: String(body.pool.provider ?? ""), values });
		if (error) return Response.json({ error }, { status: 400 });
		return Response.json(await loadWorkflowSettings(ctx.locationId, ctx.sso));
	}
	if (body.backend && typeof body.backend === "object") {
		const values = body.backend.values && typeof body.backend.values === "object" ? (body.backend.values as Record<string, unknown>) : null;
		const error = await saveWorkflowBackend(ctx.locationId, ctx.sso, { scope, provider: String(body.backend.provider ?? ""), values, keyId: str(body.backend.keyId), name: str(body.backend.name) }, ctx.userId);
		if (error) return Response.json({ error }, { status: 400 });
		return Response.json(await loadWorkflowSettings(ctx.locationId, ctx.sso));
	}
	const raw = body.monthlyRuns;
	const monthlyRuns = raw === null || raw === undefined || raw === "" ? null : Number(raw);
	const error = await saveWorkflowLimit(
		ctx.locationId,
		ctx.sso,
		{ scope, userEmail: typeof body.userEmail === "string" ? body.userEmail : null, monthlyRuns },
		ctx.userId,
	);
	if (error) return Response.json({ error }, { status: 403 });
	const view = await loadWorkflowSettings(ctx.locationId, ctx.sso);
	return Response.json(view);
}
