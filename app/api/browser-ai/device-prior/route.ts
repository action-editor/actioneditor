import type { AppRequest } from "@/src/web/http";
import {
	CROWD_PRIOR_MIN_DEVICES,
	crowdPrior,
} from "@/lib/browser-ai/ram-estimate";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/browser-ai/device-prior?group=…
 *
 * The crowd prior: the 25th percentile proven memory ceiling of devices in
 * the same group (platform, heap-limit class, GPU name), once the group has
 * twenty or more devices. A new device starts from that instead of Chrome's
 * 8 GB `deviceMemory` cap. Devices that crashed in the last week are left
 * out, so the prior describes what held, not what was attempted.
 */

const RECENT_CRASH_MS = 7 * 24 * 60 * 60_000;

export async function GET(request: AppRequest) {
	const group = request.nextUrl.searchParams.get("group")?.trim().slice(0, 160);
	if (!group)
		return Response.json({ error: "group required" }, { status: 400 });
	let supabase: ReturnType<typeof getServiceSupabase>;
	try {
		supabase = getServiceSupabase();
	} catch {
		return Response.json({ group, devices: 0, priorBytes: null });
	}
	const { data, error } = await supabase
		.from("browser_ai_device_ceiling")
		.select("proven_bytes, crashed_at")
		.eq("device_group", group)
		.gt("proven_bytes", 0)
		.limit(2000);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	const cutoff = Date.now() - RECENT_CRASH_MS;
	const values = (data ?? [])
		.filter(
			(r) =>
				!r.crashed_at || new Date(r.crashed_at as string).getTime() < cutoff,
		)
		.map((r) => Number(r.proven_bytes))
		.filter((n) => Number.isFinite(n) && n > 0);
	const prior = crowdPrior(values, CROWD_PRIOR_MIN_DEVICES);
	return Response.json(
		{
			group,
			devices: values.length,
			minDevices: CROWD_PRIOR_MIN_DEVICES,
			priorBytes: prior,
		},
		{ headers: { "Cache-Control": "private, max-age=3600" } },
	);
}
