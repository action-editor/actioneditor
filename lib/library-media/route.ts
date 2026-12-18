import type { AppRequest } from "@/src/web/http";
import { ensureAccountLibraryId } from "@/lib/account/library";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Route params for the caller's own library, for the /api/library/media
 * routes: the signed-in user (session cookie, or the standalone recorder's
 * token) and their library id under the `projectId` name the media handlers
 * take. A Response means the caller is not signed in.
 */
export async function libraryRouteParams<T extends object = object>(
	request: AppRequest,
	extra?: Promise<T>,
): Promise<{ params: Promise<{ projectId: string } & T> } | Response> {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const projectId = await ensureAccountLibraryId(getServiceSupabase(), userId);
	const rest = (extra ? await extra : {}) as T;
	return { params: Promise.resolve({ ...rest, projectId }) };
}
