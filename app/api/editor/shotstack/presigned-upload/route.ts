import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { handlePresignedUpload, type PresignedInput, withOutputDestination } from "@/lib/upload/presigned";
import { refuseUnstampedWorkflowUpload } from "@/lib/storage/workflow-save";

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

	// A HighLevel workflow machine's page sends its job's save stamp with every upload; one without is refused (lib/storage/workflow-save.ts).
	const unstamped = refuseUnstampedWorkflowUpload(request, body?.workflow_save);
	if (unstamped) return unstamped;

	// The caller is the cookie's user; an `experienceId` older tabs still send
	// is ignored (lib/experience/app.ts).
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;

	// The person's own output destination comes first (lib/storage/output-destination.ts).
	return withOutputDestination(body, auth.internalUserId, () => handlePresignedUpload(body, auth));
}
