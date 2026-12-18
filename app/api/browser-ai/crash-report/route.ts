import type { AppRequest } from "@/src/web/http";
import { anonClientIp, readJsonCapped, WindowLimiter } from "@/lib/guest/anon-limits";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/browser-ai/crash-report
 *
 * Reporting API endpoint (`Reporting-Endpoints: browser-ai="/api/browser-ai/crash-report"`).
 * Chrome posts `type: "crash"` reports when a renderer dies, with
 * `body.reason: "oom"` for out-of-memory. It is the only direct signal of a
 * tab OOM: the page itself is gone before it can say anything.
 *
 * Reports arrive as `application/reports+json`, an array of
 * `{ type, age, url, user_agent, body }`, with no cookies. Rows carry no
 * user, only the page URL and the user agent; they count crashes per class,
 * not per user.
 */

/**
 * Anyone can post here (no cookies, no account), and each report is a row, so
 * a request, a caller and a body are all bounded. Chrome batches a page's
 * reports; a crash is a handful at most.
 */
const MAX_REPORTS = 10;
const MAX_BODY_BYTES = 64 * 1024;
/** Requests per caller address per minute. */
const IP_RATE_LIMIT_PER_MINUTE = 20;
const byIp = new WindowLimiter(IP_RATE_LIMIT_PER_MINUTE, 60_000);

function parseReports(raw: unknown): Array<Record<string, unknown>> {
	if (Array.isArray(raw))
		return raw.filter((r) => r && typeof r === "object") as Array<
			Record<string, unknown>
		>;
	if (raw && typeof raw === "object") return [raw as Record<string, unknown>];
	return [];
}

export async function POST(request: AppRequest) {
	if (byIp.limited(anonClientIp(request.headers))) return new Response(null, { status: 204 });
	const read = await readJsonCapped(request, MAX_BODY_BYTES);
	if (!read.ok) return new Response(null, { status: 204 });
	const raw = read.value;
	const reports = parseReports(raw).slice(0, MAX_REPORTS);
	const rows: Record<string, unknown>[] = [];
	for (const r of reports) {
		if (r.type !== "crash") continue;
		const body =
			r.body && typeof r.body === "object"
				? (r.body as Record<string, unknown>)
				: {};
		const url = typeof r.url === "string" ? r.url : "";
		// Reports are queued minutes, not years: a wild age is clamped to a day.
		const age =
			typeof r.age === "number" && Number.isFinite(r.age) ? Math.min(Math.max(r.age, 0), 86_400_000) : 0;
		rows.push({
			user_id: null,
			device_id: null,
			session_id: `crash_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
			device_group: null,
			event_type: "crash-report",
			family: null,
			variant: null,
			bytes: null,
			duration_ms: null,
			from_level: null,
			to_level:
				typeof body.reason === "string" ? body.reason.slice(0, 40) : null,
			by_family: null,
			detail: {
				url: url.slice(0, 400),
				reason: typeof body.reason === "string" ? body.reason.slice(0, 40) : null,
				is_top_level: typeof body.is_top_level === "boolean" ? body.is_top_level : null,
				visibility_state:
					typeof body.visibility_state === "string" ? body.visibility_state.slice(0, 20) : null,
			},
			user_agent:
				typeof r.user_agent === "string" ? r.user_agent.slice(0, 400) : null,
			event_at: new Date(Date.now() - age).toISOString(),
		});
	}
	if (rows.length === 0) return new Response(null, { status: 204 });
	try {
		const supabase = getServiceSupabase();
		await supabase.from("browser_ai_telemetry").insert(rows);
	} catch {
		/* a reporting endpoint must never fail loudly */
	}
	return new Response(null, { status: 204 });
}
