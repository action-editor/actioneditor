import { createServerFn } from "@tanstack/react-start";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { cookies } from "@/src/web/request";

/**
 * Who the signed `ae_session` cookie names, or null. The worker pages
 * (/worker, /live) run only for the account /worker/authorize set that cookie
 * for; nothing in the address can stand in for it.
 */
export const getWorkerSessionUser = createServerFn({ method: "GET" }).handler(async () => {
	const cookieStore = await cookies();
	return { userId: readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value) };
});
