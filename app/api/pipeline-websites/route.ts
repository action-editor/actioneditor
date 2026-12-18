import type { AppRequest } from "@/src/web/http";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import { assertPublicHttpUrl } from "@/lib/rss/public-url";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	addAndRefreshWebsite,
	pageUrlList,
	websiteModeFrom,
} from "@/lib/website/create";
import {
	getWebsiteUser,
	websiteErrorResponse,
} from "@/lib/website/http";
import {
	loadWebsiteSource,
	serializeWebsiteSource,
} from "@/lib/website/sources";

export async function GET(request: AppRequest) {
	const userId = await getWebsiteUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const pipelineId = request.nextUrl.searchParams.get("pipelineId");
	if (!pipelineId) {
		return Response.json({ error: "pipelineId required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	let ownerId = userId;
	try {
		const membership = await assertPipelineAccess(
			supabase,
			pipelineId,
			userId,
			"viewer",
		);
		ownerId = membership.ownerId;
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
	const { data: sources, error } = await supabase
		.from("pipeline_website_sources")
		.select("*")
		.eq("user_id", ownerId)
		.order("created_at", { ascending: true });
	if (error) return Response.json({ error: error.message }, { status: 500 });
	const visibleSources = (sources ?? []).filter(
		(row) => userId === ownerId || row.pipeline_id === pipelineId,
	);
	const ids = visibleSources.map((s) => s.id as string);
	const pendingBy = new Map<string, number>();
	const totalBy = new Map<string, number>();
	if (ids.length > 0) {
		const { data: pages } = await supabase
			.from("pipeline_website_pages")
			.select("source_id, status")
			.in("source_id", ids);
		for (const page of pages ?? []) {
			const id = page.source_id as string;
			totalBy.set(id, (totalBy.get(id) ?? 0) + 1);
			if (page.status === "pending") {
				pendingBy.set(id, (pendingBy.get(id) ?? 0) + 1);
			}
		}
	}
	return Response.json({
		websites: visibleSources.map((row) =>
			serializeWebsiteSource(
				row as Parameters<typeof serializeWebsiteSource>[0],
				{
					pendingCount: pendingBy.get(row.id as string) ?? 0,
					pageCount: totalBy.get(row.id as string) ?? 0,
					onPipeline: row.pipeline_id === pipelineId,
				},
			),
		),
	});
}

export async function POST(request: AppRequest) {
	const userId = await getWebsiteUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = String(body.pipelineId ?? "");
	const url = String(body.url ?? "").trim();
	if (!pipelineId || !url) {
		return Response.json(
			{ error: "pipelineId and url are required" },
			{ status: 400 },
		);
	}
	try {
		assertPublicHttpUrl(url);
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : String(e) },
			{ status: 422 },
		);
	}
	const supabase = getServiceSupabase();
	try {
		const membership = await assertPipelineAccess(
			supabase,
			pipelineId,
			userId,
			"editor",
		);
		const added = await addAndRefreshWebsite(supabase, {
			pipelineId,
			userId: membership.ownerId,
			url,
			title: typeof body.title === "string" ? body.title : null,
			mode: websiteModeFrom(body.mode),
			pageUrls: body.pageUrls == null ? undefined : pageUrlList(body.pageUrls),
		});
		const latest =
			(await loadWebsiteSource(supabase, added.source.id)) ?? added.source;
		return Response.json(
			{
				website: serializeWebsiteSource(latest),
				via: added.via,
				result: added.result ?? null,
				error: added.error ?? null,
			},
			{ status: 201 },
		);
	} catch (e) {
		return websiteErrorResponse(e);
	}
}
