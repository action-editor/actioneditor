import type { AppRequest } from "@/src/web/http";
import { composeHttpStatus, startComposeStill } from "@/lib/ai-content/compose";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { featureGateForRequest, withTrialNote } from "@/lib/plan/entitlements-read";

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const upgrade = await featureGateForRequest(request, userId, "comfy", "ai-content/compose", {
		trial: "comfy_generation",
	});
	if (upgrade) return upgrade;

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	try {
		const result = await startComposeStill({
			supabase: getServiceSupabase(),
			userId,
			prompt: body.prompt,
			images: body.images,
			width: body.width,
			height: body.height,
			holdPhysique: body.holdPhysique === true,
			keepScene: body.keepScene === true,
			matchSource: body.matchSource === true,
			targetWidth: body.targetWidth,
			targetHeight: body.targetHeight,
			removeBackground: body.removeBackground === true,
			backgroundImage: body.backgroundImage,
			saveTo: body.saveTo,
			seed: body.seed,
			landsOnClip: body.landsOnClip === true,
		});
		return withTrialNote(request, Response.json(result));
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Compose failed" },
			{ status: composeHttpStatus(e) },
		);
	}
}
