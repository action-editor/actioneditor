import type { AppRequest } from "@/src/web/http";
import { authorizeAffiliate } from "@/lib/affiliate-links/access";
import {
	cleanAffiliateCommission,
	cleanAffiliateDescription,
	cleanAffiliateName,
	cleanAffiliatePages,
	cleanAffiliateUrl,
	cleanOptionalAffiliateUrl,
} from "@/lib/affiliate-links/link-fields";
import {
	loadAffiliateLink,
	replaceAffiliatePages,
} from "@/lib/affiliate-links/link-store";
import { getServiceSupabase } from "@/lib/supabase/service";

/** Only the program's owner edits or deletes it. */
async function ownedLink(userId: string, id: string) {
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("affiliate_links")
		.select("id")
		.eq("id", id)
		.eq("owner_user_id", userId)
		.maybeSingle();
	return { supabase, data, error };
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const auth = await authorizeAffiliate(request);
	if (!auth.ok) return auth.response;
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	const name = cleanAffiliateName(body.name);
	const url = cleanAffiliateUrl(body.url);
	const login = cleanOptionalAffiliateUrl(body.loginUrl ?? body.login_url);
	const signup = cleanOptionalAffiliateUrl(body.signupUrl ?? body.signup_url);
	const description = cleanAffiliateDescription(
		typeof body.description === "string" ? body.description : "",
	);
	const commission = cleanAffiliateCommission(
		body.commissionKind ?? body.commission_kind,
		body.commissionValue ?? body.commission_value,
	);
	const tier2 = cleanAffiliateCommission(
		body.tier2CommissionKind ?? body.tier2_commission_kind,
		body.tier2CommissionValue ?? body.tier2_commission_value,
	);
	if (!name)
		return Response.json({ error: "Name is required" }, { status: 400 });
	if (!url)
		return Response.json(
			{ error: "URL must start with http:// or https://" },
			{ status: 400 },
		);
	if (!login.ok) {
		return Response.json(
			{ error: "Login page must be empty or start with http:// or https://" },
			{ status: 400 },
		);
	}
	if (!signup.ok) {
		return Response.json(
			{ error: "Sign-up link must be empty or start with http:// or https://" },
			{ status: 400 },
		);
	}
	if (!commission.ok)
		return Response.json({ error: commission.error }, { status: 400 });
	if (!tier2.ok) return Response.json({ error: tier2.error }, { status: 400 });
	const pages = cleanAffiliatePages(body.pages, url);
	if (!pages.ok) return Response.json({ error: pages.error }, { status: 400 });

	const { supabase, data, error } = await ownedLink(auth.userId, id);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	if (!data) return Response.json({ error: "Not found" }, { status: 404 });

	const updated = await supabase
		.from("affiliate_links")
		.update({
			name,
			url: pages.pages[0]?.url ?? url,
			login_url: login.url,
			signup_url: signup.url,
			description,
			commission_kind: commission.kind,
			commission_value: commission.value,
			tier2_commission_kind: tier2.kind,
			tier2_commission_value: tier2.value,
			updated_at: new Date().toISOString(),
		})
		.eq("id", id);
	if (updated.error)
		return Response.json({ error: updated.error.message }, { status: 500 });
	const savedPages = await replaceAffiliatePages(supabase, id, pages.pages);
	if (savedPages.error)
		return Response.json({ error: savedPages.error }, { status: 500 });
	const loaded = await loadAffiliateLink(supabase, id);
	if (loaded.error || !loaded.link) {
		return Response.json(
			{ error: loaded.error ?? "Not found" },
			{ status: 500 },
		);
	}
	return Response.json({ link: loaded.link });
}

export async function DELETE(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const { id } = await params;
	const auth = await authorizeAffiliate(request);
	if (!auth.ok) return auth.response;

	const { supabase, data, error } = await ownedLink(auth.userId, id);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	if (!data) return Response.json({ error: "Not found" }, { status: 404 });

	const removed = await supabase.from("affiliate_links").delete().eq("id", id);
	if (removed.error)
		return Response.json({ error: removed.error.message }, { status: 500 });
	return Response.json({ ok: true });
}
