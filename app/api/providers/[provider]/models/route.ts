import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { handleProviderModels } from "@/lib/generators/provider-http";

/**
 * What the signed-in person's own AI account can make, as the form the generate panel draws.
 *
 * GET → { models: ProviderModel[] }
 *
 * The first-party session cookie only. 409 `not_connected` when they have no key for it.
 * The work is in lib/generators/provider-http.ts.
 */

async function sessionUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function GET(_request: Request, { params }: { params: Promise<{ provider: string }> }) {
	const { provider } = await params;
	return handleProviderModels(provider, await sessionUser());
}
