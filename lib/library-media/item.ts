import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { ownsLibrary } from "@/lib/account/library";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * PATCH /api/library/media/[itemId]
 * Move a library item into a folder (or the project root).
 *
 * DELETE /api/library/media/[itemId]
 * Remove a media item from the project's media library.
 * Only deletes the reference row — the underlying file is NOT deleted
 * (it may be referenced by templates or other projects).
 */

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ projectId: string; itemId: string }> },
) {
	const { projectId, itemId } = await params;
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();
	if (!(await ownsLibrary(supabase, userId, projectId))) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	let body: { folder_id?: string | null };
	try {
		body = (await request.json()) as { folder_id?: string | null };
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const folderId =
		typeof body.folder_id === "string" && body.folder_id.trim()
			? body.folder_id.trim()
			: null;

	if (folderId) {
		const { data: folder } = await supabase
			.from("library_folders")
			.select("id")
			.eq("id", folderId)
			.eq("library_id", projectId)
			.maybeSingle();
		if (!folder) {
			return Response.json(
				{ error: "Folder is not in that project" },
				{ status: 400 },
			);
		}
	}

	const { data, error } = await supabase
		.from("library_items")
		.update({ folder_id: folderId, updated_at: new Date().toISOString() })
		.eq("id", itemId)
		.eq("library_id", projectId)
		.select("id, folder_id")
		.maybeSingle();

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}
	if (!data) {
		return Response.json({ error: "Media not found" }, { status: 404 });
	}
	return Response.json({ ok: true, id: data.id, folder_id: data.folder_id });
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ projectId: string; itemId: string }> },
) {
	const { projectId, itemId } = await params;
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	if (!(await ownsLibrary(supabase, userId, projectId))) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	const { error } = await supabase
		.from("library_items")
		.delete()
		.eq("id", itemId)
		.eq("library_id", projectId);

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ ok: true });
}
