import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import {
	meshGenerationHttpStatus,
	productMeshReadiness,
	startObjectMeshGeneration,
} from "@/lib/object/generate-mesh";

export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		return Response.json(await productMeshReadiness());
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Could not check packshot readiness" },
			{ status: 500 },
		);
	}
}

/**
 * POST /api/objects/generate-mesh
 * { imageUrl, objectId? | name?, photos?, clearGlass?, watertight? }
 * Creates or opens the destination object first, then queues TRELLIS packshot.
 * The finished GLB is attached to that object when the worker finishes —
 * even if this tab is gone.
 */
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
		const result = await startObjectMeshGeneration({
			userId,
			imageUrl: body.imageUrl,
			objectId: body.objectId,
			name: body.name,
			photoName: body.photoName,
			photos: body.photos,
			clearGlass: body.clearGlass,
			watertight: body.watertight,
		});
		return Response.json(result);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Mesh generation failed" },
			{ status: meshGenerationHttpStatus(e) },
		);
	}
}
