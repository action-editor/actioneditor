import { cache } from "react";
import { cookies } from "@/src/web/request";
import { getAppExperienceName } from "@/lib/site/account-pages";
import { isAppAdmin } from "@/lib/auth/admin";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";

export type ExperienceContext = {
	experienceName: string;
	internalUserId: string;
	displayName: string;
	/** The account's sign-in email, shown in the account menu so a person can tell which account this is. */
	email: string | null;
	/** An app admin (ADMIN_EMAILS, lib/auth/admin.ts). */
	isAdmin: boolean;
};

/**
 * Thrown when the request carries no valid session cookie. The app layout
 * catches it and sends the visitor to sign in (or to the guest editor).
 */
export class SessionUnavailableError extends Error {
	constructor(message?: string) {
		super(message ?? "Not signed in");
		this.name = "SessionUnavailableError";
	}
}

/** The signed session cookie is the whole session: it names the `users` row. */
async function loadExperienceContext(): Promise<ExperienceContext> {
	const jar = await cookies();
	const internalUserId = readSessionCookie(jar.get(SESSION_COOKIE)?.value);
	if (!internalUserId) throw new SessionUnavailableError();

	const { data: user } = await getServiceSupabase()
		.from("users")
		.select("id, name, email")
		.eq("id", internalUserId)
		.maybeSingle();
	if (!user) throw new SessionUnavailableError("The signed-in account no longer exists");

	return {
		experienceName: getAppExperienceName(),
		internalUserId: user.id as string,
		displayName: (user.name as string)?.trim() || "Member",
		email: (user.email as string | null)?.trim() || null,
		isAdmin: isAppAdmin(user as { email?: string | null }),
	};
}

const loadExperienceContextOnce = cache(loadExperienceContext);

/** The signed-in person's context for an app page. Deduped per request (layout + pages). */
export function requireExperienceContext(): Promise<ExperienceContext> {
	return loadExperienceContextOnce();
}
