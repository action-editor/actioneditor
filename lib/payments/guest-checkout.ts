import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern, isPlaceholderAuthEmail, normalizeAuthEmail, sameEmail } from "@/lib/auth/app-user";
import { clientIp } from "@/lib/util/client-ip";

/**
 * Checkout with no session: an agent pays in USDC for an address
 * (integrations/agentcash), and the purchase lands on that account. A new
 * email gets a `users` row with no sign-in attached yet, the same stub a
 * HighLevel referral makes (lib/ghl/referral-lifecycle.ts); the first sign-in
 * with that email claims it (lib/auth/app-user.ts). Team seats and other
 * emails reuse the same address checks and rate limit.
 *
 * Nothing here signs anyone in. Paying for an address only ever adds the
 * purchase to that address's account, and using it still takes a sign-in that
 * proves the address. So the routes need no session, and a wrong address
 * typed on purpose is a gift, not a way in.
 */

/** Pure: the address as stored (trimmed, lowercased), or null when it is not one we can put an account on. */
export function guestCheckoutEmail(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const email = normalizeAuthEmail(raw);
	if (email.length < 6 || email.length > 254) return null;
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return null;
	if (isPlaceholderAuthEmail(email)) return null;
	return email;
}

const RATE_WINDOW_MS = 10 * 60_000;
const RATE_MAX = 12;
const MAX_KEYS = 5000;
const hits = new Map<string, number[]>();

/**
 * Whether this caller has started too many guest orders lately (12 in ten
 * minutes, or `max`). Kept in the function instance's memory, so it slows a
 * script down without being an exact count across instances. Other routes use
 * it with a key prefix of their own (sign-in codes, seat invites).
 */
export function guestCheckoutRateLimited(key: string, now: number = Date.now(), max: number = RATE_MAX): boolean {
	const recent = (hits.get(key) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
	if (recent.length >= max) {
		hits.set(key, recent);
		return true;
	}
	recent.push(now);
	if (!hits.has(key) && hits.size >= MAX_KEYS) hits.clear();
	hits.set(key, recent);
	return false;
}

/** Test seam. */
export function resetGuestCheckoutRateLimits(): void {
	hits.clear();
}

/** The caller's address as the platform reports it (lib/util/client-ip.ts), for the rate limit only. */
export function guestCheckoutCaller(headers: Headers): string {
	return clientIp(headers) ?? "unknown";
}

type UserRow = { id: string; email: string | null };

async function findUserByEmail(supabase: SupabaseClient, email: string): Promise<UserRow | null> {
	const { data, error } = await supabase.from("users").select("id, email").ilike("email", emailLikePattern(email)).limit(3);
	if (error) throw new Error(`users lookup failed: ${error.message}`);
	const rows = ((data as UserRow[] | null) ?? []).filter((row) => sameEmail(row.email, email));
	return rows.find((row) => row.email === email) ?? rows[0] ?? null;
}

/** The account with this email, or null when there is none: a look, which makes nothing. `email` comes from {@link guestCheckoutEmail}. */
export async function guestCheckoutUserIdForEmail(supabase: SupabaseClient, email: string): Promise<string | null> {
	return (await findUserByEmail(supabase, email))?.id ?? null;
}

/** The account with this email, made now if there is none. `email` comes from {@link guestCheckoutEmail}. */
export async function ensureUserForGuestCheckout(
	supabase: SupabaseClient,
	email: string,
): Promise<{ userId: string; created: boolean }> {
	const existing = await findUserByEmail(supabase, email);
	if (existing) return { userId: existing.id, created: false };
	const { data: created, error } = await supabase
		.from("users")
		.insert({ email, updated_at: new Date().toISOString() })
		.select("id")
		.maybeSingle();
	if (created?.id) return { userId: created.id as string, created: true };
	if (error?.code === "23505") {
		// Lost a race with a sign-up or another checkout for the same address.
		const again = await findUserByEmail(supabase, email);
		if (again) return { userId: again.id, created: false };
	}
	throw new Error(`users insert failed: ${error?.message ?? "no row returned"}`);
}


/** The email on an account, for checking a capture against the address the buyer typed. */
export async function guestCheckoutUserEmail(supabase: SupabaseClient, userId: string): Promise<string | null> {
	const { data, error } = await supabase.from("users").select("email").eq("id", userId).maybeSingle();
	if (error) throw new Error(`users lookup failed: ${error.message}`);
	return (data as { email?: string | null } | null)?.email ?? null;
}
