import type { AppRequest } from "@/src/web/http";
import { authorizeAffiliate } from "@/lib/affiliate-links/access";
import {
	AFFILIATE_LINK_COLUMNS,
	cleanAffiliateCommission,
	cleanAffiliateDescription,
	cleanAffiliateName,
	cleanAffiliatePages,
	cleanAffiliateUrl,
	cleanOptionalAffiliateUrl,
} from "@/lib/affiliate-links/link-fields";
import {
	attachAffiliatePages,
	loadAffiliateLink,
	replaceAffiliatePages,
} from "@/lib/affiliate-links/link-store";
import { getServiceSupabase } from "@/lib/supabase/service";

function fieldsFromBody(body: Record<string, unknown>) {
	const name = cleanAffiliateName(body.name);
	const url = cleanAffiliateUrl(body.url);
	const login = cleanOptionalAffiliateUrl(body.loginUrl ?? body.login_url);
	const description = cleanAffiliateDescription(
		typeof body.description === "string" ? body.description : "",
	);
	const commission = cleanAffiliateCommission(
		body.commissionKind ?? body.commission_kind,
		body.commissionValue ?? body.commission_value,
	);
	const signup = cleanOptionalAffiliateUrl(body.signupUrl ?? body.signup_url);
	const tier2 = cleanAffiliateCommission(
		body.tier2CommissionKind ?? body.tier2_commission_kind,
		body.tier2CommissionValue ?? body.tier2_commission_value,
	);
	const pages = url
		? cleanAffiliatePages(body.pages, url)
		: { ok: false as const, error: "URL is required" };
	return { name, url, login, description, commission, signup, tier2, pages };
}

/** The caller's own affiliate programs. */
export async function GET(request: AppRequest) {
	const auth = await authorizeAffiliate(request);
	if (!auth.ok) return auth.response;

	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("affiliate_links")
		.select(AFFILIATE_LINK_COLUMNS)
		.eq("owner_user_id", auth.userId)
		.order("created_at", { ascending: true });
	if (error) return Response.json({ error: error.message }, { status: 500 });
	const attached = await attachAffiliatePages(
		supabase,
		(data ?? []) as Record<string, unknown>[],
	);
	if (attached.error)
		return Response.json({ error: attached.error }, { status: 500 });
	return Response.json({ links: attached.links });
}

export async function POST(request: AppRequest) {
	const auth = await authorizeAffiliate(request);
	if (!auth.ok) return auth.response;
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	const { name, url, login, description, commission, signup, tier2, pages } =
		fieldsFromBody(body);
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
	if (!pages.ok) return Response.json({ error: pages.error }, { status: 400 });

	const supabase = getServiceSupabase();
	const primaryUrl = pages.pages[0]?.url ?? url;
	const { data, error } = await supabase
		.from("affiliate_links")
		.insert({
			owner_user_id: auth.userId,
			name,
			url: primaryUrl,
			login_url: login.url,
			signup_url: signup.url,
			description,
			commission_kind: commission.kind,
			commission_value: commission.value,
			tier2_commission_kind: tier2.kind,
			tier2_commission_value: tier2.value,
			created_by: auth.userId,
		})
		.select(AFFILIATE_LINK_COLUMNS)
		.single();
	if (error) return Response.json({ error: error.message }, { status: 500 });
	const savedPages = await replaceAffiliatePages(
		supabase,
		data.id as string,
		pages.pages,
	);
	if (savedPages.error)
		return Response.json({ error: savedPages.error }, { status: 500 });
	const loaded = await loadAffiliateLink(supabase, data.id as string);
	if (loaded.error || !loaded.link) {
		return Response.json(
			{ error: loaded.error ?? "Not found" },
			{ status: 500 },
		);
	}
	return Response.json({ link: loaded.link });
}
