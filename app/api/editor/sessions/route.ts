import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	bindEditorSessionTemplate,
	closeEditorSession,
	hibernateEditorSession,
	listOpenSessions,
	openEditorSession,
	releaseEditorSessionHolder,
	sessionHeldElsewhere,
	touchEditorSession,
} from "@/lib/mcp/editor-session";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * /api/editor/sessions — the editor tab bar's view of the session registry.
 *
 * The tab bar and the MCP relay must agree on one list of open templates, so the
 * UI reads the same `editor_sessions` rows that route `editor_*` calls rather
 * than keeping its own idea of what is open.
 *
 * Single-tenant by construction: the user comes from the signed `ae_session`
 * cookie and every query is scoped to it, so a browser can only ever enumerate
 * (or mutate) its own sessions. `editor_sessions` has RLS on with no client
 * policies, so this route — holding the service role — is the only way in.
 *
 * GET                               → this user's non-closed sessions, newest edit first
 * POST { action: "open", templateId } → create or rebind the session for a template
 * POST { action: "hibernate" | "close" | "touch", sessionId }
 * POST { action: "holder", sessionId, deviceId } → { holder } — false while another live realm holds it
 * POST { action: "release", sessionId, deviceId } — that realm no longer holds the session
 */

async function currentUser(): Promise<string | null> {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

export async function GET() {
	const userId = await currentUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	const sessions = await listOpenSessions(supabase, userId);
	return Response.json({
		sessions,
		activity: await sessionActivity(userId),
	});
}

/**
 * What each session is busy with, so a tab can show that an agent is working in
 * it. Read from the job queue rather than tracked separately: a background tab's
 * work happens in an iframe this code can't see, and the queue already knows.
 */
async function sessionActivity(
	userId: string,
): Promise<Record<string, { tool: string }>> {
	const { data } = await getServiceSupabase()
		.from("mcp_jobs")
		.select("tool, args")
		.eq("user_id", userId)
		.in("status", ["pending", "running"])
		.order("created_at", { ascending: false })
		.limit(50);
	const activity: Record<string, { tool: string }> = {};
	for (const row of data ?? []) {
		const args = (row.args ?? {}) as Record<string, unknown>;
		const sessionId =
			typeof args.__sessionId === "string" ? args.__sessionId : null;
		// Newest first, so the first hit per session is the current one.
		if (sessionId && !activity[sessionId]) {
			activity[sessionId] = { tool: String(row.tool ?? "") };
		}
	}
	return activity;
}

export async function POST(request: AppRequest) {
	const userId = await currentUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: {
		action?: "open" | "hibernate" | "close" | "touch" | "holder" | "release";
		sessionId?: string;
		templateId?: string | null;
		title?: string | null;
		surface?: "tab" | "iframe" | "worker";
		deviceId?: string | null;
		ghlLocationId?: string | null;
		pipelineId?: string | null;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	switch (body.action) {
		case "open": {
			const session = await openEditorSession({
				supabase,
				userId,
				templateId: body.templateId ?? null,
				surface: body.surface ?? "tab",
				deviceId: body.deviceId ?? null,
				ghlLocationId: body.ghlLocationId ?? null,
				pipelineId: body.pipelineId ?? null,
				title: body.title ?? null,
			});
			if (!session) {
				return Response.json(
					{ error: "Could not open an editor session" },
					{ status: 500 },
				);
			}
			return Response.json({ session });
		}
		case "holder": {
			// A parking realm asks before it saves: a copy that does not hold the
			// session has nothing of its own to keep, and its save would write an
			// older copy over the holder's next one.
			if (!body.sessionId) {
				return Response.json({ error: "sessionId required" }, { status: 400 });
			}
			if (!(await ownsSession(userId, body.sessionId))) {
				return Response.json({ error: "Not found" }, { status: 404 });
			}
			const deviceId = body.deviceId?.trim() ?? "";
			const elsewhere = deviceId
				? await sessionHeldElsewhere(supabase, userId, body.sessionId, deviceId)
				: false;
			return Response.json({ holder: !elsewhere });
		}
		case "release": {
			if (!body.sessionId || !body.deviceId?.trim()) {
				return Response.json({ error: "sessionId and deviceId required" }, { status: 400 });
			}
			await releaseEditorSessionHolder(supabase, userId, body.sessionId, body.deviceId.trim());
			return Response.json({ ok: true });
		}
		case "hibernate": {
			if (!body.sessionId) {
				return Response.json({ error: "sessionId required" }, { status: 400 });
			}
			// Ownership check: hibernate/close take a session id, so they must prove
			// the row belongs to this user before touching it.
			if (!(await ownsSession(userId, body.sessionId))) {
				return Response.json({ error: "Not found" }, { status: 404 });
			}
			// Only the holder parks a session. A second copy going quiet used to
			// mark the session hibernated while the copy that held it was still
			// working, so the next call woke a third copy from the last save.
			// Older pages send no device id and keep the old rule.
			const parkingDevice = body.deviceId?.trim() ?? "";
			if (
				parkingDevice &&
				(await sessionHeldElsewhere(supabase, userId, body.sessionId, parkingDevice))
			) {
				return Response.json({ ok: false, reason: "not-holder" });
			}
			// The start job has to run before anything is saved. Parking now would
			// file the blank default canvas and drop the realm that is about to
			// claim editor_begin / editor_open — or the worker, if the browser
			// never took it.
			if (await sessionStartInFlight(userId, body.sessionId)) {
				return Response.json(
					{
						error:
							"This session is still starting. It can be parked after the project exists.",
					},
					{ status: 409 },
				);
			}
			// An unsaved session's first park creates the template, then names the
			// row with it. Hibernating before that bind would leave nothing to wake.
			if (body.templateId) {
				await bindEditorSessionTemplate({
					supabase,
					userId,
					sessionId: body.sessionId,
					templateId: body.templateId,
					title: body.title ?? null,
				});
				const { data } = await supabase
					.from("editor_sessions")
					.select("template_id")
					.eq("id", body.sessionId)
					.eq("user_id", userId)
					.maybeSingle();
				if (data?.template_id !== body.templateId) {
					return Response.json(
						{ error: "Could not attach the draft template" },
						{ status: 500 },
					);
				}
			}
			await hibernateEditorSession(supabase, body.sessionId);
			return Response.json({ ok: true });
		}
		case "close": {
			if (!body.sessionId) {
				return Response.json({ error: "sessionId required" }, { status: 400 });
			}
			await closeEditorSession(supabase, body.sessionId, userId);
			return Response.json({ ok: true });
		}
		case "touch": {
			if (!body.sessionId) {
				return Response.json({ error: "sessionId required" }, { status: 400 });
			}
			if (!(await ownsSession(userId, body.sessionId))) {
				return Response.json({ error: "Not found" }, { status: 404 });
			}
			await touchEditorSession({
				supabase,
				sessionId: body.sessionId,
				deviceId: body.deviceId ?? null,
				edited: false,
			});
			return Response.json({ ok: true });
		}
		default:
			return Response.json({ error: "Unknown action" }, { status: 400 });
	}
}

/**
 * True while any editor job for this session is still queued or running.
 * Parking then would drop the realm that is supposed to claim it, which is how
 * a wake, a preview, and a merge-row edit all sat unclaimed until they were
 * declared stalled.
 */
async function sessionStartInFlight(
	userId: string,
	sessionId: string,
): Promise<boolean> {
	const { data } = await getServiceSupabase()
		.from("mcp_jobs")
		.select("tool, args")
		.eq("user_id", userId)
		.in("status", ["pending", "running"])
		.order("created_at", { ascending: false })
		.limit(40);
	return (data ?? []).some((row) => {
		const args = (row.args ?? {}) as Record<string, unknown>;
		return args.__sessionId === sessionId;
	});
}

async function ownsSession(
	userId: string,
	sessionId: string,
): Promise<boolean> {
	const { data } = await getServiceSupabase()
		.from("editor_sessions")
		.select("id")
		.eq("id", sessionId)
		.eq("user_id", userId)
		.maybeSingle();
	return Boolean(data);
}
