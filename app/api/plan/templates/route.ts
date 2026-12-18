import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/plan/templates
 *
 * The template picker for the open `/plan/<slug>` page: `{ id, name }` of the
 * signed-in caller's own templates. A visitor without a session gets an empty
 * list; nobody gets another account's template names.
 */
export async function GET(request: AppRequest) {
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json([]);
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("shotstack_templates")
		.select("id, name, updated_at")
		.eq("user_id", userId)
		.order("updated_at", { ascending: false });

	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json(
		(data ?? []).map((t) => ({ id: t.id, name: t.name })),
	);
}
