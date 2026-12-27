import type { AppRequest } from "@/src/web/http";
import { ownsLibrary } from "@/lib/account/library";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Library Media Folders CRUD
 *
 * GET  /api/library/media/folders — List all folders (flat)
 * POST /api/library/media/folders — Create a folder
 */

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ projectId: string }> },
) {
	const { projectId } = await params;
	const userId = await getCookieUserId();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	if (!(await ownsLibrary(supabase, userId, projectId))) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	const { data, error } = await supabase
		.from("library_folders")
		.select("*")
		.eq("library_id", projectId)
		.order("name", { ascending: true });

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ folders: data ?? [] });
}

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ projectId: string }> },
) {
	const { projectId } = await params;
	const userId = await getCookieUserId();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	if (!(await ownsLibrary(supabase, userId, projectId))) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	const body = await request.json();
	const { name, parent_id } = body as { name?: string; parent_id?: string };

	if (!name || !name.trim()) {
		return Response.json({ error: "name is required" }, { status: 400 });
	}

	const { data: folder, error } = await supabase
		.from("library_folders")
		.insert({
			library_id: projectId,
			parent_id: parent_id || null,
			name: name.trim(),
			created_by: userId,
		})
		.select("*")
		.single();

	if (error) {
		if (error.code === "23505") {
			return Response.json(
				{ error: "A folder with that name already exists here" },
				{ status: 409 },
			);
		}
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ folder }, { status: 201 });
}
