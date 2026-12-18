import type { AppRequest } from "@/src/web/http";
import { obsContextFromToken } from "@/lib/livestream/obs-ctx";
import { getTemplateByIdForUser } from "@/lib/editor/template-routes";

function tokenOf(request: AppRequest): string | null {
	const q = request.nextUrl.searchParams.get("ot");
	if (q) return q;
	const auth = request.headers.get("authorization") ?? "";
	const m = /^Bearer\s+(.+)$/i.exec(auth);
	return m?.[1] ?? null;
}

/** OBS Browser Source has no session cookie — load the template with the player token. */
export async function GET(request: AppRequest) {
	const parsed = obsContextFromToken(tokenOf(request));
	if (!parsed) {
		return Response.json({ error: "invalid_obs_player_token" }, { status: 401 });
	}
	const templateId = request.nextUrl.searchParams.get("templateId")?.trim();
	if (!templateId) {
		return Response.json({ error: "templateId required" }, { status: 400 });
	}
	const res = await getTemplateByIdForUser(parsed.ctx.userId, templateId);
	if (!res.ok) {
		return Response.json({ error: res.error }, { status: res.status });
	}
	return Response.json({
		id: (res.data as { id?: string }).id,
		edit: (res.data as { edit?: unknown }).edit ?? null,
		project: (res.data as { project?: unknown }).project ?? null,
	});
}
