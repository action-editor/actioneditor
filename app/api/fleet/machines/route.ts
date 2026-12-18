import type { AppRequest } from "@/src/web/http";
import { parseFleetEnv } from "@/lib/fleet/env";
import { FleetOpError, setMachineCordon } from "@/lib/fleet/ops";
import { loadMachines, loadOccupancy, markUnhealthy } from "@/lib/fleet/registry";
import { utilizationPct } from "@/lib/fleet/autoscale";
import { getServiceSupabase } from "@/lib/supabase/service";

function adminOk(req: AppRequest): boolean {
	const token = process.env.FLEET_ADMIN_TOKEN;
	if (!token) return false;
	const h = req.headers.get("authorization") || "";
	const m = h.match(/^Bearer\s+(.+)$/i);
	return Boolean(m && m[1] === token);
}

export async function GET(req: AppRequest) {
	if (!adminOk(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	const [machines, occupancy, status, minutes, perf] = await Promise.all([
		loadMachines(supabase),
		loadOccupancy(supabase),
		supabase.from("fleet_status").select("*").eq("id", 1).maybeSingle(),
		supabase.from("fleet_machine_minutes").select("*").order("bucket_start", { ascending: false }).limit(48),
		supabase.from("fleet_hardware_perf").select("*"),
	]);
	const util = (minutes.data ?? []).reduce(
		(acc, r) => ({
			serving: acc.serving + Number(r.serving || 0),
			commissioning: acc.commissioning + Number(r.commissioning || 0),
			idle: acc.idle + Number(r.idle || 0),
			degraded: acc.degraded + Number(r.degraded || 0),
			draining: acc.draining + Number(r.draining || 0),
		}),
		{ serving: 0, commissioning: 0, idle: 0, degraded: 0, draining: 0 },
	);
	return Response.json({
		env: parseFleetEnv(),
		machines,
		occupancy,
		status: status.data,
		utilizationPct: utilizationPct(util),
		minutes: util,
		perf: perf.data ?? [],
	});
}

export async function POST(req: AppRequest) {
	if (!adminOk(req)) return Response.json({ error: "unauthorized" }, { status: 401 });
	const body = (await req.json().catch(() => ({}))) as {
		op?: string;
		instanceId?: string;
		enabled?: boolean;
		controlUrl?: string;
		controlToken?: string;
		notes?: string;
		reason?: string;
	};
	const supabase = getServiceSupabase();
	if (body.op === "register" && body.instanceId) {
		await supabase.from("worker_instances").upsert(
			{
				instance_id: body.instanceId,
				provider: "manual",
				status: "warming",
				enabled: true,
				control_url: body.controlUrl ? body.controlUrl.replace(/\/$/, "") : null,
				control_token: body.controlToken ?? null,
				max_contexts: 1,
				gpu_mode: "idle",
				last_seen_at: "1970-01-01T00:00:00Z",
				notes: body.notes ?? "manual register",
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "instance_id" },
		);
		return Response.json({ ok: true, instanceId: body.instanceId });
	}
	if ((body.op === "cordon" || body.op === "uncordon") && body.instanceId) {
		try {
			const out = await setMachineCordon(
				body.instanceId,
				body.op === "cordon",
				body.notes,
			);
			return Response.json(out);
		} catch (e) {
			const status = e instanceof FleetOpError ? e.status : 500;
			const message = e instanceof Error ? e.message : "failed";
			return Response.json({ error: message }, { status });
		}
	}
	if (body.op === "unhealthy" && body.instanceId) {
		await markUnhealthy(body.instanceId, body.reason ?? "admin", supabase);
		return Response.json({ ok: true });
	}
	if (body.op === "set-url" && body.instanceId && body.controlUrl) {
		await supabase
			.from("worker_instances")
			.update({ control_url: body.controlUrl.replace(/\/$/, ""), updated_at: new Date().toISOString() })
			.eq("instance_id", body.instanceId);
		return Response.json({ ok: true });
	}
	if (body.op === "probe" && body.instanceId) {
		const machines = await loadMachines(supabase);
		const m = machines.find((x) => x.instanceId === body.instanceId);
		const controlUrl =
			m?.controlUrl ||
			process.env.SALAD_WORKER_CONTROL_URL?.replace(/\/$/, "") ||
			null;
		if (!controlUrl) return Response.json({ error: "no control_url" }, { status: 404 });
		const token = m?.controlToken || process.env.SALAD_CONTROL_TOKEN;
		const res = await fetch(`${controlUrl}/control/capability-probe`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ comfy: true }),
		});
		return Response.json({ ok: res.ok, status: res.status, body: await res.json().catch(() => null) });
	}
	return Response.json({ error: "unknown op" }, { status: 400 });
}
