import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET — { languages: [{ tag, name }] }: the language tags a YouTube post can
 * name (public.bcp47_language_tags: YouTube's own list, from the Data API's
 * i18nLanguages; supabase/schema.sql), sorted by
 * name. The review card's YouTube fields pick from it; the picked tags go to
 * Upload-Post as defaultLanguage / defaultAudioLanguage
 * (integrations/upload-post/map.ts). Reference data, the same for everyone.
 */
export async function GET() {
	const { data, error } = await getServiceSupabase().from("bcp47_language_tags").select("tag, name").order("name");
	if (error) return Response.json({ error: "Could not read the language list." }, { status: 500 });
	return Response.json(
		{ languages: data ?? [] },
		{ headers: { "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800" } },
	);
}
