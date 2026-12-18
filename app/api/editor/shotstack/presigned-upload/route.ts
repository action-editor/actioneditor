import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { handlePresignedUpload, type PresignedInput, withOutputDestination } from "@/lib/upload/presigned";

/**
 * POST /api/editor/shotstack/presigned-upload
 *
 * App-surface mirror of the GHL presigned upload route.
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
