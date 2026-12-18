import type { AppRequest } from "@/src/web/http";
import {
	adminAccess,
	createProduct,
	deleteProduct,
	grantProduct,
	reorderProducts,
	revokeGrant,
	updateProduct,
} from "@/lib/access/admin";
import { createCodes, decideClaim, listCodes, setCodesActive } from "@/lib/access/claims";
import { accessErrorResponse, NO_STORE } from "@/lib/access/http";
import { siteOwnerForRequest } from "@/lib/site/owner";

/**
 * The site owner's access products (/admin → Access).
 *
 * GET — { products, grants, courses, boards, methods } (tablesMissing when the database is not updated)
 * POST { action, … } — one change:
 *   createProduct { name, amount, summary?, billing?, unlocks?, cloud_credits? } → { id }
 *   updateProduct { id, name?, summary?, amount?, billing?, unlocks?, cloud_credits?, on_sale? }
 *   deleteProduct { id } / reorderProducts { ids }
 *   grant { email, product_id, note? } → { id } / revokeGrant { id }
 *   approveClaim { id } / rejectClaim { id, reason? }
 *   createCodes { product_id, count?, code?, max_uses?, label? } → { id }
 *   setCodesActive { id, active } / listCodes { id } → { codes }
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	try {
		return Response.json(await adminAccess(), { headers: NO_STORE });
	} catch (e) {
		return accessErrorResponse(e);
	}
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body.action !== "string") return Response.json({ error: "Send an action." }, { status: 400, headers: NO_STORE });
	const found = (ok: boolean) =>
		ok ? Response.json({ ok: true }, { headers: NO_STORE }) : Response.json({ error: "Not found." }, { status: 404, headers: NO_STORE });
	try {
		switch (body.action) {
			case "createProduct":
				return Response.json({ id: await createProduct(owner.userId, body) }, { headers: NO_STORE });
			case "updateProduct":
				return found(await updateProduct(body.id, body));
			case "deleteProduct":
				return found(await deleteProduct(body.id));
			case "reorderProducts":
				await reorderProducts(body.ids);
				return found(true);
			case "grant":
				return Response.json({ id: await grantProduct(owner.userId, body) }, { headers: NO_STORE });
			case "revokeGrant":
				return found(await revokeGrant(owner.userId, body.id));
			case "approveClaim":
				return found(await decideClaim(owner.userId, body.id, true, "", request));
			case "rejectClaim":
				return found(await decideClaim(owner.userId, body.id, false, body.reason, request));
			case "createCodes":
				return Response.json({ id: await createCodes(owner.userId, body) }, { headers: NO_STORE });
			case "setCodesActive":
				return found(await setCodesActive(body.id, body.active));
			case "listCodes":
				return Response.json({ codes: await listCodes(body.id) }, { headers: NO_STORE });
			default:
				return Response.json({ error: "Unknown action." }, { status: 400, headers: NO_STORE });
		}
	} catch (e) {
		return accessErrorResponse(e);
	}
}
