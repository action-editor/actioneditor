import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { MAX_TYPED_ACCOUNTS, readTypedAccount, type TypedAccount } from "@/lib/social/typed-accounts";
import { socialAccountsChanged } from "@/lib/social/accounts-changed";
import { saveTypedAccounts } from "@/lib/social/typed-accounts-store";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/social-connections/typed { accounts: { text, platform? }[] } → { saved: { platform, handle }[] }
 *
 * Adds social accounts by profile address, or by handle and platform, for a person with no posting
 * service. Nothing can post to them. All are kept or none: the answer to a list with a wrong entry
 * is 400. They are listed by GET /api/social-connections?typed=1 and removed by its DELETE.
 */
export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { accounts?: unknown } | null;
	const sent = body?.accounts;
	if (!Array.isArray(sent) || sent.length === 0 || sent.length > MAX_TYPED_ACCOUNTS) {
		return Response.json({ error: `accounts must be a list of 1 to ${MAX_TYPED_ACCOUNTS}` }, { status: 400 });
	}
	const accounts: TypedAccount[] = [];
	for (const entry of sent as Array<{ text?: unknown; platform?: unknown } | null>) {
		const read = readTypedAccount(typeof entry?.text === "string" ? entry.text : "", typeof entry?.platform === "string" ? entry.platform : null);
		if (!read.ok) return Response.json({ error: "One of the accounts could not be read.", problem: read.problem }, { status: 400 });
		accounts.push({ platform: read.platform, handle: read.handle, profileUrl: read.profileUrl });
	}
	try {
		const supabase = getServiceSupabase();
		await saveTypedAccounts(supabase, userId, accounts);
		await socialAccountsChanged(supabase, userId);
	} catch (err) {
		console.error("[typed-accounts] save failed", err instanceof Error ? err.message : err);
		return Response.json({ error: "Could not save your accounts." }, { status: 500 });
	}
	return Response.json({ saved: accounts.map(({ platform, handle }) => ({ platform, handle })) });
}
