import type { AppRequest } from "@/src/web/http";
import { pickIdleControlBox, postMachineControl } from "@/lib/fleet/ops";
import { getSessionUserForRequest } from "@/lib/auth/session";

export const maxDuration = 60;

/**
 * Nudity check + similarity gate for in-tab Chrome stills. No Storage PUT.
 * Missing box → fail-open (same as nudenet-missing on the worker).
 */
export async function POST(request: AppRequest) {
	const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
	// The signed-in user, whether or not the call names an experience.
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;
	const b64 = typeof body.b64 === "string" ? body.b64 : "";
	if (!b64) {
		return Response.json({ error: "b64 is required" }, { status: 400 });
	}
	try {
		const box = await pickIdleControlBox();
		const out = await postMachineControl(
			box.instanceId,
			"/control/nudenet",
			{
				b64,
				referenceB64:
					typeof body.referenceB64 === "string" ? body.referenceB64 : undefined,
				minFaceSimilarity: body.minFaceSimilarity,
				minBodySimilarity: body.minBodySimilarity,
				requireFace: body.requireFace,
				// The tab's nudity level; the box treats anything but true as the default.
				strict: body.strict === true,
			},
			60_000,
		);
		return Response.json(out);
	} catch {
		return Response.json({
			ok: true,
			keep: true,
			reason: "ok",
			nsfw: false,
			face: null,
			body: null,
			hasFace: false,
			skipped: "no-box",
		});
	}
}
