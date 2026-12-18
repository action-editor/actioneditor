import type { AppRequest } from "@/src/web/http";
import { listOwnCloudConnections, stopOwnCloud } from "@/lib/fleet/own-cloud";
import { isOwnCloudProvider } from "@/lib/fleet/own-cloud-hosts";
import { authorizedWorkerRequest } from "@/lib/fleet/worker-auth";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/worker/own-cloud-idle?instanceId=…  (Bearer control token)
 *
 * A user's own cloud box that has been idle for its WORKER_IDLE_EXIT_MS asks to
 * be stopped (the box's WORKER_IDLE_EXIT_CMD calls this). A RunPod pod is
 * stopped with the user's key, which never goes to the pod; a Space or Modal
 * app needs nothing (it sleeps or exits on its own).
 */
export async function POST(req: AppRequest) {
	const supabase = getServiceSupabase();
	if (!(await authorizedWorkerRequest(req, supabase))) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}
	const instanceId = req.nextUrl.searchParams.get("instanceId") ?? "";
	const { data: row } = await supabase
		.from("worker_instances")
		.select("provider, dedicated_user_id")
		.eq("instance_id", instanceId)
		.maybeSingle();
	if (!row || !isOwnCloudProvider(row.provider as string) || !row.dedicated_user_id) {
		return Response.json({ error: "Not a user's own cloud machine." }, { status: 404 });
	}
	const conn = (await listOwnCloudConnections(supabase, String(row.dedicated_user_id))).find(
		(c) => c.instanceId === instanceId,
	);
	if (!conn) return Response.json({ stopped: false });
	try {
		await stopOwnCloud(conn);
	} catch (e) {
		return Response.json(
			{ stopped: false, error: e instanceof Error ? e.message : "Stop failed." },
			{ status: 502 },
		);
	}
	await supabase
		.from("worker_instances")
		.update({ status: "provisioning", updated_at: new Date().toISOString() })
		.eq("instance_id", instanceId);
	return Response.json({ stopped: conn.host === "runpod" });
}
