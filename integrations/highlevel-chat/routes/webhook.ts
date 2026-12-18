import type { AppRequest } from "@/src/web/http";
import { GHL_SIGNATURE_HEADER } from "@/lib/ghl/webhook-signature";
import { handleMessageWebhook } from "../webhook";

/**
 * POST /api/highlevel-chat/webhook
 *
 * The delivery URL of this site's HighLevel conversation provider: messages
 * the team sends through it (`ProviderOutboundMessage`). Message events that
 * arrive on the app's own webhook (/api/ghl/webhooks) are handed to the same
 * handler. Only bodies HighLevel signed are read.
 */
export async function POST(request: AppRequest) {
	const raw = await request.text();
	const result = await handleMessageWebhook(raw, request.headers.get(GHL_SIGNATURE_HEADER));
	return Response.json(result.body, { status: result.status });
}
