import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import {
	attachObjectMeshFromTab,
	meshGenerationHttpStatus,
	productMeshReadiness,
	startObjectMeshGeneration,
	startObjectMeshInTab,
} from "@/lib/object/generate-mesh";

export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		return Response.json(await productMeshReadiness(userId));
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
 * even if this tab is gone. The editor's own button: its tab already looked at "Where work runs"
 * (services/gpu-machine.ts machineForKind), so this never hands the job back to a tab.
 *
 * A model the person's tab makes on their own Hugging Face (services/hf-studio-mesh.ts):
 * - `{ op: "tab", imageUrl, objectId? | name?, photoName?, photos?, clearGlass?, held? }`: checks a
 *   folder of their own could keep the model and the photo may be built from, makes or opens the
 *   object; answers `{ objectId, name, image, clearGlass }`. `held: true` when the tab runs a job our
 *   server held for it (that job is the one in flight).
 * - `{ op: "attach", objectId, glbUrl }`: files the model (a file in their own folder) on the object.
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
		if (body.op === "tab") {
			const plan = await startObjectMeshInTab({
				userId,
				imageUrl: body.imageUrl,
				objectId: body.objectId,
				name: body.name,
				photoName: body.photoName,
				photos: body.photos,
				clearGlass: body.clearGlass,
				held: body.held === true,
			});
			return Response.json({ ok: true, ...plan });
		}
		if (body.op === "attach") {
			return Response.json({ ok: true, ...(await attachObjectMeshFromTab({ userId, objectId: body.objectId, glbUrl: body.glbUrl })) });
		}
		const result = await startObjectMeshGeneration({
			userId,
			imageUrl: body.imageUrl,
			objectId: body.objectId,
			name: body.name,
			photoName: body.photoName,
			photos: body.photos,
			clearGlass: body.clearGlass,
			watertight: body.watertight,
			noTab: true,
		});
		return Response.json(result);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Mesh generation failed" },
			{ status: meshGenerationHttpStatus(e) },
		);
	}
}
