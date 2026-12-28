import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { searchPlaces } from "@/lib/business/store";
import { getServiceSupabase } from "@/lib/supabase/service";

/** GET ?q=austin → { places: { id, label }[] }: cities, states and countries whose name begins with what is typed. */
export async function GET(request: AppRequest) {
	if (!(await getCookieUserId())) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const q = new URL(request.url).searchParams.get("q") ?? "";
	return Response.json({ places: await searchPlaces(getServiceSupabase(), q.slice(0, 100)) });
}
