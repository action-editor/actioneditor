import type { AppRequest } from "@/src/web/http";
import { OwnKeyProviderError } from "@/lib/llm/own-keys/provider";
import { type SiteAiChange, SiteAiError, saveSiteAi, siteAiSettings } from "@/lib/site-ai";
import { type SiteApifyChange, saveSiteApify, siteApifySettings } from "@/lib/site-ai/apify";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { getServiceSupabase } from "@/lib/supabase/service";

type Db = ReturnType<typeof getServiceSupabase>;
const settings = async (db: Db) => {
	const [claude, apify] = await Promise.all([siteAiSettings(db), siteApifySettings(db)]);
	return { ...claude, apify };
};

const CLAUDE: Record<keyof SiteAiChange, string> = { key: "string", model: "string", profilesOn: "boolean", accountsOn: "boolean", plansOn: "boolean", freePlansOn: "boolean", monthlyLimit: "number" };
const APIFY: Record<keyof SiteApifyChange, string> = { key: "string", on: "boolean", limit: "number" };

/**
 * The site's own Claude and Apify keys and what each may be used for, for the site's owner (lib/site-ai).
 *
 * GET → SiteAiSettings & { apify: SiteApifySettings }: never a key, only its last four characters
 * PUT { key?: string | null, model?, profilesOn?, accountsOn?, plansOn?, freePlansOn?, monthlyLimit? } or
 *     { apify: { key?: string | null, on?, limit? } } → the same; a new key is tried with its service
 *     before it is kept, null removes it and turns its uses off
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	return Response.json(await settings(getServiceSupabase()));
}

export async function PUT(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const apify = body?.apify as Record<string, unknown> | undefined;
	const of = apify === undefined ? CLAUDE : APIFY;
	const change = apify === undefined ? body : apify;
	if (!change || typeof change !== "object" || !Object.entries(of).every(([name, type]) => change[name] === undefined || typeof change[name] === type || (name === "key" && change.key === null))) {
		return Response.json({ error: "Not a valid change." }, { status: 400 });
	}
	const db = getServiceSupabase();
	try {
		await (apify === undefined ? saveSiteAi(db, owner.userId, change as SiteAiChange) : saveSiteApify(db, owner.userId, change as SiteApifyChange));
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: err.message }, { status: err.status });
		if (err instanceof OwnKeyProviderError) return Response.json({ error: err.message }, { status: err.kind === "key_refused" ? 400 : 502 });
		throw err;
	}
	return Response.json(await settings(db));
}
