import type { AppRequest } from "@/src/web/http";
import { proveCall } from "../auth";
import { handleDynamicRequest, handleOptionsRequest } from "../options";

/**
 * /api/highlevel-workflows/options: the lists in a step or a trigger, as the location's account sees them.
 *
 *   POST ?action=<key>   all lists of a step, for HighLevel's field type "Dynamic": `{ inputs: [{ section, fields }] }`
 *   POST ?trigger=<key>  those of a trigger, for its filter type "Dynamic": `{ filters }`
 *   GET or POST ?source=<source>  one list: `{ options }`
 *
 * The location comes from a POST body's extras, which HighLevel sends for the type "Dynamic" alone, or from the
 * address (`&locationId=`). Answers only with the X-AE-Workflow-Secret header: the address is not part of what
 * HighLevel signs, so a signature could never say which location was meant.
 */
async function handle(request: AppRequest, body: Record<string, unknown>) {
	if (!proveCall(request.headers)) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const params = request.nextUrl.searchParams;
	const extras = (body.extras && typeof body.extras === "object" ? body.extras : {}) as Record<string, unknown>;
	const pick = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
	const locationId = pick(params.get("locationId")) ?? pick(extras.locationId) ?? pick(body.locationId);
	const contactId = pick(params.get("contactId")) ?? pick(extras.contactId);
	const kind = (["action", "trigger"] as const).find((k) => params.has(k));
	const result = kind
		? await handleDynamicRequest(kind, params.get(kind) ?? "", locationId, contactId)
		: await handleOptionsRequest(params.get("source") ?? "", locationId, contactId);
	return Response.json(result.body, { status: result.status });
}

export async function GET(request: AppRequest) {
	return handle(request, {});
}

export async function POST(request: AppRequest) {
	let body: unknown = {};
	try {
		body = JSON.parse(await request.text());
	} catch {
		// Not JSON: the location must be in the address.
	}
	return handle(request, body && typeof body === "object" ? (body as Record<string, unknown>) : {});
}
