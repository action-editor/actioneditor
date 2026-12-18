import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	filesForAvatar,
	filesForObject,
	listObjectsForUser,
} from "@/lib/source/vision/queries";
import { getServiceSupabase } from "@/lib/supabase/service";

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const q = request.nextUrl.searchParams;
	const avatarId = q.get("avatarId")?.trim() ?? "";
	const objectId = q.get("objectId")?.trim() ?? "";
	const label = q.get("label")?.trim() ?? "";
	const objects = q.get("objects") === "1";
	const supabase = getServiceSupabase();
	if (objects) {
		return Response.json({
			objects: await listObjectsForUser(supabase, userId),
		});
	}
	if (avatarId) {
		return Response.json({
			files: await filesForAvatar({ supabase, userId, avatarId }),
		});
	}
	if (objectId || label) {
		return Response.json({
			files: await filesForObject({
				supabase,
				userId,
				objectId: objectId || undefined,
				cocoLabel: label || undefined,
			}),
		});
	}
	return Response.json({ error: "avatarId, objectId, label, or objects=1" }, { status: 400 });
}
