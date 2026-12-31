import type { AppRequest } from "@/src/web/http";
import { BOX_PAGE_COOKIE, boxSessionRenewalDue, renewedBoxSessionCookie } from "@/lib/auth/box-session";
import { workflowMachineOfCookies } from "@/lib/auth/workflow-machine-session";
import { EDITOR_REALM_PRESENCE_TOPIC } from "@/lib/editor/realm-presence";
import { machineMayHoldSession } from "@/lib/fleet/box-page-machine";
import { SESSION_COOKIE, readSessionCookie } from "@/lib/ghl/sso";
import { supabaseErrorMessage } from "@/lib/supabase/fetch";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/presence
 *
 * A page's presence row. Every signed-in page calls this over HTTP (connect,
 * heartbeat, background, disconnect: use-page-presence.ts). The relay reads
 * the row to decide whether a job can run in that tab, and the Devices panel
 * lists it.
 *
 * The user is always derived from the signed `ae_session` cookie — never from
 * the request body — so a client cannot attribute sessions to another user.
 *
 * The device id is the persistent (localStorage) id, so a browser maps to a
 * single durable row across tabs/reloads/restarts. Rows are keyed uniquely by
 * (user_id, device_id) (the table's unique key in supabase/schema.sql).
 *
 * Actions:
 *   - connect:    upsert the device's row, (re)opening it — clears
 *                 disconnected_at, bumps last_seen_at/connected_at. A
 *                 reconnecting device reuses its row instead of piling up new
 *                 ones. Also opportunistically prunes this user's ancient rows.
 *   - heartbeat:  upsert to bump last_seen_at (+ is_generating/activity) and
 *                 reopen the row (a still-open sibling tab self-heals a row that
 *                 another tab's disconnect just closed).
 *   - background: a heartbeat that never reopens the row: sent with sendBeacon
 *                 as a page goes to the background, since Chrome may freeze it
 *                 next and a frozen page says nothing more. A tab closing sends
 *                 it and its disconnect together, and the two may land in
 *                 either order, so it only bumps a row still open.
 *   - disconnect: close the open session for this device (sendBeacon on
 *                 pagehide, a tab closed or left). Best-effort: a frozen tab
 *                 that is closed fires no pagehide.
 */

type PresenceAction = "connect" | "heartbeat" | "background" | "disconnect";

interface PresenceBody {
	action?: PresenceAction;
	deviceId?: string;
	topic?: string;
	userAgent?: string;
	isGenerating?: boolean;
	/** Human-readable label of what the device is doing (null/absent = idle). */
	activity?: string | null;
	// An `experienceId` older tabs still send is ignored: the app has one
	// experience, so no row records which one a device is viewing.
	/**
	 * What this device can run, so dispatch can place heavy jobs by capability
	 * rather than discovering the limit by failing. See
	 * lib/mcp/device-capability-routing.ts.
	 */
	capabilities?: unknown;
}

/**
 * Keep only the fields routing reads, with sane bounds.
 *
 * This is client-supplied and reaches a routing decision, so it is not stored as
 * given: an unbounded blob would let a tab write arbitrary JSON into our table, and a
 * garbage `cpuCores` would skew a decision that costs money. Returning undefined for
 * an unusable payload matters as much as the bounds — the column must stay null rather
 * than hold `{}`, because null means "unknown, assume capable".
 */
function normalizeCapabilities(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};

	if (raw.tier === "low" || raw.tier === "mid" || raw.tier === "high") {
		out.tier = raw.tier;
	}
	for (const key of ["cpuCores", "memoryGb"] as const) {
		const n = raw[key];
		// Upper bounds are deliberately generous; the point is to reject nonsense
		// (negative, NaN, 1e9) rather than to predict hardware.
		if (typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 1024) {
			out[key] = Math.round(n * 10) / 10;
		}
	}
	// `visible` and `unsaved`: whether the page was on screen, and holds unsaved
	// work, when it posted (lib/mcp/save-first.ts weighs a silent page by them).
	for (const key of ["webgpu", "isMobile", "headless", "isolated", "aiWindow", "llmWrites", "visible", "unsaved", "editorOpen", "busy", "sessionSaved"] as const) {
		if (typeof raw[key] === "boolean") out[key] = raw[key];
	}
	// The template the page's editor session is on (lib/mcp/save-first.ts): an id, nothing more.
	if (typeof raw.heldTemplateId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(raw.heldTemplateId)) {
		out.heldTemplateId = raw.heldTemplateId;
	}
	// Browser AI ledger (lib/browser-ai): bytes resident and budgeted, and the
	// tab's memory pressure. Bounded to a terabyte; the point is to reject
	// nonsense, not to predict hardware.
	for (const key of ["loadedBytes", "budgetBytes", "llmBytes", "ramEstimateBytes"] as const) {
		const n = raw[key];
		if (typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 2 ** 40) {
			out[key] = Math.round(n);
		}
	}
	if (raw.pressure === "ok" || raw.pressure === "elevated" || raw.pressure === "critical") {
		out.pressure = raw.pressure;
	}
	if (
		raw.gpuClass === "unified" ||
		raw.gpuClass === "discrete" ||
		raw.gpuClass === "integrated" ||
		raw.gpuClass === "software"
	) {
		out.gpuClass = raw.gpuClass;
	}
	if (Array.isArray(raw.ready)) {
		const ready = raw.ready
			.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 80)
			.slice(0, 30);
		if (ready.length > 0) out.ready = ready;
	}
	// Pixels, so it needs its own bound — a 2160 short side blows straight past
	// the 1024 ceiling the cores/GB loop above uses. Same intent: reject
	// nonsense, don't try to predict hardware.
	const encode = raw.maxEncodeShortSide;
	if (
		typeof encode === "number" &&
		Number.isFinite(encode) &&
		encode > 0 &&
		encode <= 16384
	) {
		out.maxEncodeShortSide = Math.round(encode);
	}

	return Object.keys(out).length > 0 ? out : undefined;
}

