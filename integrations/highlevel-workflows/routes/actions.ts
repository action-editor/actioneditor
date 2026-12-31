import { FORWARDED_HEADER } from "../backends";
import { runUpkeepSoon } from "@/lib/fleet/upkeep";
import type { AppRequest } from "@/src/web/http";
import type { ActionBranch } from "../catalog";
import { handleActionCall } from "../actions";
import { bodyShape, noteRefusedCall, proveCall, refusalReason } from "../auth";
import { highLevelBranchId } from "../logic";

/**
 * POST /api/highlevel-workflows/actions?action=<key>
 *
 * Every action's URL in the marketplace app. HighLevel posts
 * `{ data, extras: { locationId, contactId, workflowId }, meta }`; the answer's
 * fields become the step's variables and `branchId` picks its branch: the id
 * HighLevel gave the branch named Done, Limit reached or Failed (listed in
 * `data.branches`, logic.ts highLevelBranchId). Runs only with the X-AE-Workflow-Secret header
 * (../auth.ts): HighLevel's signature alone is refused, since it names no app. The action then
 * runs only for a location in the body that this site is connected to (../actions.ts).
 */
export async function POST(request: AppRequest) {
	const key = request.nextUrl.searchParams.get("action") ?? "";
	const raw = await request.text();
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		body = null;
	}
	if (!proveCall(request.headers)) {
		await noteRefusedCall("action", key, body, request.headers, null, [], refusalReason(request.headers, raw));
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	if (body === null) return Response.json({ error: "Invalid JSON" }, { status: 400 });
	// A site with nobody else on it still resumes the steps before this one, and charges for them.
	runUpkeepSoon();
	const result = await handleActionCall(key, body, { forwarded: request.headers.get(FORWARDED_HEADER) === "1" });
	const out = result.body as Record<string, unknown>;
	// The portal's "Test your request" gets the sample reply (actions.ts isPortalTest). Any other
	// call without a location says what it did carry: field names only.
	if (result.status === 400) out.received = bodyShape(body);
	if (out && typeof out.branchId === "string") {
		out.branchId = highLevelBranchId(out.branchId as ActionBranch, (body as { data?: unknown } | null)?.data);
	}
	return Response.json(out, { status: result.status });
}
