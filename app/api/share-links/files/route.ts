import type { AppRequest } from "@/src/web/http";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { listShareLinkFolder } from "@/lib/share/links";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/share-links/files?id=<link id>&path=<folder path> — one folder of
 * a pasted link as it sits in the caller's library (lib/share/links.ts
 * listShareLinkFolder), shaped like the other sources' browse answers so the
 * pipeline's Sources tab can open it and tick files: folders (id = path) and
 * files (id = library item id, url = the linked file's address).
 */
export async function GET(request: AppRequest) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const id = request.nextUrl.searchParams.get("id") ?? "";
	if (!/^[0-9a-f-]{36}$/i.test(id)) return Response.json({ error: "Missing link id" }, { status: 400 });
	const path = request.nextUrl.searchParams.get("path") ?? "";
	try {
		const listing = await listShareLinkFolder(getServiceSupabase(), userId, id, path);
		if (!listing) return Response.json({ error: "Link not found" }, { status: 404 });
		return Response.json({
			items: [
				...listing.folders.map((f) => ({ id: f.id, type: "folder", name: f.name, fileCount: f.fileCount })),
				...listing.files.map((f) => ({
					id: f.id,
					type: "file",
					name: f.name,
					size: f.size ?? undefined,
					url: f.url,
					contentType: f.contentType ?? undefined,
				})),
			],
		});
	} catch (e) {
		console.error("[share-links] folder list failed:", e);
		return Response.json({ error: "Could not list the link's files" }, { status: 500 });
	}
}
