import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { handleProviderBrowse } from "@/lib/generators/provider-http";

/**
 * One list out of the signed-in person's own AI account (HeyGen, Higgsfield), read with their key.
 *
 * GET ?kind=&cursor=&parentId=&q=&limit= → { items, nextCursor? }
 *
 * The first-party session cookie only. 409 `not_connected` when they have no key for it. A tile's
 * picture is the vendor's own short-lived https address: the page shows it and never stores it.
 * The work is in lib/generators/provider-http.ts.
 */

async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function GET(request: Request, { params }: { params: Promise<{ provider: string }> }) {
	const { provider } = await params;
	return handleProviderBrowse(request, provider, await sessionUser());
}
