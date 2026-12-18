import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import { RssFetchError } from "@/lib/rss/public-url";
import { getServiceSupabase } from "@/lib/supabase/service";
import { loadWebsiteSource } from "./sources";
import { WebsiteSourceError } from "./urls";

export async function getWebsiteUser(): Promise<string | null> {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

export async function requireWebsiteAccess(
	sourceId: string,
	userId: string,
	role: "viewer" | "editor" = "editor",
) {
	const supabase = getServiceSupabase();
	const source = await loadWebsiteSource(supabase, sourceId);
	if (!source) throw new WebsiteSourceError("Website not found", 404);
	try {
		const membership = await assertPipelineAccess(
			supabase,
			source.pipeline_id,
			userId,
			role,
		);
		return {
			supabase,
			source,
			membership,
		};
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			throw new WebsiteSourceError(e.message, e.status);
		}
		throw e;
	}
}

export function websiteErrorResponse(e: unknown): Response {
	if (e instanceof WebsiteSourceError) {
		return Response.json({ error: e.message }, { status: e.status });
	}
	if (e instanceof RssFetchError) {
		return Response.json({ error: e.message }, { status: e.status });
	}
	if (e instanceof PipelineAccessError) {
		return Response.json({ error: e.message }, { status: e.status });
	}
	const message = e instanceof Error ? e.message : String(e);
	return Response.json({ error: message }, { status: 500 });
}
