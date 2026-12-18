import { GUEST_EVENTS, type GuestEvent } from "@/lib/guest/events";
import { FEATURES } from "@/lib/plan/grants";
import { getServiceSupabase } from "@/lib/supabase/service";
import { SIGNUP_COPY } from "@/lib/plan/upgrade-offers";
import { anonClientIp, readJsonCapped, WindowLimiter } from "@/lib/guest/anon-limits";

/** Per guest id, per minute: enough for a person, not a loop. */
const RATE_LIMIT_PER_MINUTE = 30;
/**
 * Per caller address, per minute. The guest id is the browser's own choice, so
 * a script picks a new one per request; the address bounds what one caller can
 * insert whatever ids it sends (a few dozen tabs behind one office address
 * still fit).
 */
const IP_RATE_LIMIT_PER_MINUTE = 120;
/** One event is a few short fields: anything bigger is not from our page. */
const MAX_BODY_BYTES = 2_048;
const byGuest = new WindowLimiter(RATE_LIMIT_PER_MINUTE, 60_000);
const byIp = new WindowLimiter(IP_RATE_LIMIT_PER_MINUTE, 60_000);

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
	return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

/**
 * POST /api/guest/events — what a guest on actioneditor.com did (opened the
 * editor, saw or clicked a sign-up prompt, exported). Anonymous: the only id
 * is a random one the browser made for itself. The one API route the guest
 * fetch guard lets through.
 */
export async function POST(request: Request) {
	// One event per request, at most MAX_BODY_BYTES of it.
	const read = await readJsonCapped(request, MAX_BODY_BYTES);
	if (!read.ok) {
		return read.reason === "tooLarge"
			? Response.json({ error: "Too large" }, { status: 413 })
			: Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	if (!read.value || typeof read.value !== "object" || Array.isArray(read.value)) {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const body = read.value as Record<string, unknown>;
	const event = oneOf<GuestEvent>(body.event, GUEST_EVENTS);
	if (!event) return Response.json({ error: "Unknown event" }, { status: 400 });
	const guestId = typeof body.guestId === "string" ? body.guestId.slice(0, 40) : "";
	if (!/^g_[a-z0-9]{6,32}$/.test(guestId)) return Response.json({ error: "Bad guest id" }, { status: 400 });
	const now = Date.now();
	// Both counted on every request, so neither can be dodged by varying the other.
	const ipOver = byIp.limited(anonClientIp(request.headers), now);
	const guestOver = byGuest.limited(guestId, now);
	if (ipOver || guestOver) return Response.json({ ok: true, dropped: true });
	const reason =
		typeof body.reason === "string" && (body.reason in SIGNUP_COPY || body.reason === "panel")
			? body.reason
			: null;
	const { error } = await getServiceSupabase()
		.from("upgrade_events")
		.insert({
			user_id: null,
			guest_id: guestId,
			event,
			feature: oneOf(body.feature, FEATURES),
			bucket: reason,
			product_id: null,
		});
	if (error) console.warn("[guest/events] insert failed", error.message);
	return Response.json({ ok: true });
}
