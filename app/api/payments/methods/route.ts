import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { saleEntry } from "@/lib/access/store";
import { accessProductUuid } from "@/lib/access/types";
import { hasNewsletter } from "@/lib/marketing";
import type { MethodsAnswer } from "@/lib/payments/checkout";
import { methodsForEntry } from "@/lib/payments/methods";
import { applyStoredSettings, storedPublicSettings } from "@/lib/settings/store";

/**
 * GET /api/payments/methods?productId=… → `{ signedIn, methods }`: the payment
 * methods that are on here and sell the product, each with how it sells it
 * (lib/payments/methods.ts). The checkout sheet draws one button per method.
 * Empty when the product is not on sale.
 */
export async function GET(request: AppRequest): Promise<Response> {
	// Keys entered on the setup page (lib/settings/store.ts); nothing to do when they are environment variables.
	await applyStoredSettings();
	const productId = request.nextUrl.searchParams.get("productId") ?? "";
	// The fixed catalog, or a site owner's access product on sale (lib/access).
	const entry = await saleEntry(productId).catch(() => null);
	const signedIn = Boolean(await getCookieUserId());
	const answer: MethodsAnswer = {
		signedIn,
		methods: entry ? methodsForEntry(entry).map(({ method, mode }) => ({ id: method.id, label: method.label, mode })) : [],
	};
	if (accessProductUuid(productId) && hasNewsletter()) answer.emails = true;
	const settings = storedPublicSettings();
	if (Object.keys(settings).length > 0) answer.settings = settings;
	return Response.json(answer, { headers: { "Cache-Control": "no-store" } });
}
