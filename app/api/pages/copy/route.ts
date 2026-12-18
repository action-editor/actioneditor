import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { guestSignInHref } from "@/lib/editor/session";
import { copyTemplateFromPage } from "@/lib/pages/app-blocks";
import { bumpPageCount } from "@/lib/pages/counts";
import { memberPageRow, ownerOfHandle, visibleMemberBlocks } from "@/lib/pages/member";
import { PageInputError } from "@/lib/pages/types";
import { guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";

/**
 * POST /api/pages/copy (a form on a member's page: handle, block) — "Open a
 * copy in the editor" on an editor template block (stage 4). Signed in: makes
 * the visitor their own copy and opens it. Signed out: sign in first, then
 * back to the page.
 */
export async function POST(request: AppRequest) {
	const form = await request.formData().catch(() => null);
	const handle = String(form?.get("handle") ?? "").toLowerCase();
	const block = String(form?.get("block") ?? "");
	const page = /^[a-z0-9-]{1,30}$/.test(handle) ? `/u/${handle}` : "/";
	const go = (to: string) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return go(guestSignInHref({ next: page }));
	if (guestCheckoutRateLimited(`page-template-copy:${session.internalUserId}`, Date.now(), 20)) {
		return Response.json({ error: "Too many copies. Wait a few minutes." }, { status: 429 });
	}
	try {
		const id = await copyTemplateFromPage(session.internalUserId, handle, block, ownerOfHandle, visibleMemberBlocks);
		// Counted for the member's Settings → My page (not their own copies).
		const ownerId = await ownerOfHandle(handle);
		if (ownerId && ownerId !== session.internalUserId) {
			const page = await memberPageRow(ownerId).catch(() => null);
			if (page) await bumpPageCount(page.id, block, "copy");
		}
		return go(`/app/media/editor/${id}`);
	} catch (e) {
		if (e instanceof PageInputError) return Response.json({ error: e.message }, { status: 404 });
		console.error("[pages/copy]", e);
		return Response.json({ error: "The copy was not made." }, { status: 500 });
	}
}
