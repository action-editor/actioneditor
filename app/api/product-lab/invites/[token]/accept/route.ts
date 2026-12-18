import type { AppRequest } from "@/src/web/http";
import { requireProductLabUser } from "@/lib/product-lab/auth";
import { acceptOfferInvite, OfferInviteError } from "@/lib/product-lab/invite";
import { getServiceSupabase } from "@/lib/supabase/service";

export async function POST(
	_request: AppRequest,
	{ params }: { params: Promise<{ token: string }> },
) {
	const userId = await requireProductLabUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { token } = await params;
	try {
		const result = await acceptOfferInvite(getServiceSupabase(), token, userId);
		return Response.json(result);
	} catch (e) {
		if (e instanceof OfferInviteError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}
}
