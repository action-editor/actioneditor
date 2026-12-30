import type { AppRequest } from "@/src/web/http";
import { pickAccounts, pickedAccounts, readPicked, unpickAccount } from "@/lib/business/picked-accounts";
import type { Where } from "@/lib/business/post-numbers";
import { SiteAiError } from "@/lib/site-ai";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The accounts every plan in an industry and area looks at first, for the site's owner
 * (lib/business/picked-accounts.ts). `area`: "world" or a place's id.
 *
 * GET    ?industry=&area=         → PickedAccounts
 * PUT    { industry, area, typed } → the same and { refused }: the lines that hold no profile's address
 * POST   { industry, area }        → the same and { failed }, after reading the newest posts of those that are due
 *                                    with the owner's own Apify key; takes up to a few minutes
 * DELETE { industry, area, id }    → the same, without that one
 */
const valid = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9/-]{1,200}$/.test(value);

/** What the owner asked, answered with what there is after it. */
async function answer(request: AppRequest, asked: { industry?: unknown; area?: unknown } | null, work?: (db: ReturnType<typeof getServiceSupabase>, userId: string, where: Where) => Promise<Record<string, unknown>>): Promise<Response> {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const { industry, area } = asked ?? {};
	if (!valid(industry) || !valid(area)) return Response.json({ error: "Pick an industry and an area." }, { status: 400 });
	const db = getServiceSupabase();
	const where = { industry, area };
	try {
		const done = await work?.(db, owner.userId, where);
		return Response.json({ ...(await pickedAccounts(db, owner.userId, where)), ...done });
	} catch (err) {
		if (err instanceof SiteAiError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}
}
const bodyOf = async (request: AppRequest) => (await request.json().catch(() => null)) as { industry?: unknown; area?: unknown; typed?: unknown; id?: unknown } | null;

export async function GET(request: AppRequest) {
	const q = new URL(request.url).searchParams;
	return answer(request, { industry: q.get("industry"), area: q.get("area") });
}

export async function PUT(request: AppRequest) {
	const body = await bodyOf(request);
	return answer(request, body, async (db, _, where) => ({ refused: await pickAccounts(db, where, typeof body?.typed === "string" ? body.typed.slice(0, 40_000) : "") }));
}

export async function POST(request: AppRequest) {
	return answer(request, await bodyOf(request), async (db, userId, where) => ({ failed: await readPicked(db, userId, where) }));
}

export async function DELETE(request: AppRequest) {
	const body = await bodyOf(request);
	if (typeof body?.id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.id)) return Response.json({ error: "Not an account." }, { status: 400 });
	const { id } = body;
	return answer(request, body, async (db) => {
		await unpickAccount(db, id);
		return {};
	});
}
