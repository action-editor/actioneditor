import type { AppRequest } from "@/src/web/http";
import { getInternalUserForGhl } from "@/lib/ghl/shotstack-auth";
import { handlePresignedUpload, type PresignedInput, withOutputDestination } from "@/lib/upload/presigned";
import { refuseUnstampedWorkflowUpload } from "@/lib/storage/workflow-save";

/**
 * POST /api/ghl/shotstack/presigned-upload
 *
 * Returns a Supabase signed upload URL so the browser can PUT the file
 * directly to storage — no large blobs through Vercel.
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

	const locationId = body.locationId || null;
	const companyId = body.companyId || null;
	const auth = await getInternalUserForGhl(request, { locationId, companyId });
	if (!auth.ok) return auth.response;

	// The person's own output destination comes first (lib/storage/output-destination.ts).
	return withOutputDestination(body, auth.internalUserId, () => handlePresignedUpload(body, auth));
}
