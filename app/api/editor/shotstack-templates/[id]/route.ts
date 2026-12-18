import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import {
	deleteTemplateForUser,
	getTemplateByIdForUser,
	patchTemplateForUser,
	templatePatchErrorBody,
} from "@/lib/editor/template-routes";

/**
 * GET /api/editor/shotstack-templates/:id
 * PATCH /api/editor/shotstack-templates/:id
 * DELETE /api/editor/shotstack-templates/:id
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;
	const { id } = await params;
	const res = await getTemplateByIdForUser(auth.internalUserId, id);
	if (!res.ok) return Response.json({ error: res.error }, { status: res.status });
	return Response.json(res.data);
}

export async function PATCH(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;
	const { id } = await params;
	let body: { name?: string; edit?: Record<string, unknown>; default_env?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const res = await patchTemplateForUser(auth.internalUserId, id, body);
	if (!res.ok) return Response.json(templatePatchErrorBody(res), { status: res.status });
	return Response.json(res.data);
}

export async function DELETE(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;
	const { id } = await params;
	const res = await deleteTemplateForUser(auth.internalUserId, id);
	if (!res.ok) return Response.json({ error: res.error }, { status: res.status });
	return Response.json({ ok: true, removedGroups: res.removedGroups });
}
