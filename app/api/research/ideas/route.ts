import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { changeIdea } from "@/lib/business/plan-store";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * One of the person's own content ideas (lib/business/plan-store.ts).
 *
 * PATCH { id, vote?: 1 | 0 | -1, used?: true } → { ok: true }; 404 when it is not theirs
 */
export async function PATCH(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { id?: unknown; vote?: unknown; used?: unknown } | null;
	const vote = body?.vote === 1 || body?.vote === 0 || body?.vote === -1 ? body.vote : undefined;
	const used = body?.used === true ? true : undefined;
	if (typeof body?.id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.id) || (vote === undefined && !used)) return Response.json({ error: "Not a valid change." }, { status: 400 });
	const ok = await changeIdea(getServiceSupabase(), userId, body.id, { vote, used });
	return ok ? Response.json({ ok }) : Response.json({ error: "No such idea." }, { status: 404 });
}
