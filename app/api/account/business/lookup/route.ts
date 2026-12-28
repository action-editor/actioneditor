import { getCookieUserId } from "@/lib/auth/user-cookie";
import { lookUpBusiness } from "@/lib/business/lookup";
import { businessState, mayLookUp, profilePages } from "@/lib/business/store";
import { OwnKeyProviderError } from "@/lib/llm/own-keys/provider";
import { SiteAiError } from "@/lib/site-ai";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST → BusinessState: Claude works out the person's industries, reach and places from their
 * website and social profiles, on the site's key, and they are kept. It takes up to a minute or two.
 */
export async function POST() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const db = getServiceSupabase();
	if (!(await mayLookUp(db, userId))) return Response.json({ error: "This is not available right now." }, { status: 409 });
	try {
		await lookUpBusiness(db, userId, await profilePages(db, userId));
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: err.message }, { status: err.status });
		// The site's key, not the person's: what Anthropic said about it is for the log.
		console.warn("[business] lookup failed:", err instanceof Error ? err.message : err);
		return Response.json({ error: "The lookup did not finish." }, { status: err instanceof OwnKeyProviderError ? 502 : 500 });
	}
	return Response.json(await businessState(db, userId));
}
