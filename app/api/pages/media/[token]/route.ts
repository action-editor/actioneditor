import type { AppRequest } from "@/src/web/http";
import { servePageMedia } from "@/lib/pages/app-blocks";
import { visibleMemberBlocks } from "@/lib/pages/member";
import { storageReadOptions } from "@/lib/storage/serve-read";

/**
 * GET /api/pages/media/<token> — one file shown by an app block on a member's
 * page. The token is ours and
 * short-lived; it answers only while the page is visible and still shows the
 * file, reading it afresh from where the member keeps it
 * (lib/pages/app-blocks.ts servePageMedia). Nothing is copied.
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	return servePageMedia(request, (await params).token, false, visibleMemberBlocks);
}

export async function HEAD(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	return servePageMedia(request, (await params).token, true, visibleMemberBlocks);
}

export function OPTIONS() {
	return storageReadOptions();
}
