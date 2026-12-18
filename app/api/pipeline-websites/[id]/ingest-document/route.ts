import type { AppRequest } from "@/src/web/http";
import {
	getWebsiteUser,
	requireWebsiteAccess,
	websiteErrorResponse,
} from "@/lib/website/http";
import { ingestWebsitePages } from "@/lib/website/ingest";
import { PAGE_HTML_MAX_BYTES } from "@/lib/website/types";
import { ownMachineReader } from "@/lib/website/own-machine";

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getWebsiteUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const rawPages = Array.isArray(body.pages) ? body.pages : [];
	if (rawPages.length === 0) {
		return Response.json({ error: "pages are required" }, { status: 400 });
	}
	const pages: Array<{
		url: string;
		html?: string;
		etag?: string | null;
		lastModified?: string | null;
		notModified?: boolean;
		error?: string;
	}> = [];
	for (const item of rawPages) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const url = typeof row.url === "string" ? row.url : "";
		const html = typeof row.html === "string" ? row.html : "";
		if (!url) continue;
		if (html && new TextEncoder().encode(html).length > PAGE_HTML_MAX_BYTES) {
			return Response.json(
				{ error: "Page is larger than 5 MB" },
				{ status: 413 },
			);
		}
		pages.push({
			url,
			html,
			etag: typeof row.etag === "string" ? row.etag : null,
			lastModified:
				typeof row.lastModified === "string" ? row.lastModified : null,
			notModified: row.notModified === true,
			error: typeof row.error === "string" ? row.error : undefined,
		});
	}
	try {
		const { supabase, source } = await requireWebsiteAccess(
			id,
			userId,
		);
		const result = await ingestWebsitePages(supabase, {
			source,
			pages,
			via: "browser",
			// A script-built page: the owner's own machine opens it, when one is up.
			renderShell: (await ownMachineReader(supabase, source.user_id)) ?? undefined,
		});
		return Response.json(result);
	} catch (e) {
		return websiteErrorResponse(e);
	}
}
