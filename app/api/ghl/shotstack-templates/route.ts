import type { AppRequest } from "@/src/web/http";
import { getInternalUserForGhlFromQuery } from "@/lib/ghl/shotstack-auth";
import {
	createTemplateForUser,
	listTemplatesForUser,
} from "@/lib/editor/template-routes";

/**
 * GET  /api/ghl/shotstack-templates?locationId=...&companyId=...
 * POST /api/ghl/shotstack-templates?locationId=...&companyId=...
 *
 * Mirrors /api/editor/shotstack-templates but authenticates via the GHL
 * `ae_session` cookie. Returns user + project-shared + built-in templates.
 */
export async function GET(request: AppRequest) {
	const auth = await getInternalUserForGhlFromQuery(request);
	if (!auth.ok) return auth.response;
	const res = await listTemplatesForUser(auth.internalUserId);
	if (!res.ok) return Response.json({ error: res.error }, { status: res.status });
	return Response.json(res.data);
}

export async function POST(request: AppRequest) {
	const auth = await getInternalUserForGhlFromQuery(request);
	if (!auth.ok) return auth.response;
	let body: {
		name: string;
		edit?: Record<string, unknown>;
		default_env?: string;
		project_id?: string | null;
		project_ids?: string[] | null;
		projectIds?: string[] | null;
		source?: {
			sourceId?: string | null;
			provider?: string | null;
			fileId?: string | null;
			fileName?: string | null;
		} | null;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const res = await createTemplateForUser(auth.internalUserId, body);
	if (!res.ok) return Response.json({ error: res.error }, { status: res.status });
	return Response.json(res.data);
}
