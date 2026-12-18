/**
 * Capability snapshot of every online device of a user, for the routes that
 * decide between a tab and a box (lib/mcp/relay.ts, lib/mcp/vision-fallback.ts).
 *
 * Background editor realms are excluded: five hidden iframes are one machine's
 * capabilities counted five times, which would make a box or a phone look like a
 * fleet and send work somewhere it does not fit.
 *
 * Failures return an empty list, which reads as "nothing known" and leaves routing
 * exactly as it was before this existed: a telemetry query must never be the reason
 * a job cannot be dispatched.
 */

import { EDITOR_REALM_PRESENCE_TOPIC } from "@/lib/editor/realm-presence";
import type { getServiceSupabase } from "@/lib/supabase/service";
import { type DeviceCapabilities, parseCapabilities } from "./device-capability-routing";
import { degradedClasses, parseBreakerState } from "./device-circuit-breaker";

const PRESENCE_WINDOW_MS = 90_000;

export async function onlineDeviceCapabilities(
	supabase: ReturnType<typeof getServiceSupabase>,
	userId: string,
): Promise<(DeviceCapabilities | null)[]> {
	try {
		const since = new Date(Date.now() - PRESENCE_WINDOW_MS).toISOString();
		const { data, error } = await supabase
			.from("device_sessions")
			.select("capabilities, recent_failures")
			.eq("user_id", userId)
			.is("disconnected_at", null)
			.or(`topic.is.null,topic.neq.${EDITOR_REALM_PRESENCE_TOPIC}`)
			.gte("last_seen_at", since);
		if (error || !data) return [];
		const now = Date.now();
		return data.map((row) => {
			const caps = parseCapabilities(row.capabilities);
			// The per-device circuit breaker: a class this tab failed twice lately
			// is routed around it (lib/mcp/device-circuit-breaker.ts).
			const degraded = degradedClasses(parseBreakerState(row.recent_failures, now), now);
			if (degraded.length === 0) return caps;
			return { ...(caps ?? {}), degraded };
		});
	} catch {
		return [];
	}
}