// Normalize an incoming activity label: trim, cap length, treat blank as null.
function normalizeActivity(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	return trimmed.slice(0, 120);
}

// A device counts as "active" while its last heartbeat is within ~2x the
// client heartbeat interval (HEARTBEAT_MS in use-page-presence.ts),
// matching the freshness convention documented on the device_sessions table.
const ACTIVE_WINDOW_MS = 4 * 60 * 1000;

// Devices not seen within this window are hidden from the panel (but not yet
// deleted) so the list reflects "currently or recently signed in".
const STALE_WINDOW_MS = 24 * 60 * 60 * 1000;

// Rows not seen within this window are hard-deleted (opportunistically, on
// connect) so the table doesn't grow unbounded with abandoned devices.
const CLEANUP_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

interface DeviceSessionRow {
	device_id: string;
	user_agent: string | null;
	topic: string | null;
	is_generating: boolean;
	activity: string | null;
	connected_at: string;
	last_seen_at: string;
	disconnected_at: string | null;
}

/**
 * A worker box's page keeps its one-hour session by being here: its connect and its
 * once-a-minute heartbeat are answered with the session cookie written again once that is
 * 10 minutes old, while the machine it signed in on may still serve the account
 * (lib/auth/box-session.ts). Nothing is written for a person's sign-in, a page saying
 * goodbye, or a call that failed.
 */
async function boxSessionRenewalCookie(request: AppRequest, action: unknown): Promise<string | null> {
	if (action !== "connect" && action !== "heartbeat") return null;
	const renewal = boxSessionRenewalDue({
		sessionCookie: request.cookies.get(SESSION_COOKIE)?.value,
		boxPageCookie: request.cookies.get(BOX_PAGE_COOKIE)?.value,
	});
	if (!renewal) return null;
	if (renewal.instanceId && !(await machineMayHoldSession(renewal.instanceId, renewal.userId, { stillInFleet: true }))) {
		return null;
	}
	return renewedBoxSessionCookie(renewal);
}

export async function POST(request: AppRequest) {
	const seen: { action?: unknown } = {};
	const response = await writePresence(request, seen);
	if (!response.ok) return response;
	const cookie = await boxSessionRenewalCookie(request, seen.action);
	if (cookie) response.headers.append("Set-Cookie", cookie);
	queueFeedPollsSoon(request, seen.action);
	return response;
}

