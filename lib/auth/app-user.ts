import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * The `users` row for someone who signed in through Supabase Auth.
 * Linking order: the row already tied to this auth user; else the row with the
 * same email (an older account, a GHL referral stub, a BeeHiiv claim) which
 * gains `auth_user_id`; else a new row. A legacy placeholder address is never
 * a match, so a placeholder account cannot be claimed by typing it.
 */

/**
 * Placeholder address for an account with no email: `<users.id>@no-email.invalid`
 * (`.invalid` is reserved and never delivers). Only old accounts carry one;
 * nothing creates them any more.
 */
export const LEGACY_PLACEHOLDER_EMAIL_SUFFIX = "@no-email.invalid";

/** Pure: trimmed, lowercased. `users.email` is stored this way. */
export function normalizeAuthEmail(email: string | null | undefined): string {
	return (email ?? "").trim().toLowerCase();
}

/**
 * Pure: `email` as an ILIKE pattern that matches only that address. `_` and
 * `%` are wildcards in a LIKE pattern, so an unescaped `jo_n@x.com` would also
 * match `john@x.com`.
 */
export function emailLikePattern(email: string): string {
	return normalizeAuthEmail(email).replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Pure: whether a stored address is this address, ignoring case. */
export function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
	const na = normalizeAuthEmail(a);
	return na.length > 0 && na === normalizeAuthEmail(b);
}

/** Pure: whether this is a legacy placeholder address, not a real email. Never linkable. */
export function isPlaceholderAuthEmail(email: string | null | undefined): boolean {
	return normalizeAuthEmail(email).endsWith(LEGACY_PLACEHOLDER_EMAIL_SUFFIX);
}

type UserRow = { id: string; auth_user_id: string | null; name: string | null; email: string | null };

async function findByAuthUserId(
	supabase: SupabaseClient,
	authUserId: string,
): Promise<UserRow | null> {
	const { data } = await supabase
		.from("users")
		.select("id, auth_user_id, name, email")
		.eq("auth_user_id", authUserId)
		.maybeSingle();
	return (data as UserRow | null) ?? null;
}

/**
 * The `users` row already tied to this auth user, or null. A sign-in whose address nothing
 * here has seen proven (a password session) may only reach a row that is: linking by email
 * is for sign-ins that proved the address.
 */
export async function linkedInternalUserId(supabase: SupabaseClient, authUserId: string): Promise<string | null> {
	if (!authUserId.trim()) return null;
	return (await findByAuthUserId(supabase, authUserId.trim()))?.id ?? null;
}

/**
 * The row with this email. `email` is unique and case-sensitive, so the
 * lookup is `ilike` and falls back to an exact match when several rows differ
 * only by case.
 */
async function findByEmail(
	supabase: SupabaseClient,
	email: string,
): Promise<UserRow | null> {
	const { data } = await supabase
		.from("users")
		.select("id, auth_user_id, name, email")
		.ilike("email", emailLikePattern(email))
		.limit(3);
	const rows = ((data as UserRow[] | null) ?? []).filter((r) => sameEmail(r.email, email));
	if (rows.length <= 1) return rows[0] ?? null;
	return rows.find((r) => r.email === email) ?? rows[0];
}

/** The site takes no new accounts (lib/site/settings.ts `signups`), and this person has none. */
export class SignupsClosedError extends Error {
	constructor() {
		super("This site is not taking new accounts.");
		this.name = "SignupsClosedError";
	}
}

export async function ensureInternalUserFromAuth(
	supabase: SupabaseClient,
	input: {
		authUserId: string;
		email: string;
		name?: string | null;
		/** False when the site takes no new accounts: an existing one still signs in, a new one is refused. */
		mayCreate?: boolean;
	},
): Promise<{ internalUserId: string; created: boolean }> {
	const authUserId = input.authUserId.trim();
	const email = normalizeAuthEmail(input.email);
	const name = input.name?.trim() || null;
	if (!authUserId) throw new Error("ensureInternalUserFromAuth: authUserId is required");
	if (!email) throw new Error("ensureInternalUserFromAuth: email is required");
	if (isPlaceholderAuthEmail(email)) {
		throw new Error("ensureInternalUserFromAuth: placeholder emails cannot sign in");
	}
	const now = new Date().toISOString();

	const linked = await findByAuthUserId(supabase, authUserId);
	if (linked) return { internalUserId: linked.id, created: false };

	const byEmail = await findByEmail(supabase, email);
	if (byEmail) {
		const patch: Record<string, unknown> = { auth_user_id: authUserId, updated_at: now };
		if (!byEmail.name && name) patch.name = name;
		const { error } = await supabase.from("users").update(patch).eq("id", byEmail.id);
		if (error) throw new Error(`ensureInternalUserFromAuth: link failed: ${error.message}`);
		return { internalUserId: byEmail.id, created: false };
	}

	if (input.mayCreate === false) throw new SignupsClosedError();
	const { data: created, error } = await supabase
		.from("users")
		.insert({ email, name, auth_user_id: authUserId, updated_at: now })
		.select("id")
		.maybeSingle();
	if (created?.id) return { internalUserId: created.id as string, created: true };
	if (error?.code === "23505") {
		// Lost a race with another sign-in for the same email (or auth user).
		const again = (await findByAuthUserId(supabase, authUserId)) ?? (await findByEmail(supabase, email));
		if (again) {
			if (!again.auth_user_id) {
				await supabase
					.from("users")
					.update({ auth_user_id: authUserId, updated_at: now })
					.eq("id", again.id);
			}
			return { internalUserId: again.id, created: false };
		}
	}
	throw new Error(
		`ensureInternalUserFromAuth: insert failed: ${error?.message ?? "no row returned"}`,
	);
}
