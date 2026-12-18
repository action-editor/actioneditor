import { randomBytes } from "node:crypto";
import type { AppRequest } from "@/src/web/http";
import { getUserForApiKey } from "@/lib/mcp/api-key";
import { OWN_GPU_IMAGE_TAG, OWN_GPU_PROVIDER, ownGpuInstanceId } from "@/lib/fleet/own-gpu";
import { appOrigin } from "@/lib/site/app-origin";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/worker/aws-gpu-link
 *
 * A buyer's AWS Marketplace GPU machine sends an Action Editor API key. The key
 * names the user: any account, Free included (an account's own machine runs its
 * jobs on every plan: gateFleetJobs). This creates the user's `gpu-aws-…`
 * worker row (lib/fleet/own-gpu.ts) and returns the token the machine writes
 * into its worker.env. The key is not stored.
 */
export async function POST(req: AppRequest) {
	const user = await getUserForApiKey(req);
	if (!user) return Response.json({ error: "That API key was not accepted." }, { status: 401 });

	const body = (await req.json().catch(() => ({}))) as { studio?: unknown; machine?: unknown };
	const name = String(body.machine ?? body.studio ?? "aws-gpu")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 40);
	if (!name) return Response.json({ error: "Name this machine." }, { status: 400 });

	const supabase = getServiceSupabase();
	const instanceId = ownGpuInstanceId(user.userId, name);
	const now = new Date().toISOString();
	const { data: existing } = await supabase
		.from("worker_instances")
		.select("instance_id, control_token")
		.eq("instance_id", instanceId)
		.maybeSingle();
	let controlToken = (existing?.control_token as string | null | undefined) ?? null;
	if (existing) {
		await supabase
			.from("worker_instances")
			.update({
				provider: OWN_GPU_PROVIDER,
				dedicated_user_id: user.userId,
				enabled: true,
				image_tag: OWN_GPU_IMAGE_TAG,
				gpu_mode: "comfy",
				updated_at: now,
			})
			.eq("instance_id", instanceId);
	} else {
		controlToken = randomBytes(24).toString("base64url");
		const { error } = await supabase.from("worker_instances").insert({
			instance_id: instanceId,
			provider: OWN_GPU_PROVIDER,
			status: "provisioning",
			enabled: true,
			control_token: controlToken,
			max_contexts: 1,
			gpu_mode: "comfy",
			image_tag: OWN_GPU_IMAGE_TAG,
			dedicated_user_id: user.userId,
			dedicated_at: now,
			last_seen_at: "1970-01-01T00:00:00Z",
		});
		if (error) controlToken = null;
	}
	if (!controlToken) {
		return Response.json({ error: "This machine could not be linked." }, { status: 500 });
	}

	// The origin the machine calls with its control token: this install's own,
	// never a guessed host. The request's origin is the last resort.
	const appBaseUrl = appOrigin({ worker: true, httpsOnly: true, request: req });
	if (!appBaseUrl) {
		return Response.json({ error: "This machine could not be linked." }, { status: 500 });
	}

	return Response.json({ instanceId, controlToken, appBaseUrl });
}
