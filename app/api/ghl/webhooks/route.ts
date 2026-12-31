import { createClient } from "@supabase/supabase-js";
import type { AppRequest } from "@/src/web/http";
import { sanitizeLocationId } from "@/lib/ghl";
import { type AgencyConnection, connectAgencyLocations, notConnectedHere } from "@/lib/ghl/installed-locations";
import { isPlaceholderGhlToken } from "@/lib/ghl/location-activation";
import { checkGhlWebhookEvent, firstSightOfGhlWebhook, ghlAppId } from "@/lib/ghl/webhook-event";
import { GHL_SIGNATURE_HEADER, verifyGhlWebhook } from "@/lib/ghl/webhook-signature";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";
import { waitUntil } from "@/lib/util/wait-until";
import { handleMessageWebhook, isMessageEvent } from "@/integrations/highlevel-chat";

function getSupabase() {
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = serviceRoleKey();
	if (!url || !key) throw new Error("Supabase not configured");
	return createClient(url, key);
}

/**
 * An uninstalled location's or agency's own workflow machines are cancelled with its own keys
 * (integrations/highlevel-workflows forgetWorkflowInstall). The providers can take a while to
 * answer, so this goes on after the reply; it never fails the webhook, and what a provider did not
 * confirm closed is left marked for the job upkeep to finish.
 */
function closeWorkflowBackends(supabase: ReturnType<typeof getSupabase>, scope: { scope: "company" | "location"; id: string }): void {
	waitUntil(
		import("@/integrations/highlevel-workflows")
			.then((m) => m.forgetWorkflowInstall(supabase, scope))
			.then((out) => {
				if (out.kept.length > 0) console.warn(`[ghl-webhook] ${scope.scope} ${scope.id}: not confirmed closed yet: ${out.kept.join(", ")}`);
			})
			.catch((e) => console.warn("[ghl-webhook] workflow backends not closed:", e)),
	);
}

/**
 * Connect a location the app was just installed on, when its agency's own install stands here with a token that
 * works. Otherwise nothing is written: the install's sign-in brings the location's token (app/api/ghl/auth/callback).
 */
async function connectInstalledLocation(supabase: ReturnType<typeof getSupabase>, companyId: string, locationId: string): Promise<void> {
	try {
		const { data: conn, error } = await supabase
			.from("ghl_connections")
			.select("id, user_id, company_id, access_token")
			.eq("company_id", companyId)
			.eq("user_type", "Company")
			.is("revoked_at", null)
			.gt("token_expires_at", new Date().toISOString())
			.maybeSingle();
		if (error) throw new Error(error.message);
		if (!conn || isPlaceholderGhlToken(conn.access_token)) return;
		const [result] = await connectAgencyLocations(supabase, conn as AgencyConnection, await notConnectedHere(supabase, [{ id: locationId }]), { keep: "all" });
		if (result && !result.ok) throw new Error(result.error);
	} catch (e) {
		console.warn(`[ghl-webhook] location ${locationId} not connected:`, e);
	}
}

interface GhlWebhookPayload {
	type: "INSTALL" | "UNINSTALL";
	appId: string;
	locationId?: string;
	companyId?: string;
	userId?: string;
	installType?: string;
	timestamp?: string;
	webhookId?: string;
}

/**
 * POST /api/ghl/webhooks
 *
 * Receives INSTALL and UNINSTALL webhook events from GHL. Only bodies
 * HighLevel signed are acted on (lib/ghl/webhook-signature.ts): anyone can
 * reach this address, and an UNINSTALL switches a location off. The key is
 * HighLevel's one key for every app, so the body must also name our app
 * (`appId`, from GHL_CLIENT_ID) and be recent (lib/ghl/webhook-event.ts).
 * - INSTALL: connects the location when its agency's install can (connectInstalledLocation)
 * - UNINSTALL: deactivates the location
 * - OutboundMessage / InboundMessage: handed to "Ask our team" (integrations/highlevel-chat)
 */
export async function POST(request: AppRequest) {
	const raw = await request.text();
	if (!verifyGhlWebhook(raw, request.headers.get(GHL_SIGNATURE_HEADER))) {
		console.warn("[ghl-webhook] refused: missing or bad X-GHL-Signature");
		return Response.json({ error: "Invalid signature" }, { status: 401 });
	}
	let payload: GhlWebhookPayload;
	try {
		payload = JSON.parse(raw) as GhlWebhookPayload;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (!payload || typeof payload !== "object") {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	// Conversation messages ("Ask our team", integrations/highlevel-chat): the
	// team's replies to a person's question. They carry no app id to check.
	if (isMessageEvent(payload)) {
		const result = await handleMessageWebhook(raw, request.headers.get(GHL_SIGNATURE_HEADER));
		return Response.json(result.body, { status: result.status });
	}
	const check = checkGhlWebhookEvent(payload, { appId: ghlAppId() });
	if (!check.ok) {
		console.warn(`[ghl-webhook] refused ${String(payload.type)}: ${check.reason}`);
		return Response.json({ error: check.reason }, { status: check.status });
	}
	if (!firstSightOfGhlWebhook(payload.webhookId)) {
		return Response.json({ received: true, action: "duplicate" });
	}

	const supabase = getSupabase();

	if (payload.type === "INSTALL") {
		const { companyId } = payload;
		const locationId = sanitizeLocationId(payload.locationId);
		if (!locationId || !companyId) {
			return Response.json({ received: true, action: "skipped" });
		}

		waitUntil(connectInstalledLocation(supabase, companyId, locationId));
		console.log(
			`[ghl-webhook] INSTALL: location=${locationId} company=${companyId}`,
		);
		return Response.json({ received: true, action: "install_recorded" });
	}

	if (payload.type === "UNINSTALL") {
		const { companyId } = payload;
		const locationId = sanitizeLocationId(payload.locationId);
		if (!locationId) {
			// The whole agency uninstalled: what it connected for every location's workflows (its own
			// Clore, SaladCloud and Hugging Face machines) is closed, so nothing keeps billing it.
			if (typeof companyId === "string" && companyId.trim()) {
				closeWorkflowBackends(supabase, { scope: "company", id: companyId.trim() });
				console.log(`[ghl-webhook] UNINSTALL: company=${companyId}`);
				return Response.json({ received: true, action: "agency_uninstall_recorded" });
			}
			return Response.json({ received: true, action: "skipped" });
		}

		// Deactivate matching locations
		if (companyId) {
			const { data: connections } = await supabase
				.from("ghl_connections")
				.select("id")
				.eq("company_id", companyId);

			if (connections?.length) {
				const connIds = connections.map((c) => c.id);
				await supabase
					.from("ghl_locations")
					.update({ is_active: false, updated_at: new Date().toISOString() })
					.eq("location_id", locationId)
					.in("connection_id", connIds);
			}
		} else {
			await supabase
				.from("ghl_locations")
				.update({ is_active: false, updated_at: new Date().toISOString() })
				.eq("location_id", locationId);
		}

		// Its workflows can no longer reach us: their triggers are forgotten.
		await import("@/integrations/highlevel-workflows")
			.then((m) => m.forgetLocation(supabase, locationId))
			.catch((e) => console.warn("[ghl-webhook] workflow subscriptions not cleared:", e));
		// And the machines it ran in its own accounts for them are closed, then its keys forgotten.
		closeWorkflowBackends(supabase, { scope: "location", id: locationId });

		console.log(
			`[ghl-webhook] UNINSTALL: location=${locationId} company=${companyId}`,
		);
		return Response.json({ received: true, action: "uninstall_recorded" });
	}

	return Response.json({ received: true, action: "ignored" });
}
