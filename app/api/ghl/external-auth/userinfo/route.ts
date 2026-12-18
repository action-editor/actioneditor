import { createClient } from "@supabase/supabase-js";
import type { AppRequest } from "@/src/web/http";
import { getUserIdFromBearer } from "@/lib/ghl/external-auth";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";

/**
 * GET /api/ghl/external-auth/userinfo
 *
 * GHL calls this after token exchange to get user details.
 * Returns { data: { id, name, email } } matching the field mapping in GHL config.
 */
export async function GET(request: AppRequest) {
	const userId = await getUserIdFromBearer(
		request.headers.get("authorization"),
	);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabaseUrl = process.env.PUBLIC_SUPABASE_URL;
	const supabaseKey = serviceRoleKey();
	if (!supabaseUrl || !supabaseKey) {
		return Response.json({ error: "Server misconfigured" }, { status: 500 });
	}

	const supabase = createClient(supabaseUrl, supabaseKey);
	const { data: user, error } = await supabase
		.from("users")
		.select("id, name, email")
		.eq("id", userId)
		.single();

	if (error || !user) {
		return Response.json({ error: "User not found" }, { status: 404 });
	}

	return Response.json({
		data: {
			id: user.id,
			name: user.name || "Action Editor User",
			email: user.email,
		},
	});
}
