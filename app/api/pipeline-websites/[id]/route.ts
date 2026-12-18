import type { AppRequest } from "@/src/web/http";
import { assertPipelineAccess } from "@/lib/pipeline/access";
import { pageUrlList, websiteModeFrom } from "@/lib/website/create";
import {
	getWebsiteUser,
	requireWebsiteAccess,
	websiteErrorResponse,
} from "@/lib/website/http";
import { filesFromPages } from "@/lib/website/ingest";
import { attachWebsiteToPipeline } from "@/lib/website/move";
import { refreshWebsiteSource } from "@/lib/website/refresh";
import {
	deleteWebsiteSource,
	loadWebsitePages,
	loadWebsiteSource,
	replaceWebsitePageList,
	serializeWebsiteSource,
	updateWebsiteSource,
} from "@/lib/website/sources";
import { resolveWebsitePageUrls } from "@/lib/website/urls";

export async function PATCH(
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
	try {
		const { supabase, source } = await requireWebsiteAccess(
			id,
			userId,
		);
		if (
			typeof body.pipelineId === "string" &&
			body.pipelineId !== source.pipeline_id
		) {
			await assertPipelineAccess(supabase, body.pipelineId, userId, "editor");
			const attached = await attachWebsiteToPipeline(
				supabase,
				source,
				body.pipelineId,
			);
			const pages = await loadWebsitePages(supabase, attached.id);
			return Response.json({
				website: serializeWebsiteSource(attached, { onPipeline: true }),
				files: filesFromPages(attached.id, pages),
			});
		}
		const next = await updateWebsiteSource(
			supabase,
			source,
			body);
		let refreshed = null;
		if (body.pageUrls !== undefined || body.mode === "page") {
			const mode = websiteModeFrom(body.mode ?? next.mode);
			const urls = resolveWebsitePageUrls(
				next.url,
				pageUrlList(body.pageUrls),
				mode === "page" ? "page" : "pages",
			);
			await replaceWebsitePageList(supabase, next, urls);
			refreshed = await refreshWebsiteSource(supabase, next, {
				waitForLocalMs: 20_000,
			});
		}
		const latest = (await loadWebsiteSource(supabase, next.id)) ?? next;
		return Response.json({
			website: serializeWebsiteSource(latest),
			via: refreshed?.via ?? null,
			result: refreshed?.result ?? null,
			error: refreshed?.error ?? null,
		});
	} catch (e) {
		return websiteErrorResponse(e);
	}
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getWebsiteUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		const { supabase, source } = await requireWebsiteAccess(
			id,
			userId,
		);
		await deleteWebsiteSource(supabase, source);
		return Response.json({ ok: true });
	} catch (e) {
		return websiteErrorResponse(e);
	}
}
