import type { AppRequest } from "@/src/web/http";
import {
	fleetCanUpscale,
	startSourceUpscale,
	upscaleHttpStatus,
} from "@/lib/render/export-source-upscale";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * GET  /api/editor/upscale-source  → { ready } — is a Real-ESRGAN box up?
 * POST /api/editor/upscale-source  { video, scale?, model?, kind? }
 *
 * Queues one persist-once Real-ESRGAN pass for a timeline source ahead of a
 * high-resolution export and returns `{ status: "running", jobId }`. Poll it at
 * `/api/mcp/jobs/:jobId`.
 */
export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	return Response.json({ ready: await fleetCanUpscale(userId) });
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

	try {
		const result = await startSourceUpscale({
			userId,
			video: body.video ?? body.url ?? body.image,
			scale: body.scale,
			model: body.model,
			kind: body.kind === "image" ? "image" : "video",
		});
		return Response.json(result);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Source upscale failed" },
			{ status: upscaleHttpStatus(e) },
		);
	}
}
