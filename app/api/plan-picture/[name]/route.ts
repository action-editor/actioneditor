import type { AppRequest } from "@/src/web/http";
import { pictured } from "@/lib/pages/plan-passes";
import { planPicture } from "@/lib/pages/plan-pipeline";
import { serveStorageRead } from "@/lib/storage/serve-read";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/plan-picture/:name: the picture of a video in an email update (lib/business/plan-mail.ts). The
 * name is signed there; a video without a picture of its own, or that is gone, has the site's.
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ name: string }> }) {
	const id = pictured((await params).name);
	const picture = id && (await planPicture(getServiceSupabase(), id).catch(() => null));
	if (!picture) return new Response(null, { status: 302, headers: { Location: "/landing/email-video.png", "Cache-Control": "public, max-age=300" } });
	return serveStorageRead(request, async () => picture, { head: false, notFound: "This picture isn't available", where: "plan-picture" });
}
