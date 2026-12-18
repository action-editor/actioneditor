/**
 * Support admin gate: the fleet tools (worker_fleet, worker_rent, worker_rtmp,
 * worker_test, worker_dedicate, worker_cordon, …), livestream_start / stop /
 * speak and the support-only social recovery.
 *
 * The support admin is whoever `LIVESTREAM_ADMIN_EMAIL` names, or, when that
 * is unset, any address in `ADMIN_EMAILS` (lib/auth/admin.ts). Neither set:
 * nobody. There is no built-in address, so a self-hosted install never makes
 * someone else's mailbox its superuser. Either variable may list several
 * addresses, comma separated.
 */

import { adminEmails } from "@/lib/auth/admin";
import { McpToolError, type McpToolContext } from "@/lib/mcp/types";

/** The support admin addresses, lower case. Empty: nobody. */
export function supportAdminEmails(env: NodeJS.ProcessEnv = process.env): Set<string> {
	const own = adminEmails(env.LIVESTREAM_ADMIN_EMAIL);
	return own.size > 0 ? own : adminEmails(env.ADMIN_EMAILS);
}

/**
 * The first support admin address, or "" when none is configured. Prefer
 * {@link isLivestreamAdminEmail}: there may be several.
 */
export function livestreamAdminEmail(): string {
	return [...supportAdminEmails()][0] ?? "";
}

export function isLivestreamAdminEmail(email: string | null | undefined): boolean {
	if (!email) return false;
	const normalized = email.trim().toLowerCase();
	return normalized.length > 0 && supportAdminEmails().has(normalized);
}

export async function loadUserEmail(
	supabase: McpToolContext["supabase"],
	userId: string,
): Promise<string | null> {
	const { data } = await supabase
		.from("users")
		.select("email")
		.eq("id", userId)
		.maybeSingle();
	return (data?.email as string | null) ?? null;
}

export async function isLivestreamAdminUser(
	supabase: McpToolContext["supabase"],
	userId: string,
): Promise<boolean> {
	// Nobody configured: no lookup at all.
	if (supportAdminEmails().size === 0) return false;
	const email = await loadUserEmail(supabase, userId);
	return isLivestreamAdminEmail(email);
}

export async function requireLivestreamAdmin(ctx: McpToolContext): Promise<void> {
	const ok = await isLivestreamAdminUser(ctx.supabase, ctx.userId);
	if (!ok) {
		throw new McpToolError("Livestream is not enabled for this account", 403);
	}
}

export const isSupportAdminEmail = isLivestreamAdminEmail;
export const isSupportAdminUser = isLivestreamAdminUser;

export async function requireSupportAdmin(ctx: McpToolContext): Promise<void> {
	const ok = await isLivestreamAdminUser(ctx.supabase, ctx.userId);
	if (!ok) {
		throw new McpToolError("Fleet ops are not enabled for this account", 403);
	}
}
