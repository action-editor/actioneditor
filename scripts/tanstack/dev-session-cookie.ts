/**
 * Prints an `ae_session` cookie value for one account, signed with this
 * machine's GHL_SHARED_SECRET, so a local server can be opened signed in
 * without the email-code round trip (for scripts/tanstack/smoke.mjs).
 *
 *   pnpm exec dotenv -e .env.local -- tsx scripts/tanstack/dev-session-cookie.ts someone@example.com
 *
 * It only reads the account's id. The cookie is as good as that account's
 * sign-in wherever the same secret is used: keep it out of logs and commits.
 */
import { SESSION_COOKIE, signSessionCookie } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";

async function main() {
	const email = process.argv[2]?.trim().toLowerCase();
	if (!email) {
		console.error("usage: dev-session-cookie.ts <email>");
		process.exit(2);
	}
	const { data: user, error } = await getServiceSupabase().from("users").select("id").eq("email", email).maybeSingle();
	if (error || !user?.id) {
		console.error(error?.message ?? `No account with the email ${email}`);
		process.exit(1);
	}
	process.stdout.write(`${SESSION_COOKIE}=${signSessionCookie(user.id as string)}`);
}

void main();
