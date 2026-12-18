import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { confirmModelUpload, offerModelUpload } from "@/lib/storage/model-upload";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/storage/model-upload — where the tab saves a 3D model it made (lib/storage/model-upload.ts).
 *
 * - `{ op: "offer", filename, contentType }`: an address in the person's outputs folder
 *   (`target: "destination"`, `upload`), or `target: "my-files"` for the tab's My Files upload.
 * - `{ op: "confirm", token, filename, contentType }`: after the tab sent the file to that
 *   address, the model's address (`url`), once the file is there.
 */
export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	const filename = typeof body?.filename === "string" && body.filename.trim() ? body.filename.trim().slice(0, 120) : "model.glb";
	const contentType = typeof body?.contentType === "string" ? body.contentType : null;
	const supabase = getServiceSupabase();
	if (body?.op === "offer") return Response.json(await offerModelUpload(supabase, userId, { filename, contentType }));
	if (body?.op === "confirm") {
		const token = typeof body.token === "string" ? body.token : "";
		const url = token ? await confirmModelUpload(supabase, userId, { token, filename, contentType }) : null;
		if (!url) return Response.json({ error: "The model did not arrive in your storage folder. Try again." }, { status: 400 });
		return Response.json({ url });
	}
	return Response.json({ error: "op is one of: offer, confirm" }, { status: 400 });
}
