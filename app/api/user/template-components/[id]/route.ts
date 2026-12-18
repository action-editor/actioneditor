import { compactKind, getComponent } from "@/lib/template/components/db";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

export async function GET(
	request: Request,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const { id } = await params;
	const includeEdit = new URL(request.url).searchParams.get("includeEdit") === "true";
	const row = await getComponent(getServiceSupabase(), id, userId);
	if (!row) return Response.json({ error: "Not found" }, { status: 404 });
	return Response.json({
		id: row.id,
		kindSlug: row.kind_slug,
		ratio: row.ratio,
		width: row.width,
		height: row.height,
		zones: row.zones,
		durationSeconds: row.duration_seconds,
		isBuiltin: row.is_builtin,
		kind: row.kind ? compactKind(row.kind) : undefined,
		...(includeEdit ? { edit: row.edit } : {}),
	});
}
