import type { AppRequest } from "@/src/web/http";
import { anonClientIp, readJsonCapped, WindowLimiter } from "@/lib/guest/anon-limits";
import { cspLogLine, isCspReportType, parseCspReports } from "@/lib/site/csp-report";

/**
 * POST /api/csp-report
 *
 * Where browsers report what the page's content policy blocked, or would have
 * blocked while it is report-only (lib/site/security-headers.ts: `report-uri`
 * and `report-to csp`, with `Reporting-Endpoints: csp="/api/csp-report"`).
 * Both shapes are read (lib/site/csp-report.ts); each violation is one
 * `[csp] …` line in the server log, and nothing is stored.
 *
 * Anyone can post here: no cookies are needed and none are read. So a caller
 * is limited per address and a body is read only so far. A page that breaks
 * the policy in a loop sends many reports; past the limit they are dropped,
 * and the browser is told all is well (it would not retry anyway).
 */

/** report-uri sends one violation per request, the Reporting API a small batch. */
const MAX_BODY_BYTES = 16 * 1024;
/** Requests per caller address per minute. */
const IP_RATE_LIMIT_PER_MINUTE = 30;
const byIp = new WindowLimiter(IP_RATE_LIMIT_PER_MINUTE, 60_000);

export async function POST(request: AppRequest) {
	if (!isCspReportType(request.headers.get("content-type"))) return new Response(null, { status: 415 });
	if (byIp.limited(anonClientIp(request.headers))) return new Response(null, { status: 204 });
	const read = await readJsonCapped(request, MAX_BODY_BYTES);
	if (!read.ok) return new Response(null, { status: read.reason === "tooLarge" ? 413 : 400 });
	for (const violation of parseCspReports(read.value)) console.warn(cspLogLine(violation));
	return new Response(null, { status: 204 });
}
