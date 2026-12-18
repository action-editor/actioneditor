import type { AppRequest } from "@/src/web/http";
import { ensureAccountLibraryId } from "@/lib/account/library";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { addShareLinkToLibrary, listShareLinks, removeShareLink } from "@/lib/share/links";
import { parseShareLink, SHARE_PROVIDER_LABEL, ShareLinkError } from "@/lib/storage/providers";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/share-links — add a pasted Google Drive, Dropbox or S3 shared
 * link to the caller's library, linked in place (lib/share/links.ts).
 *
 * Body: { url, password?, recursive?, confirm?, folderId?, maxFiles? }.
 * confirm false (the default) only reads the link and answers what would be
 * added; confirm true adds it. Errors carry `code` (ShareErrorCode) so the UI
 * can ask for a password or a connection; a `needs_connection` error also
 * names the link's `provider`, so the UI can offer that provider's Connect.
 *
 * GET lists the caller's pasted links with how many library files each holds.
 * DELETE ?id=<link id> removes a link, its library files and its files in the
 * caller's pipelines; the owner's folder is untouched.
 */
export async function POST(request: AppRequest) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const body = (await request.json().catch(() => null)) as {
		url?: unknown;
		password?: unknown;
		recursive?: unknown;
		confirm?: unknown;
		folderId?: unknown;
		maxFiles?: unknown;
	} | null;
	const url = typeof body?.url === "string" ? body.url.trim() : "";
	if (!url) return Response.json({ error: "Paste a shared link", code: "unsupported" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		const libraryId = await ensureAccountLibraryId(supabase, userId);
		const result = await addShareLinkToLibrary({
			supabase,
			userId,
			libraryId,
			url,
			password: typeof body?.password === "string" && body.password ? body.password : null,
			recursive: body?.recursive === true,
			confirm: body?.confirm === true,
			maxFiles: typeof body?.maxFiles === "number" ? body.maxFiles : 100,
			targetFolderId: typeof body?.folderId === "string" && body.folderId ? body.folderId : null,
		});
		return Response.json({ ...result, providerLabel: SHARE_PROVIDER_LABEL[result.provider] });
	} catch (e) {
		if (e instanceof ShareLinkError) {
			const provider = e.code === "needs_connection" ? (parseShareLink(url)?.provider ?? null) : null;
			return Response.json({ error: e.message, code: e.code, ...(provider ? { provider } : {}) }, { status: e.status });
		}
		console.error("[share-links] add failed:", e);
		return Response.json({ error: "Could not read that link" }, { status: 500 });
	}
}

export async function GET(request: AppRequest) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const links = await listShareLinks(getServiceSupabase(), userId);
		return Response.json({ links: links.map((l) => ({ ...l, providerLabel: SHARE_PROVIDER_LABEL[l.provider] })) });
	} catch (e) {
		console.error("[share-links] list failed:", e);
		return Response.json({ error: "Could not list your links" }, { status: 500 });
	}
}

export async function DELETE(request: AppRequest) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const id = request.nextUrl.searchParams.get("id") ?? "";
	if (!/^[0-9a-f-]{36}$/i.test(id)) return Response.json({ error: "Missing link id" }, { status: 400 });
	try {
		const removed = await removeShareLink(getServiceSupabase(), userId, id);
		if (!removed) return Response.json({ error: "Link not found" }, { status: 404 });
		return Response.json(removed);
	} catch (e) {
		console.error("[share-links] remove failed:", e);
		return Response.json({ error: e instanceof Error ? e.message : "Could not remove the link" }, { status: 500 });
	}
}
