import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern } from "@/lib/auth/app-user";

export { generateInviteToken } from "@/lib/auth/invite-token";

/**
 * Helpers every share and invite route uses to turn what a person typed into
 * an account.
 */

export type ResolveUserResult =
	| { ok: true; userId: string; alreadyExisted: boolean }
	| { ok: false; error: string; status: number };

/**
 * Resolve what someone typed (an email, an account id or a name) to an
 * internal `users.id`.
 *
 *  1. An account id that exists in `users`.
 *  2. An email: the account with that address.
 *  3. A name (`@name` or `name`): the one account whose name is exactly that.
 */
export async function resolveUserIdentifier(
	supabase: SupabaseClient,
	raw: string,
): Promise<ResolveUserResult> {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, error: "Identifier is required", status: 400 };

	const looksLikeUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
	const looksLikeEmail = trimmed.includes("@") && !trimmed.startsWith("@");
	const handle = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;

	if (looksLikeUuid) {
		const { data } = await supabase.from("users").select("id").eq("id", trimmed).maybeSingle();
		if (data?.id) return { ok: true, userId: data.id as string, alreadyExisted: true };
	}

	if (looksLikeEmail) {
		const { data } = await supabase
			.from("users")
			.select("id")
			.ilike("email", emailLikePattern(trimmed))
			.maybeSingle();
		if (data?.id) return { ok: true, userId: data.id as string, alreadyExisted: true };
		return { ok: false, error: "No user with that email — ask them to sign in once first.", status: 404 };
	}

	if (!handle) return { ok: false, error: "Identifier is required", status: 400 };

	// The name goes into a filter expression: strip what would change its meaning.
	// `%` and `*` are wildcards there, so a bare one would match by prefix.
	const safeHandle = handle.replace(/[%*,()\\"]/g, "").trim().slice(0, 64);
	if (!safeHandle) return { ok: false, error: "No account found. Type the email they sign in with.", status: 404 };
	const { data: byUsername } = await supabase
		.from("users")
		.select("id")
		.or(`name.ilike.@${safeHandle},name.ilike.${safeHandle}`)
		.limit(2);
	if (byUsername && byUsername.length === 1) {
		return { ok: true, userId: byUsername[0].id as string, alreadyExisted: true };
	}
	if (byUsername && byUsername.length > 1) {
		return { ok: false, error: "More than one account has that name. Type the email they sign in with.", status: 409 };
	}

	return { ok: false, error: "No account found. Type the email they sign in with.", status: 404 };
}

/**
 * What a share route may show as a collaborator's address: the email when
 * the caller typed it, or when the two already work together (team, or the
 * other person shared something with the caller). An account id or a name
 * must not turn into an address. Load once per request, then call per row.
 */
export async function memberEmailShown(
	supabase: SupabaseClient,
	callerId: string,
): Promise<(targetId: string, email: string | null | undefined, typed?: string | null) => string | null> {
	const { emailVisibleIds, typedThisEmail } = await import("@/lib/experience/member-search");
	const visible = await emailVisibleIds(supabase, callerId);
	return (targetId, email, typed) => {
		if (!email) return null;
		return visible.has(targetId) || typedThisEmail(typed, email) ? email : null;
	};
}
