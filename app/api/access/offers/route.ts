import type { AppRequest } from "@/src/web/http";
import { learnCallerForRequest } from "@/lib/learn/viewer";
import { accessErrorResponse, NO_STORE } from "@/lib/access/http";
import { claimsFor } from "@/lib/access/claims";
import { salesPageFor } from "@/lib/access/sales";
import { offersFor } from "@/lib/access/store";
import { parseTarget } from "@/lib/access/types";

/**
 * GET /api/access/offers?for=course:<id> | board:<id> → { offers, page, claims, signedIn }:
 * the products on sale that open a locked course or board, cheapest first,
 * and its sales page. `page` is
 * null for one that is not published. `claims` are the pages where someone who
 * bought it elsewhere (a book) claims it.
 */
export async function GET(request: AppRequest) {
	const target = parseTarget(request.nextUrl.searchParams.get("for"));
	if (!target) return Response.json({ error: "for is course:<id> or board:<id>." }, { status: 400, headers: NO_STORE });
	try {
		const caller = await learnCallerForRequest(request);
		const [offers, page, claims] = await Promise.all([offersFor(target), salesPageFor(target), claimsFor(target)]);
		return Response.json({ offers, page, claims: page ? claims : [], signedIn: caller !== null }, { headers: NO_STORE });
	} catch (e) {
		return accessErrorResponse(e);
	}
}
