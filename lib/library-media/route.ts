import type { AppRequest } from "@/src/web/http";
import { ensureAccountLibraryId } from "@/lib/account/library";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Route params for the caller's own library, for the /api/library/media
 * routes: the signed-in user (session cookie) and their library id under the
 * `projectId` name the media handlers take. A Response means the caller is not
 * signed in. `recorderLink`: a recorder link counts too, on the one route that
 * files its take (lib/recorder/request-user.ts).
 */
export async function libraryRouteParams<T extends object = object>(
	request: AppRequest,
	extra?: Promise<T>,
	opts: { recorderLink?: boolean } = {},
): Promise<{ params: Promise<{ projectId: string } & T> } | Response> {
	const userId = opts.recorderLink ? await resolveRecorderRequestUser(request) : await getCookieUserId();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const projectId = await ensureAccountLibraryId(getServiceSupabase(), userId);
	const rest = (extra ? await extra : {}) as T;
	return { params: Promise.resolve({ ...rest, projectId }) };
}
