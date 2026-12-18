import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import {
	meshGenerationHttpStatus,
	startAvatarMeshGeneration,
} from "@/lib/object/generate-mesh";

/**
 * POST /api/avatars/generate-mesh
 * { imageUrl, avatarId? | name? }
 * Persist the avatar first, then queue TRELLIS + Mixamo + visemes. The finished
 * GLB is attached to user_avatars.model_url when the worker finishes.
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
		const result = await startAvatarMeshGeneration({
			userId,
			imageUrl: body.imageUrl,
			avatarId: body.avatarId,
			name: body.name,
			photoName: body.photoName,
		});
		return Response.json(result);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Character mesh generation failed" },
			{ status: meshGenerationHttpStatus(e) },
		);
	}
}
