import type { AppRequest } from "@/src/web/http";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import { bumpPageCount } from "@/lib/pages/counts";
import { memberPageRow, ownerOfHandle } from "@/lib/pages/member";
import { clientIp } from "@/lib/util/client-ip";

/**
 * POST /api/pages/view { handle } — a member's page was opened in a browser
 * (components/pages/page-view-beacon.tsx; crawlers that run no script are not
 * counted). Counted once an hour per visitor and page (in this server's
 * memory, so roughly), never for the page's own member, only for a published
 * page. Always answers 204: a visitor never learns anything from it.
 */

const SEEN_MS = 60 * 60 * 1000;
const seen = new Map<string, number>();

export async function POST(request: AppRequest) {
	const done = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
	const body = (await request.json().catch(() => null)) as { handle?: unknown } | null;
	const handle = typeof body?.handle === "string" ? body.handle.toLowerCase() : "";
	if (!/^[a-z0-9-]{1,30}$/.test(handle)) return done();
	const key = `${clientIp(request.headers) ?? "unknown"}:${handle}`;
	const now = Date.now();
	if ((seen.get(key) ?? 0) > now - SEEN_MS) return done();
	if (seen.size > 20_000) seen.clear();
	seen.set(key, now);
	try {
		const ownerId = await ownerOfHandle(handle);
		if (!ownerId) return done();
		const viewer = await readFirstPartyInternalUserId().catch(() => null);
		if (viewer === ownerId) return done();
		const page = await memberPageRow(ownerId);
		if (page?.status === "published") await bumpPageCount(page.id, "", "view");
	} catch {
		// A count is never worth an error.
	}
	return done();
}
