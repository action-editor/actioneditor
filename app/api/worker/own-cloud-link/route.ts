import type { AppRequest } from "@/src/web/http";
import { getUserForApiKey } from "@/lib/mcp/api-key";
import { machineAppBaseUrl, upsertOwnCloudWorker } from "@/lib/fleet/own-cloud";
import { isOwnCloudHost, ownCloudInstanceId, spaceAddress } from "@/lib/fleet/own-cloud-hosts";
import { getServiceSupabase } from "@/lib/supabase/service";
import { isWorkflowLinkCode, linkPoolReplica, linkWorkflowSpace } from "@/integrations/highlevel-workflows";

/**
 * POST /api/worker/own-cloud-link  { host: "hf_space" | "modal" | "runpod", controlUrl? }
 *
 * A user's own Hugging Face Space or Modal app (the browser-editor image) sends
 * the user's Action Editor API key on start. This creates or refreshes the
 * user's worker row for that host (lib/fleet/own-cloud.ts) and their
 * connection, and returns what the box writes into its env. The key is not
 * stored. Any signed-up plan: the machine runs only its owner's jobs.
 * A Space sends `controlUrl`, its own https://$SPACE_HOST: it becomes the
 * connection's address, which wakes it and where the app calls its /control
 * routes (translate) with the control token.
 */
export async function POST(req: AppRequest) {
	// A HighLevel workflow Space sends its scope's link code instead of a person's key
	// (integrations/highlevel-workflows/space.ts): it links as that scope's workflow machine.
	const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ?? "";
	if (isWorkflowLinkCode(bearer)) {
		const body = (await req.json().catch(() => ({}))) as { controlUrl?: unknown; host?: unknown; replica?: unknown };
		let linked: Awaited<ReturnType<typeof linkWorkflowSpace>>;
		try {
			// A SaladCloud replica of a scope's pool, each its own machine; else the scope's Hugging Face Space.
			linked = await (body.host === "salad" ? linkPoolReplica(getServiceSupabase(), bearer, body.replica) : linkWorkflowSpace(getServiceSupabase(), bearer, body.controlUrl));
		} catch (e) {
			console.warn("[own-cloud-link] a HighLevel workflow machine was not linked:", e instanceof Error ? e.message : e);
			// Not a refusal: the machine sends its code again.
			return Response.json({ error: "This machine could not be linked right now. Try again in a minute." }, { status: 503 });
		}
		if (!linked) return Response.json({ error: "That link code was not accepted. Connect the backend again in the app's settings." }, { status: 401 });
		return Response.json(linked);
	}
	const user = await getUserForApiKey(req);
	if (!user) return Response.json({ error: "That API key was not accepted." }, { status: 401 });

	const body = (await req.json().catch(() => ({}))) as { host?: unknown; controlUrl?: unknown };
	if (!isOwnCloudHost(body.host)) {
		return Response.json({ error: "host must be runpod, hf_space or modal." }, { status: 400 });
	}
	const host = body.host;
	const supabase = getServiceSupabase();
	const instanceId = ownCloudInstanceId(host, user.userId);
	const controlToken = await upsertOwnCloudWorker(supabase, { userId: user.userId, host, instanceId });
	if (!controlToken) {
		return Response.json({ error: "This machine could not be linked." }, { status: 500 });
	}
	const now = new Date().toISOString();
	const address = host === "hf_space" ? spaceAddress(body.controlUrl) : null;
	const wake = address ? { wake_url: address } : {};
	const { data: existing } = await supabase
		.from("own_cloud_connections")
		.select("instance_id")
		.eq("user_id", user.userId)
		.eq("host", host)
		.maybeSingle();
	if (existing) {
		await supabase
			.from("own_cloud_connections")
			.update({ instance_id: instanceId, enabled: true, updated_at: now, ...wake })
			.eq("user_id", user.userId)
			.eq("host", host);
	} else {
		await supabase
			.from("own_cloud_connections")
			.insert({ user_id: user.userId, host, instance_id: instanceId, ...wake });
	}
	return Response.json({ instanceId, controlToken, appBaseUrl: machineAppBaseUrl() });
}
