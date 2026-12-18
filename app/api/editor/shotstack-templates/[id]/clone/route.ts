import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { cloneTemplateForUser } from "@/lib/editor/template-routes";

/**
 * POST /api/editor/shotstack-templates/:id/clone
 */
export async function POST(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;
	const { id } = await params;
	let body: { name?: string; project_id?: string | null } = {};
	try {
		const text = await request.text();
		if (text) body = JSON.parse(text);
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const res = await cloneTemplateForUser(auth.internalUserId, id, body);
	if (!res.ok) return Response.json({ error: res.error }, { status: res.status });
	return Response.json(res.data);
}
