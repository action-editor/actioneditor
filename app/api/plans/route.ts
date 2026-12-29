import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { announcePlans } from "@/lib/business/plan-mail";
import { chooseEmailed, myPlans } from "@/lib/pages/my-plans-store";
import { getServiceSupabase } from "@/lib/supabase/service";
import { waitUntil } from "@/lib/util/wait-until";

/**
 * The plan pages of the person asking (lib/pages/my-plans-store.ts).
 *
 * GET → MyPlans
 * PUT { emailed: [pageId, …] } → MyPlans: the plans their email updates are about, first to last, five at most
 */
export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	return Response.json(await myPlans(getServiceSupabase(), userId));
}

export async function PUT(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { emailed?: unknown } | null;
	if (!Array.isArray(body?.emailed)) return Response.json({ error: "Say which plans." }, { status: 400 });
	const db = getServiceSupabase();
	const mine = await chooseEmailed(db, userId, body.emailed);
	waitUntil(announcePlans(db, userId));
	return Response.json(mine);
}
