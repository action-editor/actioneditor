import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { handleConfirmUpload, type ConfirmInput } from "@/lib/upload/presigned";
import { refuseUnstampedWorkflowUpload } from "@/lib/storage/workflow-save";

/**
 * POST /api/editor/shotstack/confirm-upload
 *
 * App-surface mirror of the GHL confirm upload route: records the render once
 * the tab has uploaded it where presigned-upload said (an account store's
 * address, the person's own destination, or HighLevel through our relay).
 * There is no Supabase upload to copy any more,
 * so the server copies nothing:
 * copying the browser's `file_url` here also used to put a second copy of a
 * file in the person's own folder into HighLevel.
 */
export async function POST(request: AppRequest) {
	let body: ConfirmInput;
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

	return handleConfirmUpload(body, auth);
}
