import type { AppRequest } from "@/src/web/http";
import { loadReplaySource, replayComfyGeneration } from "@/lib/ai-content/comfy-replay";
import { McpToolError } from "@/lib/mcp/types";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getCookieUserId } from "@/lib/auth/user-cookie";

function statusFor(err: unknown): number {
	if (err instanceof McpToolError) return err.status;
	return 400;
}

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const jobId = request.nextUrl.searchParams.get("jobId");
	const segmentId = request.nextUrl.searchParams.get("segmentId");
	const mediaId = request.nextUrl.searchParams.get("mediaId");
	const url = request.nextUrl.searchParams.get("url");
	const picked = [jobId, segmentId, mediaId, url].filter(Boolean);
	if (picked.length !== 1) {
		return Response.json(
			{ error: "Pass one of jobId, segmentId, mediaId, or url." },
			{ status: 400 },
		);
	}
	try {
		const loaded = await loadReplaySource(getServiceSupabase(), userId, {
			jobId,
			segmentId,
			mediaId,
			url,
		});
		if (!loaded?.source?.recipe.seed) {
			return Response.json({ generationRecipe: null });
		}
		return Response.json({
			generationRecipe: loaded.source.recipe,
			tool: loaded.source.tool,
			replayOf: loaded.source.replayOf,
		});
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Could not load the recipe" },
			{ status: statusFor(e) },
		);
	}
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const text = (value: unknown) =>
		typeof value === "string" && value.trim() ? value.trim() : null;
	const num = (value: unknown) => {
		const n = Number(value);
		return Number.isFinite(n) ? n : undefined;
	};
	try {
		const result = await replayComfyGeneration({
			supabase: getServiceSupabase(),
			userId,
			jobId: text(body.jobId),
			segmentId: text(body.segmentId),
			mediaId: text(body.mediaId),
			url: text(body.url),
			width: num(body.width),
			height: num(body.height),
			ratio: text(body.ratio) ?? undefined,
			shape: text(body.shape) ?? undefined,
		});
		return Response.json(result);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Replay failed" },
			{ status: statusFor(e) },
		);
	}
}
