import type { AppRequest } from "@/src/web/http";
import { getInternalUserForGhl } from "@/lib/ghl/shotstack-auth";
import { handleConfirmUpload, type ConfirmInput } from "@/lib/upload/presigned";
import { refuseUnstampedWorkflowUpload } from "@/lib/storage/workflow-save";

/**
 * POST /api/ghl/shotstack/confirm-upload
 *
 * Called after the browser has uploaded the render where presigned-upload
 * said (an account store's address, the person's own destination, or
 * HighLevel through our relay). Registers the render in the DB.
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

	const locationId = body.locationId || null;
	const companyId = body.companyId || null;
	const auth = await getInternalUserForGhl(request, { locationId, companyId });
	if (!auth.ok) return auth.response;

	return handleConfirmUpload(body, auth);
}
