import { getSessionUserForRequest } from "@/lib/auth/session";
import { templateFromSource } from "@/lib/template/sources/catalog";
import type { AppRequest } from "@/src/web/http";

/** The body is three small fields; the values are text. */
const MAX_BODY_BYTES = 512 * 1024;

/**
 * POST /api/template-sources/instantiate { sourceId, itemId, variables? }
 *
 * Makes the signed-in account a template of its own from one item of a
 * template source, and answers { id, name, requires, editorPath }. The row is
 * made by `createTemplateForUser`, as POST /api/editor/shotstack-templates
 * makes one, so nothing here is a second way to make a template. 401 without
 * an account; 400 with `problems` when a value is not one the item takes.
 */
export async function POST(request: AppRequest) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;
	if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return Response.json({ error: "The request is too large." }, { status: 413 });
	const text = await request.text().catch(() => "");
	if (text.length > MAX_BODY_BYTES) return Response.json({ error: "The request is too large." }, { status: 413 });
	let body: unknown = null;
	try {
		body = JSON.parse(text);
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "Send { sourceId, itemId, variables? }." }, { status: 400 });
	const res = await templateFromSource(auth.internalUserId, body as Record<string, unknown>);
	if (!res.ok) {
		return Response.json({ error: res.error, code: res.code, ...(res.problems ? { problems: res.problems } : {}) }, { status: res.status });
	}
	return Response.json({ id: res.templateId, name: res.name, requires: res.requires, editorPath: res.editorPath });
}
