import type { AppRequest } from "@/src/web/http";
import { ClaimRefusedError, RECEIPT_MAX_BYTES } from "@/lib/access/claim-rules";
import { claimWithCode, claimWithProof } from "@/lib/access/claims";
import { accessErrorResponse, NO_STORE } from "@/lib/access/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * POST a form to claim a product bought elsewhere (/claim/<product>):
 *   product, code                                        a code from the book
 *   product, kind, store, order, date, note, receipt     proof of purchase
 * → { open }: whether access is on now, or { refusal } (409), which the page
 * says in the visitor's language.
 */
export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Sign in first." }, { status: 401, headers: NO_STORE });
	// The receipt and a little text; refused before any of it is read.
	if (Number(request.headers.get("content-length") ?? 0) > RECEIPT_MAX_BYTES + 100_000) {
		return Response.json({ refusal: "receiptBad" }, { status: 409, headers: NO_STORE });
	}
	const form = await request.formData().catch(() => null);
	if (!form) return Response.json({ error: "Send a form." }, { status: 400, headers: NO_STORE });
	try {
		if (form.has("code")) {
			await claimWithCode(userId, form.get("product"), form.get("code"));
			return Response.json({ open: true }, { headers: NO_STORE });
		}
		const file = form.get("receipt");
		const receipt = file instanceof Blob && file.size > 0 ? new Uint8Array(await file.arrayBuffer()) : null;
		const proof = { kind: form.get("kind"), store: form.get("store"), order: form.get("order"), date: form.get("date"), note: form.get("note") };
		return Response.json(await claimWithProof(userId, form.get("product"), { ...proof, receipt }, request), { headers: NO_STORE });
	} catch (e) {
		if (e instanceof ClaimRefusedError) return Response.json({ refusal: e.refusal }, { status: 409, headers: NO_STORE });
		return accessErrorResponse(e);
	}
}
