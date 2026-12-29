import type { AppRequest } from "@/src/web/http";
import { OwnKeyProviderError } from "@/lib/llm/own-keys/provider";
import { type SiteAiChange, SiteAiError, saveSiteAi, siteAiSettings } from "@/lib/site-ai";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The site's own Claude key and what it may be used for, for the site's owner (lib/site-ai).
 *
 * GET → SiteAiSettings: never the key, only its last four characters
 * PUT { key?: string | null, model?, profilesOn?, accountsOn?, plansOn?, freePlansOn?, monthlyLimit? } → SiteAiSettings; a
 *     new key is tried with Anthropic before it is kept, null removes it and turns the uses off
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	return Response.json(await siteAiSettings(getServiceSupabase()));
}

export async function PUT(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const is = (name: string, type: string) => body?.[name] === undefined || typeof body[name] === type;
	if (!body || !(body.key === null || is("key", "string")) || !is("model", "string") || !is("profilesOn", "boolean") || !is("accountsOn", "boolean") || !is("plansOn", "boolean") || !is("freePlansOn", "boolean") || !is("monthlyLimit", "number")) {
		return Response.json({ error: "Not a valid change." }, { status: 400 });
	}
	const db = getServiceSupabase();
	try {
		await saveSiteAi(db, owner.userId, body as SiteAiChange);
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: err.message }, { status: err.status });
		if (err instanceof OwnKeyProviderError) return Response.json({ error: err.message }, { status: err.kind === "key_refused" ? 400 : 502 });
		throw err;
	}
	return Response.json(await siteAiSettings(db));
}
