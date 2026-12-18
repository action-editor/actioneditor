import { TRIAL_BUCKETS } from "@/lib/job/requirements";
import { FEATURES } from "@/lib/plan/grants";
import { getServiceSupabase } from "@/lib/supabase/service";
import { UPGRADE_EVENTS } from "@/lib/plan/upgrade-offers";
import { getCookieUserId } from "@/lib/auth/user-cookie";

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

/** POST /api/entitlements/events — an upgrade prompt or trial note was shown or clicked. */
export async function POST(request: Request) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const event = oneOf(body.event, UPGRADE_EVENTS);
	if (!event) return Response.json({ error: "Unknown event" }, { status: 400 });
	const productId = typeof body.productId === "string" ? body.productId.slice(0, 64) : null;
	const { error } = await getServiceSupabase()
		.from("upgrade_events")
		.insert({
			user_id: userId,
			event,
			feature: oneOf(body.feature, FEATURES),
			bucket: oneOf(body.bucket, TRIAL_BUCKETS),
			product_id: productId,
		});
	if (error) console.warn("[entitlements/events] insert failed", error.message);
	return Response.json({ ok: true });
}
