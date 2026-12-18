import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { isAppAdmin, isInstallOwner } from "@/lib/auth/admin";
import { readPersonSession } from "@/lib/auth/person-session";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The signed-in account for an app API route or server action: the signed
 * session cookie names the `users` row, and the row must still exist.
 */
async function sessionUser(cookieValue: string | undefined): Promise<{ id: string; isAdmin: boolean } | null> {
	const internalUserId = readSessionCookie(cookieValue);
	if (!internalUserId) return null;
	const { data: user } = await getServiceSupabase()
		.from("users")
		.select("id, email")
		.eq("id", internalUserId)
		.maybeSingle();
	if (!user) return null;
	return {
		id: user.id as string,
		isAdmin: isAppAdmin(user as { email?: string | null }),
	};
}

/** For app API routes: the account, or a 401 to return. */
export async function getSessionUserForRequest(
	request: AppRequest,
): Promise<{ ok: true; internalUserId: string; isAdmin: boolean } | { ok: false; response: Response }> {
	const user = await sessionUser(request.cookies.get(SESSION_COOKIE)?.value);
	if (!user) return { ok: false, response: Response.json({ error: "Unauthorized" }, { status: 401 }) };
	return { ok: true, internalUserId: user.id, isAdmin: user.isAdmin };
}

/**
 * The signed-in account when it is the install's owner (an `ADMIN_EMAILS`
 * address), else null. For the setup page and its actions. The owner's own
 * sign-in only: a worker box running a job for the owner's account is not the
 * owner (lib/auth/person-session.ts).
 */
export async function getSessionOwner(): Promise<{ internalUserId: string } | null> {
	const internalUserId = readPersonSession((await cookies()).get(SESSION_COOKIE)?.value);
	if (!internalUserId) return null;
	const { data: user } = await getServiceSupabase().from("users").select("id, email").eq("id", internalUserId).maybeSingle();
	if (!user || !isInstallOwner(user as { email?: string | null })) return null;
	return { internalUserId: user.id as string };
}

/** For server actions: the account, or throws "Unauthorized". */
export async function requireSessionActionUser(): Promise<{ internalUserId: string }> {
	const user = await sessionUser((await cookies()).get(SESSION_COOKIE)?.value);
	if (!user) throw new Error("Unauthorized");
	return { internalUserId: user.id };
}
