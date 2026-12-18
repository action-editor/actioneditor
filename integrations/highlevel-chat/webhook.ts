import { verifyGhlWebhook } from "@/lib/ghl/webhook-signature";
import { ghlAppId } from "@/lib/ghl/webhook-event";
import { readTeamReply } from "./events";
import { recordTeamReply } from "./service";

/**
 * One HighLevel message webhook, already read as text. The signature proves
 * HighLevel sent it, not that it is about us: a reply is stored only for a
 * contact and conversation a question of ours opened (service.ts), once per
 * message id. A body that names another app is refused.
 */
export async function handleMessageWebhook(
	raw: string,
	signature: string | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
	if (!verifyGhlWebhook(raw, signature)) {
		console.warn("[highlevel-chat] refused: missing or bad X-GHL-Signature");
		return { status: 401, body: { error: "Invalid signature" } };
	}
	let payload: unknown;
	try {
		payload = JSON.parse(raw);
	} catch {
		return { status: 400, body: { error: "Invalid JSON" } };
	}
	const appId = (payload as { appId?: unknown } | null)?.appId;
	if (typeof appId === "string" && appId.trim() && appId.trim() !== ghlAppId()) {
		return { status: 403, body: { error: "event is for another HighLevel app" } };
	}
	const reply = readTeamReply(payload);
	if (!reply) return { status: 200, body: { received: true, action: "ignored" } };
	const action = await recordTeamReply(reply);
	return { status: 200, body: { received: true, action } };
}
