import { getCookieUserId } from "@/lib/auth/user-cookie";
import { firstPipeline } from "@/lib/onboarding/first-pipeline";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST → { pipeline: { pipelineId, name, plan } | null }: the pipeline a person has from signing up, with
 * their website, accounts and plan page on it (lib/onboarding/first-pipeline.ts). The same one each time;
 * null when they gave neither a website nor an account.
 */
export async function POST() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		return Response.json({ pipeline: await firstPipeline(getServiceSupabase(), userId) });
	} catch (err) {
		console.error("[onboarding] pipeline not made:", err instanceof Error ? err.message : err);
		return Response.json({ error: "Your pipeline was not made." }, { status: 500 });
	}
}
