import type { AppRequest } from "@/src/web/http";
import { executeAgentTool } from "@/lib/fleet/agent-exec";
import { boundAgentArgs } from "@/lib/fleet/agent-tool-args";
import { filterAgentTools } from "@/lib/fleet/agent-allowlist";
import { isUserOwnedMachine } from "@/lib/fleet/machine-owner";
import { authenticateWorker } from "@/lib/fleet/worker-auth";
import { getServiceSupabase } from "@/lib/supabase/service";

export const maxDuration = 60;

export async function POST(req: AppRequest) {
	const body = (await req.json().catch(() => ({}))) as {
		tool?: string;
		name?: string;
		args?: Record<string, unknown>;
		scheduleId?: string;
		instanceId?: string;
	};
	const supabase = getServiceSupabase();
	// The machine whose token was presented (or the operator's shared token);
	// a body instanceId naming another machine is refused.
	const auth = await authenticateWorker(req, supabase, {
		bodyInstanceId: body.instanceId,
		lookupByToken: true,
	});
	if (!auth) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	// Tools here run as the schedule's creator (support@'s fleet tools): only an
	// operator box may ask. A person's own machine holds its own token.
	if (auth.machine && isUserOwnedMachine(auth.machine)) {
		return Response.json({ error: "This machine may not run fleet tools." }, { status: 403 });
	}
	const name = String(body.tool ?? body.name ?? "").trim();
	if (!name) {
		return Response.json({ error: "tool is required" }, { status: 400 });
	}
	let allowlist: string[] | undefined;
	let userId = "";
	let scheduleInstance: string | null = null;
	if (typeof body.scheduleId === "string" && body.scheduleId.trim()) {
		const { data: row } = await supabase
			.from("fleet_agent_schedules")
			.select("tools, created_by, enabled, instance_id")
			.eq("id", body.scheduleId.trim())
			.maybeSingle();
		if (!row || row.enabled === false) {
			return Response.json({ error: "schedule not found" }, { status: 404 });
		}
		allowlist = filterAgentTools(row.tools);
		userId = String(row.created_by ?? "");
		scheduleInstance = typeof row.instance_id === "string" && row.instance_id.trim() ? row.instance_id.trim() : null;
	} else {
		allowlist = filterAgentTools(null);
	}
	if (!userId) {
		return Response.json({ error: "schedule has no created_by user" }, { status: 409 });
	}
	const result = await executeAgentTool({
		name,
		args: boundAgentArgs(
			body.args && typeof body.args === "object" && !Array.isArray(body.args) ? body.args : {},
			auth.instanceId,
			scheduleInstance,
		),
		allowlist,
		userId,
		instanceId: auth.instanceId,
	});
	const status =
		typeof result.status === "number" && result.error ? result.status : 200;
	return Response.json(result, { status: status === 200 ? 200 : 200 });
}
