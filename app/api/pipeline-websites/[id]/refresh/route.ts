import type { AppRequest } from "@/src/web/http";
import {
	getWebsiteUser,
	requireWebsiteAccess,
	websiteErrorResponse,
} from "@/lib/website/http";
import { refreshWebsiteSource } from "@/lib/website/refresh";
import {
	loadWebsiteSource,
	serializeWebsiteSource,
} from "@/lib/website/sources";

export async function POST(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getWebsiteUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		const { supabase, source } = await requireWebsiteAccess(id, userId);
		const refreshed = await refreshWebsiteSource(supabase, source, {
			waitForLocalMs: 20_000,
		});
		if (refreshed.error && !refreshed.result) {
			return Response.json({ error: refreshed.error }, { status: 502 });
		}
		const latest = (await loadWebsiteSource(supabase, source.id)) ?? source;
		return Response.json({
			ok: true,
			website: serializeWebsiteSource(latest),
			via: refreshed.via,
			result: refreshed.result ?? null,
		});
	} catch (e) {
		return websiteErrorResponse(e);
	}
}
