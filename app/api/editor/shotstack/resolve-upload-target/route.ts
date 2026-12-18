import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { handlePresignedUpload, type PresignedInput, withOutputDestination } from "@/lib/upload/presigned";

/**
 * POST /api/editor/shotstack/resolve-upload-target
 *
 * Where a signed-in account's browser uploads an export itself, bypassing the
 * function body-size limit and showing real progress: the person's own output
 * destination when they set one, else the account's stores in order
 * (lib/storage/account). By default that is HighLevel (a location of the
 * account's own, else its folder in the shared location) through this site's
 * upload relay (a signed ticket; the location's token is never answered:
 * integrations/highlevel/upload-relay.ts), then a Supabase signed URL.
 */
export async function POST(request: AppRequest) {
	let body: PresignedInput;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	// The caller is the cookie's user; an `experienceId` older tabs still send
	// is ignored (lib/experience/app.ts).
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;

	// The person's own output destination comes first (lib/storage/output-destination.ts).
	return withOutputDestination(body, auth.internalUserId, () => handlePresignedUpload(body, auth));
}
