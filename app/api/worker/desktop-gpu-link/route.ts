import { randomBytes } from "node:crypto";
import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { desktopGpuInstanceId, OWN_GPU_IMAGE_TAG, OWN_GPU_PROVIDER } from "@/lib/fleet/own-gpu";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/worker/desktop-gpu-link: "Available". DELETE: "Busy".
 *
 * The desktop app's Local AI, signed in (the desktop ComfyUI plan,
 * stage 5). The editor page calls this with its session cookie and hands the
 * answer to the app's main process, which then polls /api/worker/pending as
 * the account's own GPU machine (`gpu-desktop-…`, lib/fleet/own-gpu.ts): it
 * takes only the image jobs its heartbeat reports ready, on any plan, with no
 * credit spent. DELETE turns the row off at once, so jobs go back to the cloud
 * without waiting for the heartbeat to lapse.
 */
function computerName(raw: unknown): string {
	return String(raw ?? "computer")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 40);
}

export async function POST(req: AppRequest) {
	const auth = await getSessionUserForRequest(req);
	if (!auth.ok) return auth.response;
	const body = (await req.json().catch(() => ({}))) as { computer?: unknown };
	const name = computerName(body.computer);
	if (!name) return Response.json({ error: "Name this computer." }, { status: 400 });

	const supabase = getServiceSupabase();
	const instanceId = desktopGpuInstanceId(auth.internalUserId, name);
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
				dedicated_user_id: auth.internalUserId,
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
			dedicated_user_id: auth.internalUserId,
			dedicated_at: now,
			last_seen_at: "1970-01-01T00:00:00Z",
			notes: "desktop app",
		});
		if (error) controlToken = null;
	}
	if (!controlToken) return Response.json({ error: "This computer could not be linked." }, { status: 500 });
	// The app polls the address it was opened from: the page is that address.
	return Response.json({ instanceId, controlToken, appBaseUrl: req.nextUrl.origin });
}

export async function DELETE(req: AppRequest) {
	const auth = await getSessionUserForRequest(req);
	if (!auth.ok) return auth.response;
	const instanceId = req.nextUrl.searchParams.get("instanceId") ?? "";
	if (!instanceId) return Response.json({ error: "instanceId is required." }, { status: 400 });
	// Only the signed-in account's own desktop row: the id carries the user and the row says it is theirs.
	const supabase = getServiceSupabase();
	const { data } = await supabase
		.from("worker_instances")
		.update({ enabled: false, updated_at: new Date().toISOString() })
		.eq("instance_id", instanceId)
		.eq("provider", OWN_GPU_PROVIDER)
		.eq("dedicated_user_id", auth.internalUserId)
		.like("instance_id", "gpu-desktop-%")
		.select("instance_id");
	if (!data?.length) return Response.json({ error: "That computer is not linked to this account." }, { status: 404 });
	return Response.json({ ok: true });
}
