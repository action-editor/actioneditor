import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { isReach, readWebsite } from "@/lib/business/profile";
import { businessState, type ProfileChange, saveProfile } from "@/lib/business/store";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The person's business: website, industries, reach and places (lib/business).
 *
 * GET → BusinessState
 * PUT { website?: string, industries?: string[], reach?: Reach | null, places?: string[] } → BusinessState;
 *     an empty website removes it, one that is not a public address is 400 with problem "website"
 */
export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	return Response.json(await businessState(getServiceSupabase(), userId));
}

const list = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 100 && value.every((v) => typeof v === "string" && v.length <= 200);

export async function PUT(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body !== "object") return Response.json({ error: "Nothing to save" }, { status: 400 });
	const change: ProfileChange = {};
	if (typeof body.website === "string") {
		change.website = body.website.trim() ? readWebsite(body.website) : null;
		if (body.website.trim() && !change.website) return Response.json({ error: "That is not a website address.", problem: "website" }, { status: 400 });
	}
	if (list(body.industries)) change.industries = body.industries;
	if (list(body.places)) change.places = body.places;
	if (body.reach === null || isReach(body.reach)) change.reach = body.reach;
	if (Object.keys(change).length === 0) return Response.json({ error: "Nothing to save" }, { status: 400 });
	const db = getServiceSupabase();
	await saveProfile(db, userId, change);
	return Response.json(await businessState(db, userId));
}
