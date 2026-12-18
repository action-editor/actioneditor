import { accessErrorResponse, NO_STORE } from "@/lib/access/http";
import { creditPackOffers } from "@/lib/access/store";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { boughtCreditsLeft } from "@/lib/plan/trial-credits";

/**
 * GET /api/access/credit-packs → { offers, signedIn, left }: the credit packs on sale (Admin →
 * Access products that add cloud credits), cheapest first, and the caller's bought credits left.
 * Shown on Settings → Plan and in the upgrade prompt.
 */
export async function GET() {
	try {
		const userId = await getCookieUserId();
		const [offers, left] = await Promise.all([creditPackOffers(), userId ? boughtCreditsLeft(userId) : Promise.resolve(0)]);
		return Response.json({ offers, signedIn: userId !== null, left }, { headers: NO_STORE });
	} catch (e) {
		return accessErrorResponse(e);
	}
}
