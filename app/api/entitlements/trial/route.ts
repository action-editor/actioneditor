import { getEditorTrialMeter } from "@/lib/plan/editor-trial-meter";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * GET /api/entitlements/trial — the caller's free cloud credits per bucket:
 * `{ limit, remaining }`, or null where their plan already covers it.
 */
export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		return Response.json({ buckets: await getEditorTrialMeter(userId) });
	} catch (err) {
		return Response.json(
			{ error: err instanceof Error ? err.message : "Could not read your free credits" },
			{ status: 500 },
		);
	}
}
