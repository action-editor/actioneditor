import type { AppRequest } from "@/src/web/http";
import {
	assertGeneratePrompt,
	clampGenerateCount,
	parseGenerateShape,
} from "@/lib/image/gen";
import { recordGeneratePrompt, setGeneratePromptSeed } from "@/lib/image/generate-history";
import {
	generateHttpStatus,
	listGeneratePromptHistory,
	startGenerateStill,
} from "@/lib/image/generate-panel";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { featureGateForRequest, withTrialNote } from "@/lib/plan/entitlements-read";

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const projectId = request.nextUrl.searchParams.get("projectId");
	try {
		const history = await listGeneratePromptHistory({
			supabase: getServiceSupabase(),
			userId,
			projectId,
		});
		return Response.json({ history });
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Failed to load history" },
			{ status: 500 },
		);
	}
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	// The gate reads the body for its pipeline; this handler reads it first.
	const gateRequest = request.clone();

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	try {
		if (body.historyOnly === true && typeof body.historyId === "string") {
			// A run on the person's own compute learned its seed at the end: it goes on the row it saved.
			const updated = await setGeneratePromptSeed({ supabase: getServiceSupabase(), userId, id: body.historyId, seed: body.seed });
			return Response.json({ ok: updated });
		}
		if (body.historyOnly === true) {
			const prompt = assertGeneratePrompt(String(body.prompt ?? ""));
			const id = await recordGeneratePrompt({
				supabase: getServiceSupabase(),
				userId,
				projectId: typeof body.projectId === "string" ? body.projectId : null,
				prompt,
				style: typeof body.style === "string" ? body.style : "",
				shape: parseGenerateShape(body.shape),
				count: clampGenerateCount(body.count, 1),
				seed: body.seed,
			});
			return Response.json({ ok: true, id });
		}
		// Saving a local generation's prompt is free; the Comfy run is not.
		const upgrade = await featureGateForRequest(gateRequest, userId, "comfy", "ai-content/generate-image", {
			trial: "comfy_generation",
		});
		if (upgrade) return upgrade;
		const result = await startGenerateStill({
			supabase: getServiceSupabase(),
			userId,
			prompt: body.prompt,
			style: body.style,
			shape: body.shape,
			width: body.width,
			height: body.height,
			count: body.count,
			seed: body.seed,
			projectId: body.projectId,
			folderId: body.folderId,
			saveTo: body.saveTo,
			removeBackground: body.removeBackground === true,
			landsOnClip: body.landsOnClip === true,
		});
		return withTrialNote(gateRequest, Response.json(result));
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Generate failed" },
			{ status: generateHttpStatus(e) },
		);
	}
}
