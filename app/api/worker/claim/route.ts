import type { AppRequest } from "@/src/web/http";
import { claimJobsV2, defaultClaimV2Deps, parseClaimV2Body } from "@/lib/fleet/claim-v2";
import { claimV2Configured } from "@/lib/fleet/claim-v2-flags";
import { authorizedWorkerRequest } from "@/lib/fleet/worker-auth";
import { getServiceSupabase } from "@/lib/supabase/service";
import { runUpkeepSoon } from "@/lib/fleet/upkeep";

/**
 * POST /api/worker/claim — a machine's own loop claims work (routing design
 * §3.3, lib/fleet/claim-v2.ts).
 *
 * Auth is the pending route's: the shared control token, or the machine's
 * own token for `?instanceId=`. Body `{ instanceId?, runnerKind?, lanes?,
 * limit?, waitMs?, textLlm?, quiet?, up? }`; a body instanceId must match the
 * query's.
 *
 * Reply `{ v2, jobs: [{ jobId, tool, args, userId, lane, leaseMs, epoch,
 * adoptedFrom?, resume?, uploadUrl?, authorizeUrl?, ... }], ... }`. Every job
 * in it is already the caller's (status running, lease_owner = instanceId).
 * `{ v2: false }` while JOB_CLAIM_V2_FAMILIES leaves the machine out, or when
 * the claim could not run: the caller keeps polling /api/worker/pending.
 *
 * `waitMs` (at most 20 s, 10 s for the ai-image-video family) re-asks every
 * 2 s while nothing is claimable. An idle machine sends `quiet: true` and `up`
 * (whole seconds since it started): when nothing waits for it the reply comes at
 * once with `quietMs`, how long it is to send nothing (lib/fleet/quiet.ts).
 *
 * No per-user cap of any kind, renders included (owner decision 2026-11-08):
 * a user's jobs wait only on their prerequisites and the queue order.
 */
export const maxDuration = 30;

export async function POST(req: AppRequest) {
	const supabase = getServiceSupabase();
	if (!(await authorizedWorkerRequest(req, supabase))) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	runUpkeepSoon();
	if (!claimV2Configured()) return Response.json({ v2: false, jobs: [] });

	let body: unknown = null;
	const text = await req.text().catch(() => "");
	if (text.trim()) {
		try {
			body = JSON.parse(text);
		} catch {
			return Response.json({ error: "invalid JSON body" }, { status: 400 });
		}
	}
	const parsed = parseClaimV2Body(body, req.nextUrl.searchParams.get("instanceId"));
	if ("error" in parsed) return Response.json({ error: parsed.error }, { status: 400 });

	const reply = await claimJobsV2({ ...parsed.request, signal: req.signal }, defaultClaimV2Deps(supabase));
	return Response.json(reply);
}
