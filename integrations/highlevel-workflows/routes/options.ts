import type { AppRequest } from "@/src/web/http";
import { proveCall } from "../auth";
import { handleOptionsRequest } from "../options";

/**
 * GET or POST /api/highlevel-workflows/options?source=<source>&locationId=<id>
 *
 * Choices for a dynamic field or filter (templates, pipelines, social_accounts,
 * feeds, voices, folders, saved_calls), as the location's account sees them.
 * The location comes from the address or from a POST body's extras. Answers
 * only with the X-AE-Workflow-Secret header: the address is not part of what
 * HighLevel signs, so a signature could never say which location was meant.
 */
async function handle(request: AppRequest, body: Record<string, unknown>) {
	if (!proveCall(request.headers)) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const params = request.nextUrl.searchParams;
	const extras = (body.extras && typeof body.extras === "object" ? body.extras : {}) as Record<string, unknown>;
	const pick = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
	const result = await handleOptionsRequest(
		params.get("source") ?? "",
		pick(params.get("locationId")) ?? pick(extras.locationId) ?? pick(body.locationId),
		pick(params.get("contactId")) ?? pick(extras.contactId),
	);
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
