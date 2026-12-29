import type { AppRequest } from "@/src/web/http";
import { finishReading } from "@/lib/business/plan-readings";
import { dayOf } from "@/lib/business/plan-week";
import { readingOf } from "@/lib/pages/plan-passes";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/plan-read/:name: Apify says that a reading of plans' numbers is over, one way or another
 * (lib/business/plan-readings.ts, which signs the name). What it sends with that is not read: the run is
 * asked for with its owner's key. An answer that is not 200 has Apify say it again later.
 */
export async function POST(_request: AppRequest, { params }: { params: Promise<{ name: string }> }) {
	const said = readingOf((await params).name);
	if (!said) return Response.json({ error: "Not found" }, { status: 404 });
	const now = await finishReading(getServiceSupabase(), said.reading, dayOf(said.date));
	return Response.json({ ok: now === "done" }, { status: now === "done" ? 200 : 409 });
}