/**
 * A person's own page is here: queue their RSS feeds that are due for it to
 * read (lib/rss/poll.ts queueDueFeedPolls), after the reply, at most every few
 * minutes each. This is the whole scheduled feed check: our server reads no
 * feed on a timer. Not for a worker box's page, which takes no feed job.
 */
function queueFeedPollsSoon(request: AppRequest, action: unknown): void {
	if (action !== "connect" && action !== "heartbeat") return;
	if (request.cookies.get(BOX_PAGE_COOKIE)?.value) return;
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) return;
	const work = async () => {
		const { feedCheckInDue, queueDueFeedPolls } = await import("@/lib/rss/poll");
		if (!feedCheckInDue(userId, Date.now())) return;
		await queueDueFeedPolls(getServiceSupabase(), userId);
	};
	void import("@/src/web/http")
		.then(({ after }) => after(() => work().catch((e) => console.warn("[api/presence] feed check failed:", e instanceof Error ? e.message : e))))
		.catch(() => {});
}

/** The presence write itself. `seen.action`: the action the body named, once it is read. */
async function writePresence(request: AppRequest, seen: { action?: unknown }): Promise<Response> {
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) {
		return Response.json({ error: "unauthenticated" }, { status: 401 });
	}

	let body: PresenceBody;
	try {
		body = (await request.json()) as PresenceBody;
	} catch {
		return Response.json({ error: "invalid_body" }, { status: 400 });
	}

	const { action, deviceId } = body;
	seen.action = action;
	if (!action || !deviceId) {
		return Response.json({ error: "missing_action_or_device" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const activity = normalizeActivity(body.activity);
	const capabilities = normalizeCapabilities(body.capabilities);
	// The HighLevel workflow machine this page is open on, from its session and never from what the
	// page says: it takes only the jobs stamped for that machine, so routing does not count it as a
	// page for the account's other work (lib/mcp/page-runner.ts livePageRows). No other machine is named.
	const workflowMachine = workflowMachineOfCookies(
		request.cookies.get(SESSION_COOKIE)?.value,
		request.cookies.get(BOX_PAGE_COOKIE)?.value,
	);
	if (capabilities && workflowMachine) capabilities.instanceId = workflowMachine;

	const now = new Date().toISOString();

	try {
		if (action === "connect") {
			// Reuse the device's row: upsert (re)opens it instead of inserting a
			// new one on every reconnect.
			const { data, error } = await supabase
				.from("device_sessions")
				.upsert(
					{
						user_id: userId,
						device_id: deviceId,
						topic: body.topic ?? null,
						user_agent: body.userAgent ?? null,
						is_generating: body.isGenerating ?? false,
						activity,
						// Only when reported. Probing costs the client a WebGPU adapter
						// request, so it is sent on connect and omitted from heartbeats;
						// writing undefined here would erase it every two minutes.
						...(capabilities ? { capabilities } : {}),
						connected_at: now,
						last_seen_at: now,
						disconnected_at: null,
					},
					{ onConflict: "user_id,device_id" },
				)
				.select("id")
				.single();
			if (error) throw error;

			// Opportunistic cleanup of this user's long-abandoned devices.
			const cutoff = new Date(Date.now() - CLEANUP_WINDOW_MS).toISOString();
			supabase
				.from("device_sessions")
				.delete()
				.eq("user_id", userId)
				.lt("last_seen_at", cutoff)
				.then(({ error: cleanupErr }) => {
					if (cleanupErr) {
						console.error("[api/presence] cleanup failed:", cleanupErr.message);
					}
				});

			return Response.json({ ok: true, id: data?.id });
		}

		if (action === "heartbeat" || action === "background") {
			// Upsert so the heartbeat both bumps freshness and reopens the row —
			// covering the case where a sibling tab's disconnect closed it while
			// this tab is still open, and self-healing if the connect was lost.
			// connected_at is intentionally omitted so it's preserved on update.
			const fields = {
				topic: body.topic ?? null,
				user_agent: body.userAgent ?? null,
				is_generating: body.isGenerating ?? false,
				activity,
				// Only when reported: a heartbeat normally omits capabilities, and this
				// upsert would otherwise write null over a good snapshot. Accepted
				// when present so a client that learns something later (a WebGPU
				// adapter that came up after first paint) can correct itself.
				...(capabilities ? { capabilities } : {}),
				last_seen_at: now,
			};
			// A page going to the background bumps its row only while it is open:
			// landing after the disconnect of a tab that was closing, it must not
			// reopen the row (lib/mcp/save-first.ts would ask a closed tab).
			const { error } =
				action === "background"
					? await supabase
							.from("device_sessions")
							.update(fields)
							.eq("user_id", userId)
							.eq("device_id", deviceId)
							.is("disconnected_at", null)
					: await supabase
							.from("device_sessions")
							.upsert(
								{ user_id: userId, device_id: deviceId, ...fields, disconnected_at: null },
								{ onConflict: "user_id,device_id" },
							);
			if (error) throw error;
			return Response.json({ ok: true });
		}

		if (action === "disconnect") {
			const { error } = await supabase
				.from("device_sessions")
				.update({ disconnected_at: now, activity: null })
				.eq("user_id", userId)
				.eq("device_id", deviceId)
				.is("disconnected_at", null);
			if (error) throw error;
			return Response.json({ ok: true });
		}

		return Response.json({ error: "unknown_action" }, { status: 400 });
	} catch (err) {
		console.error("[api/presence] write failed:", supabaseErrorMessage(err));
		return Response.json({ error: "write_failed" }, { status: 500 });
	}
}

/**
 * GET /api/presence
 *
 * Returns the current user's device sessions (one entry per device) so the
 * editor can list where they are logged in. Devices not seen within
 * STALE_WINDOW_MS are omitted so the panel shows only currently or recently
 * signed-in devices. The user is derived from the signed `ae_session` cookie,
 * so a client can only ever see its own devices.
 */
export async function GET(request: AppRequest) {
	const userId = readSessionCookie(request.cookies.get(SESSION_COOKIE)?.value);
	if (!userId) {
		return Response.json({ error: "unauthenticated" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	try {
		const { data, error } = await supabase
			.from("device_sessions")
			.select(
				"device_id, user_agent, topic, is_generating, activity, connected_at, last_seen_at, disconnected_at",
			)
			.eq("user_id", userId)
			.order("last_seen_at", { ascending: false })
			.limit(200);
		if (error) throw error;

		const now = Date.now();
		const seen = new Set<string>();
		const devices: Array<{
			deviceId: string;
			userAgent: string | null;
			topic: string | null;
			isGenerating: boolean;
			activity: string | null;
			connectedAt: string;
			lastSeenAt: string;
			disconnectedAt: string | null;
			active: boolean;
		}> = [];

		// Rows are newest-first, so the first row per device_id is the latest.
		for (const row of (data ?? []) as DeviceSessionRow[]) {
			// A background editor realm is not a device. One browser holding five
			// sessions is still one machine, and listing its hidden iframes here would
			// read as five places the user is signed in.
			if (row.topic === EDITOR_REALM_PRESENCE_TOPIC) continue;
			if (seen.has(row.device_id)) continue;
			seen.add(row.device_id);
			// Hide long-stale devices — the panel is "currently/recently signed in".
			if (now - new Date(row.last_seen_at).getTime() > STALE_WINDOW_MS) continue;
			const active =
				row.disconnected_at === null &&
				now - new Date(row.last_seen_at).getTime() < ACTIVE_WINDOW_MS;
			devices.push({
				deviceId: row.device_id,
				userAgent: row.user_agent,
				topic: row.topic,
				isGenerating: row.is_generating,
				activity: active ? row.activity : null,
				connectedAt: row.connected_at,
				lastSeenAt: row.last_seen_at,
				disconnectedAt: row.disconnected_at,
				active,
			});
			if (devices.length >= 30) break;
		}

		return Response.json({ devices });
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error("[api/presence] read failed:", message);
		return Response.json({ error: "read_failed" }, { status: 500 });
	}
}
