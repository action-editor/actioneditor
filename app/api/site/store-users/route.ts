import { siteOwnerForRequest } from "@/lib/site/owner";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { storeAccountKey } from "@/lib/source/store/account";
import { addToUserStoreBalance, ensureUserStoreAccount, userBillingOf } from "@/lib/store-billing/users";
import { hoursKept, MICROS_PER_DOLLAR, searchesOf, usageMonth } from "@/lib/store-hosting/pricing";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { AppRequest } from "@/src/web/http";

const MAX_DOLLARS = 10_000;
const LISTED = 100;

/**
 * /api/site/store-users — the accounts this site counts search storage for
 * (lib/store-billing). The site's owner only.
 *
 * GET: the accounts that keep the most, with balance and the month's charge.
 * POST { email, dollars, note? }: add to one person's balance (a negative
 *   amount takes away), written to the ledger.
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	await refreshSiteSettings();
	const billing = userBillingOf(siteSettings());
	const db = getServiceSupabase();
	const { data, error } = await db.from("store_user_accounts").select("account_key, user_id, balance_micros, stored_bytes").order("stored_bytes", { ascending: false }).limit(LISTED);
	if (error) return Response.json({ on: billing.on, accounts: [], needsUpdate: true }, { headers: { "cache-control": "no-store" } });
	const rows = (data ?? []) as Array<{ account_key: string; user_id: string; balance_micros: number; stored_bytes: number }>;
	const month = usageMonth(Date.now());
	const [users, usage] = rows.length
		? await Promise.all([
				db
					.from("users")
					.select("id, name, email")
					.in(
						"id",
						rows.map((r) => r.user_id),
					),
				db
					.from("store_user_usage")
					.select("account_key, queries, charged_micros")
					.eq("month", month)
					.in(
						"account_key",
						rows.map((r) => r.account_key),
					),
			])
		: [{ data: [] }, { data: [] }];
	const who = new Map(((users.data ?? []) as Array<{ id: string; name: string | null; email: string | null }>).map((u) => [u.id, u]));
	const used = new Map(((usage.data ?? []) as Array<{ account_key: string; queries: number; charged_micros: number }>).map((u) => [u.account_key, u]));
	return Response.json(
		{
			on: billing.on,
			accounts: rows.map((r) => ({
				userId: r.user_id,
				name: who.get(r.user_id)?.name ?? null,
				email: who.get(r.user_id)?.email ?? null,
				balance: (Number(r.balance_micros) || 0) / MICROS_PER_DOLLAR,
				keptHours: Number(hoursKept(Number(r.stored_bytes) || 0, billing.rates).toFixed(2)),
				searches: Math.round(searchesOf(Number(used.get(r.account_key)?.queries) || 0, billing.rates)),
				charged: (Number(used.get(r.account_key)?.charged_micros) || 0) / MICROS_PER_DOLLAR,
			})),
		},
		{ headers: { "cache-control": "no-store" } },
	);
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => ({}))) as { email?: unknown; dollars?: unknown; note?: unknown };
	const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
	const dollars = Number(body.dollars);
	if (!email) return Response.json({ error: "Enter the person's email." }, { status: 400 });
	if (!Number.isFinite(dollars) || dollars === 0 || Math.abs(dollars) > MAX_DOLLARS) return Response.json({ error: `Enter an amount up to $${MAX_DOLLARS}.` }, { status: 400 });
	const db = getServiceSupabase();
	const { data: user } = await db.from("users").select("id").ilike("email", email.replace(/[\\%_]/g, "\\$&")).limit(1).maybeSingle();
	const userId = (user as { id?: string } | null)?.id;
	if (!userId) return Response.json({ error: "No account here has that email." }, { status: 404 });
	const account = storeAccountKey(userId);
	await ensureUserStoreAccount(db, account, userId);
	const balance = await addToUserStoreBalance(db, account, {
		kind: dollars > 0 ? "grant" : "refund",
		micros: Math.round(dollars * MICROS_PER_DOLLAR),
		note: typeof body.note === "string" ? body.note.slice(0, 200) : "",
		byUserId: owner.userId,
	});
	return Response.json({ balance: (balance ?? 0) / MICROS_PER_DOLLAR }, { headers: { "cache-control": "no-store" } });
}
