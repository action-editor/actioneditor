import type { AppRequest } from "@/src/web/http";
import { WORKFLOW_HOUSE } from "@/lib/fleet/workflow-stamp";
import { reportSiteKeys } from "../keys";
import { proveCall } from "../auth";

/**
 * POST /api/highlevel-workflows/keys, body { locationId, companyId? }
 *
 * Settings → Keys on the site a HighLevel app is installed on asks this site, the scope's own
 * Action Editor site (W6), which keys it keeps for that location's workflows.
 * Proven with the workflow secret only; the answer is
 * { backends } with hints and statuses, never a key.
 */
export async function POST(request: AppRequest) {
	if (!proveCall(request.headers)) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	let body: { locationId?: unknown; companyId?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const locationId = typeof body.locationId === "string" && /^[A-Za-z0-9]{1,64}$/.test(body.locationId) ? body.locationId : null;
	const companyId = typeof body.companyId === "string" && /^[A-Za-z0-9]{1,64}$/.test(body.companyId) && body.companyId !== WORKFLOW_HOUSE ? body.companyId : null;
	if (!locationId) return Response.json({ error: "locationId is required" }, { status: 400 });
	try {
		return Response.json({ backends: await reportSiteKeys(locationId, companyId) }, { headers: { "Cache-Control": "no-store" } });
	} catch {
		return Response.json({ error: "The keys could not be read." }, { status: 500 });
	}
}
