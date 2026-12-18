import type { AppRequest } from "@/src/web/http";
import { SESSION_COOKIE, readSessionCookie } from "@/lib/ghl/sso";
import { anonClientIp, readJsonCapped, WindowLimiter } from "@/lib/guest/anon-limits";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/browser-ai/telemetry
 *
 * Batched browser AI events (lib/browser-ai/telemetry.ts). The user comes
 * from the signed cookie when present; a signed-out marketing tab may still
 * report, keyed by its device id. Bounded and sanitised: this is client input
 * that lands in a table other code aggregates, so unknown event types and
 * oversized payloads are dropped rather than stored.
 */

const EVENT_TYPES = new Set([
	"probe",
	"load",
	"load-failed",
	"unload",
	"evict",
	"decision",
	"pressure",
	"gpu-oom",
	"device-lost",
	"unexpected-reload",
	"held",
	"staircase",
	"crash-report",
]);
const MAX_EVENTS = 200;
const MAX_DETAIL_BYTES = 4_000;
/**
 * A tab flushes once a minute (lib/browser-ai/telemetry.ts), at most 200
 * events. Signed out, the session and device ids are the caller's own
 * choice, so the caller's address is counted too: what one caller can insert
 * stays bounded however it varies the ids.
 */
const MAX_BODY_BYTES = 512 * 1024;
const IP_RATE_LIMIT_PER_MINUTE = 60;
const SESSION_RATE_LIMIT_PER_MINUTE = 6;
const byIp = new WindowLimiter(IP_RATE_LIMIT_PER_MINUTE, 60_000);
const bySession = new WindowLimiter(SESSION_RATE_LIMIT_PER_MINUTE, 60_000);

function str(v: unknown, max: number): string | null {
	if (typeof v !== "string") return null;
	const t = v.trim();
	return t ? t.slice(0, max) : null;
}

function int(v: unknown, max: number): number | null {
	if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max)
		return null;
	return Math.round(v);
}

function detail(v: unknown): Record<string, unknown> | null {
	if (!v || typeof v !== "object" || Array.isArray(v)) return null;
	try {
		const s = JSON.stringify(v);
		if (s.length > MAX_DETAIL_BYTES)
			return { truncated: true, head: s.slice(0, MAX_DETAIL_BYTES) };
		return v as Record<string, unknown>;
	} catch {
		return null;
	}
}

export async function POST(request: AppRequest) {
	const userId = readSessionCookie(
		request.cookies.get(SESSION_COOKIE)?.value,
	);
	const now = Date.now();
	if (byIp.limited(userId ? `u:${userId}` : `ip:${anonClientIp(request.headers)}`, now)) {
		return Response.json({ ok: true, stored: 0, dropped: true });
	}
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
	const sessionId = str(body.sessionId, 80);
	if (!sessionId)
		return Response.json({ error: "sessionId required" }, { status: 400 });
	if (bySession.limited(sessionId, now)) {
		return Response.json({ ok: true, stored: 0, dropped: true });
	}
	const deviceId = str(body.deviceId, 128);
	const group = str(body.group, 160);
	// An `experienceId` older tabs still send is ignored: the app has one.
	const userAgent = str(body.userAgent, 400);
	const events = Array.isArray(body.events)
		? body.events.slice(0, MAX_EVENTS)
		: [];

	const rows: Record<string, unknown>[] = [];
	let heldMax = 0;
	let crashed = false;
	for (const raw of events) {
		if (!raw || typeof raw !== "object") continue;
		const ev = raw as Record<string, unknown>;
		const type = str(ev.type, 40);
		if (!type || !EVENT_TYPES.has(type)) continue;
		const at = int(ev.at, 1e14);
		const bytes = int(ev.bytes, 1e13);
		const by =
			ev.by && typeof ev.by === "object"
				? (ev.by as Record<string, unknown>)
				: null;
		if (type === "held" && bytes) heldMax = Math.max(heldMax, bytes);
		if (type === "unexpected-reload" || type === "crash-report") crashed = true;
		rows.push({
			user_id: userId,
			device_id: deviceId,
			session_id: sessionId,
			device_group: group,
			event_type: type,
			family: str(ev.family, 40),
			variant: str(ev.variant, 160),
			bytes,
			duration_ms: int(ev.durationMs, 1e9),
			from_level: str(ev.from, 40),
			to_level: str(ev.to, 40),
			by_family: by ? str(by.family, 40) : null,
			detail: detail(ev.detail),
			user_agent: userAgent,
			event_at: new Date(at ?? Date.now()).toISOString(),
		});
	}
	if (rows.length === 0) return Response.json({ ok: true, stored: 0 });

	let supabase: ReturnType<typeof getServiceSupabase>;
	try {
		supabase = getServiceSupabase();
	} catch {
		return Response.json({ ok: true, stored: 0, skipped: "no database" });
	}
	const { error } = await supabase.from("browser_ai_telemetry").insert(rows);
	if (error) return Response.json({ error: error.message }, { status: 500 });

	// The device's proven ceiling, for the crowd prior. A crash marks the row so
	// the prior can discount devices that have failed recently.
	if (deviceId && (heldMax > 0 || crashed)) {
		const { data: existing } = await supabase
			.from("browser_ai_device_ceiling")
			.select("proven_bytes")
			.eq("device_id", deviceId)
			.maybeSingle();
		const prev =
			typeof existing?.proven_bytes === "number" ? existing.proven_bytes : 0;
		await supabase.from("browser_ai_device_ceiling").upsert(
			{
				device_id: deviceId,
				user_id: userId,
				device_group: group,
				proven_bytes: Math.max(prev, heldMax),
				...(crashed ? { crashed_at: new Date().toISOString() } : {}),
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "device_id" },
		);
	}
	return Response.json({ ok: true, stored: rows.length });
}
