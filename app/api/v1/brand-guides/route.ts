import type { AppRequest } from "@/src/web/http";
import { parseBrandGuide } from "@/lib/pipeline/brand-guide";
import { authorizeAccountRequest } from "@/lib/auth/account-request";
import { themeFromBrandGuide } from "@/lib/theme/page-theme";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The brand guides the caller can pick from: one per pipeline they own or are
 * shared on that has colors or fonts set. `id` is the pipeline id.
 */
export async function GET(request: AppRequest) {
	const auth = await authorizeAccountRequest(request);
	if (!auth.ok) return auth.response;
	const supabase = getServiceSupabase();
	const { data: shares } = await supabase
		.from("pipeline_shares")
		.select("pipeline_id")
		.eq("user_id", auth.userId);
	const sharedIds = (shares ?? [])
		.map((row) => row.pipeline_id as string)
		.filter(Boolean);
	const { data: pipelines } = await supabase
		.from("pipeline_configs")
		.select("id, name, brandGuide:generation_settings->brandGuide")
		.or(
			sharedIds.length > 0
				? `user_id.eq.${auth.userId},id.in.(${sharedIds.join(",")})`
				: `user_id.eq.${auth.userId}`,
		);
	const guides = (pipelines ?? []).flatMap((row) => {
		const guide = parseBrandGuide(row.brandGuide);
		if (!guide.colors && !guide.fonts) return [];
		const name =
			guide.brandName?.trim() ||
			(typeof row.name === "string" && row.name.trim()) ||
			"Brand guide";
		return [{
			id: row.id as string,
			name,
			theme: themeFromBrandGuide(guide),
			colors: guide.colors ?? {},
			fonts: {
				heading: guide.fonts?.heading?.family,
				body: guide.fonts?.body?.family,
			},
			logoUrl: guide.logo?.url ?? "",
		}];
	});
	guides.sort((a, b) => a.name.localeCompare(b.name));
	return Response.json({ guides });
}
