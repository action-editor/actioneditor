import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { ownsLibrary } from "@/lib/account/library";
import { verifyRecorderToken } from "@/lib/recorder/auth";
import { fileTranscript } from "@/lib/transcript/file";

/**
 * Library Media Items CRUD
 *
 * GET  /api/library/media — List all media items in the library
 * POST /api/library/media — Add a media item from any source
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

/**
 * Resolve the acting user for a write. Normal callers use the ae_session
 * cookie; the standalone recorder (which can open in Safari where that cookie
 * may not persist) authenticates with a signed recorder token bound to this
 * library. The owner check below still decides.
 */
async function getWriteUser(request: AppRequest): Promise<string | null> {
	const cookieUser = await getInternalUser();
	if (cookieUser) return cookieUser;

	// The token names the user; the access check below decides the library.
	const claims = verifyRecorderToken(request.headers.get("x-recorder-token"));
	return claims?.userId ?? null;
}

export async function GET(
	request: AppRequest,
	{ params }: { params: Promise<{ projectId: string }> },
) {
	const { projectId } = await params;
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	// Verify the user has access to this project
	if (!(await ownsLibrary(supabase, userId, projectId))) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	const { searchParams } = request.nextUrl;
	const folderIdParam = searchParams.get("folder_id");

	// Media only: documents linked from a shared folder (media_type 'document') are pipeline
	// sources read as text, not something the editor can place on a timeline.
	let query = fileTranscript(supabase, "library_items", "*")
		.eq("library_id", projectId)
		.in("media_type", ["video", "audio", "image"]);

	// Filter by folder: "root" or missing = items with no folder, UUID = items in that folder
	if (folderIdParam && folderIdParam !== "root") {
		query = query.eq("folder_id", folderIdParam);
	} else {
		query = query.is("folder_id", null);
	}

	const { data, error } = await query.order("created_at", { ascending: false });

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ items: data ?? [], userId });
}

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ projectId: string }> },
) {
	const { projectId } = await params;
	const userId = await getWriteUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	// Verify the user has editor access to this project
	if (!(await ownsLibrary(supabase, userId, projectId))) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}

	const body = await request.json();

	// Validate required fields
	const { source, name, media_type, url } = body as {
		source?: string;
		source_id?: string;
		name?: string;
		media_type?: string;
		url?: string;
		mime_type?: string;
		file_size?: number;
		duration_seconds?: number;
		width?: number;
		height?: number;
		thumbnail_url?: string;
		source_meta?: Record<string, unknown>;
	};

	if (!source || !name || !media_type || !url) {
		return Response.json(
			{ error: "Missing required fields: source, name, media_type, url" },
			{ status: 400 },
		);
	}

	if (!["supabase", "ghl", "url"].includes(source)) {
		return Response.json(
			{ error: "source must be one of: supabase, ghl, url" },
			{ status: 400 },
		);
	}

	if (!["video", "audio", "image"].includes(media_type)) {
		return Response.json(
			{ error: "media_type must be one of: video, audio, image" },
			{ status: 400 },
		);
	}

	// A folder id from somewhere else (an older link naming another project)
	// would hide the item, so it is kept only when it is a folder of this one.
	let folderId: string | null = null;
	if (typeof body.folder_id === "string" && body.folder_id.trim()) {
		const { data: folder } = await supabase
			.from("library_folders")
			.select("id")
			.eq("id", body.folder_id.trim())
			.eq("library_id", projectId)
			.maybeSingle();
		folderId = (folder?.id as string | undefined) ?? null;
	}

	const { data: row, error } = await supabase
		.from("library_items")
		.insert({
			library_id: projectId,
			user_id: userId,
			source: body.source,
			source_id: body.source_id || null,
			name: body.name,
			media_type: body.media_type,
			mime_type: body.mime_type || null,
			file_size: body.file_size || null,
			duration_seconds: body.duration_seconds || null,
			width: body.width || null,
			height: body.height || null,
			url: body.url,
			thumbnail_url: body.thumbnail_url || null,
			source_meta: body.source_meta || {},
			folder_id: folderId,
		})
		.select("*")
		.single();

	if (error || !row) {
		return Response.json(
			{ error: error?.message ?? "Failed to create media item" },
			{ status: 500 },
		);
	}

	return Response.json({ item: row }, { status: 201 });
}
