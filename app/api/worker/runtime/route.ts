import type { AppRequest } from "@/src/web/http";
import { authorizedWorkerRequest } from "@/lib/fleet/worker-auth";
import {
	loadWorkerRuntimePack,
	verifyWorkerRuntimePack,
} from "@/lib/fleet/worker-runtime-pack";
import { getServiceSupabase } from "@/lib/supabase/service";

/** The worker routes' Bearer check (lib/fleet/worker-auth.ts): tokens compared in constant time. */
async function authorized(req: AppRequest): Promise<boolean> {
	return authorizedWorkerRequest(req, getServiceSupabase());
}

/** GET /api/worker/runtime — signed workers/ai-image-video JS + locked workflow JSON. */
export async function GET(req: AppRequest) {
	if (!(await authorized(req))) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	try {
		const pack = loadWorkerRuntimePack();
		const errors = verifyWorkerRuntimePack(pack);
		if (errors.length) {
			return Response.json({ error: errors[0] }, { status: 500 });
		}
		return Response.json(pack);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "runtime pack missing" },
			{ status: 503 },
		);
	}
}
