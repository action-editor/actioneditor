import type { AppRequest } from "@/src/web/http";
import { claimReceipt } from "@/lib/access/claims";
import { accessErrorResponse, NO_STORE } from "@/lib/access/http";
import { siteOwnerForRequest } from "@/lib/site/owner";

/** GET /api/access/admin/receipt?claim=<id>: the photo or PDF sent with a claim, for the site's owner only. */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	try {
		const receipt = await claimReceipt(request.nextUrl.searchParams.get("claim"));
		if (!receipt) return Response.json({ error: "No receipt. It is deleted once the claim is answered." }, { status: 404, headers: NO_STORE });
		return new Response(receipt.bytes as BodyInit, {
			headers: { ...NO_STORE, "Content-Type": receipt.mime, "Content-Disposition": "inline", "X-Content-Type-Options": "nosniff" },
		});
	} catch (e) {
		return accessErrorResponse(e);
	}
}
