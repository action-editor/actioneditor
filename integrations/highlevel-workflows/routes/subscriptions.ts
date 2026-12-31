import type { AppRequest } from "@/src/web/http";
import { siteName } from "@/lib/site/name";
import { getServiceSupabase } from "@/lib/supabase/service";
import { noteRefusedCall, proveCall, refusalReason } from "../auth";
import { triggerDef } from "../catalog";
import { parseSubscriptionChange } from "../logic";
import { applySubscriptionChange } from "../store";

/**
 * POST /api/highlevel-workflows/subscriptions
 *
 * Every trigger's subscription URL: HighLevel posts here when a trigger is
 * added to a workflow, changed or removed (eventType CREATED, UPDATED,
 * DELETED). Read only with the X-AE-Workflow-Secret header (../auth.ts):
 * HighLevel's signature alone is refused, since it names no app. A trigger is
 * kept only when it is one of ours (catalog.ts) and its location is one this
 * site is connected to with workflows on (../store.ts applySubscriptionChange).
 */
export async function POST(request: AppRequest) {
	const raw = await request.text();
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		body = null;
	}
	if (!proveCall(request.headers)) {
		const named = (body as { triggerData?: { key?: unknown } } | null)?.triggerData?.key;
		const key = typeof named === "string" ? named.slice(0, 80) : "";
		await noteRefusedCall("trigger", key, body, request.headers, null, [], refusalReason(request.headers, raw));
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	if (body === null) return Response.json({ error: "Invalid JSON" }, { status: 400 });
	const change = parseSubscriptionChange(body);
	if (!change) return Response.json({ error: "Not a trigger subscription" }, { status: 400 });
	if (change.eventType !== "DELETED" && !triggerDef(change.triggerKey)) {
		return Response.json({ error: `No trigger ${change.triggerKey.slice(0, 80)}.` }, { status: 404 });
	}
	const action = await applySubscriptionChange(getServiceSupabase(), change);
	if (action === "refused") {
		return Response.json({ error: `${siteName()} is not connected to this location, or workflows are not turned on for it.` }, { status: 409 });
	}
	return Response.json({ received: true, action });
}
