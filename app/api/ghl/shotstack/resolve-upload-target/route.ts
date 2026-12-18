import type { AppRequest } from "@/src/web/http";
import { getInternalUserForGhl } from "@/lib/ghl/shotstack-auth";
import { handlePresignedUpload, type PresignedInput, withOutputDestination } from "@/lib/upload/presigned";

/**
 * POST /api/ghl/shotstack/resolve-upload-target
 *
 * Where the browser uploads an export itself, so large files never pass
 * through a function: the person's own output destination when they set one,
 * else the account's stores in order (lib/storage/account). By default that is
 * HighLevel (the location this Custom Page runs in, a location of the
 * account's own, else its folder in the shared one) through this site's
 * upload relay (a signed ticket; the location's token is never answered:
 * integrations/highlevel/upload-relay.ts), then a Supabase signed URL.
 */
export async function POST(request: AppRequest) {
	let body: PresignedInput & { locationId?: string; companyId?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const locationId = body.locationId || null;
	const companyId = body.companyId || null;
	const auth = await getInternalUserForGhl(request, { locationId, companyId });
	if (!auth.ok) return auth.response;

	// The person's own output destination comes first (lib/storage/output-destination.ts).
	return withOutputDestination(body, auth.internalUserId, () => handlePresignedUpload(body, auth));
}
