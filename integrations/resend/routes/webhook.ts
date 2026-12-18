import { handleEmailDeliveryReport } from "@/lib/email/delivery";
import { deliveryReportFromResendEvent, verifyResendWebhook } from "../webhook";
import { applyStoredSettings } from "@/lib/settings/store";

/**
 * POST /api/resend/webhook: Resend tells us what became of an email.
 *
 * Four events are reports (bounced, suppressed, complained, failed); the core decides what they
 * mean (lib/email/delivery.ts). Today only a seat email's does: its seat may open again and the
 * team's owner is told (lib/team/seat-bounce.ts). Everything else is answered 200 and ignored, so
 * Resend does not retry it.
 *
 * Refused unless signed with RESEND_WEBHOOK_SECRET, the signing secret on the
 * webhook's page in Resend. Unset, every request is refused.
 */
export async function POST(request: Request): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const payload = await request.text();
	const verified = verifyResendWebhook({
		payload,
		id: request.headers.get("svix-id"),
		timestamp: request.headers.get("svix-timestamp"),
		signature: request.headers.get("svix-signature"),
		secret: process.env.RESEND_WEBHOOK_SECRET,
	});
	if (!verified) return Response.json({ error: "Invalid signature" }, { status: 401 });

	let event: unknown;
	try {
		event = JSON.parse(payload);
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const report = deliveryReportFromResendEvent(event);
	if (!report) return Response.json({ ok: true, handled: false });

	try {
		const result = await handleEmailDeliveryReport(report);
		return Response.json({ ok: true, ...result });
	} catch (err) {
		// A 500 has Resend send the event again.
		console.error("[resend-webhook] delivery report failed:", err);
		return Response.json({ error: "Could not apply the report" }, { status: 500 });
	}
}
