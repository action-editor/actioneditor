import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { ObjectAccessError } from "@/lib/object/access";
import { attachObjectBakeFromTab, startObjectBakeInTab } from "@/lib/object/blender";
import { MyFilesError } from "@/lib/storage/account/errors";
import { McpToolError } from "@/lib/mcp/types";

/**
 * POST /api/objects/bake — a Blender bake or edit of a library object's model that the person's tab
 * runs on their own Hugging Face.
 *
 * - `{ op: "tab", mode: "bake", sourceUrl, objectId | name, ops? }` or `{ op: "tab", mode: "edit",
 *   objectId, ops? }`: checks a folder of their own could keep the model and the source is theirs;
 *   answers `{ objectId, name, sourceUrl, ops }`.
 *   `held: true` when the tab runs a job our server held for it (that job is the one in flight).
 * - `{ op: "attach", objectId, glbUrl }`: files the model (a file in their own folder) on the object.
 */
export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body) return Response.json({ error: "Invalid JSON" }, { status: 400 });
	try {
		if (body.op === "tab") {
			const mode = body.mode === "edit" ? "edit" : "bake";
			const out = await startObjectBakeInTab({
				userId,
				mode,
				kind: body.kind,
				sourceUrl: body.sourceUrl,
				objectId: body.objectId,
				name: body.name,
				ops: body.ops,
				held: body.held === true,
			});
			return Response.json({ ok: true, ...out });
		}
		if (body.op === "attach") {
			return Response.json({ ok: true, ...(await attachObjectBakeFromTab({ userId, objectId: body.objectId, glbUrl: body.glbUrl })) });
		}
		return Response.json({ error: "op is one of: tab, attach" }, { status: 400 });
	} catch (e) {
		const status = e instanceof ObjectAccessError || e instanceof MyFilesError || e instanceof McpToolError ? e.status : 400;
		return Response.json({ error: e instanceof Error ? e.message : "The bake could not start" }, { status });
	}
}
