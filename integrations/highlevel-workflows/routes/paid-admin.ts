import type { AppRequest } from "@/src/web/http";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { getServiceSupabase } from "@/lib/supabase/service";
import { listHouseModels, loadPaidAdmin, savePaidAdmin } from "../paid-admin";

const answer = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * /admin → Paid workflow runs, for the site's owner alone (paid-admin.ts).
 *
 * GET /api/highlevel-workflows/paid-admin → PaidAdminView
 * GET …?models=<provider>&key=<key id> → { models }: what one of this site's own AI keys can use
 * PUT { backend: { provider, values: {…} | null } }: connect one of this site's own accounts, or remove it
 * PUT { backend: { provider, name, values: {…} } }: one more at a provider that has one; { rename: { provider, keyId, name } }: another name
 * PUT { model: { provider, model | null } }: the model an account writes paid runs with
 * PUT { pool: { provider: "clore", values: { keep, max, cap } } }: how many machines, and the monthly cap
 *     in each of these, `keyId` names a further account; without it the first at the provider is meant
 * PUT { charge: { id, do: "cancel" | "retry" } }: give a run's charge back or drop it, or send a refused one again
 * PUT { charge: { id, do: "paid" | "unpaid" } }: what the owner found out about a payment of another way than HighLevel's
 * PUT { way: { id, do: "open" } }: sell runs over x402, for example, again after too many brought nothing in
 *     each answers the view as it is now, { error }, or { unread: true } when it went through and the view could not be read again
 *
 * The switch, the meters, the prices, the unpaid limit and the order of the accounts are site settings (PUT /api/site/settings).
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const supabase = getServiceSupabase();
	const modelsOf = request.nextUrl.searchParams.get("models");
	if (modelsOf !== null) {
		const listed = await listHouseModels(supabase, modelsOf, request.nextUrl.searchParams.get("key") ?? "");
		return answer(listed, "error" in listed ? 400 : 200);
	}
	return answer(await loadPaidAdmin(supabase, request));
}

export async function PUT(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const supabase = getServiceSupabase();
	const body = (await request.json().catch(() => null)) as { charge?: { id?: string } } | null;
	const error = await savePaidAdmin(supabase, body, owner.userId);
	if (error) return answer({ error }, 400);
	const view = await loadPaidAdmin(supabase, request, body?.charge?.id).catch((e) => {
		console.warn("[highlevel-workflows] paid runs not read again after a change:", e instanceof Error ? e.message : e);
		return null;
	});
	return answer(view ?? { unread: true });
}
